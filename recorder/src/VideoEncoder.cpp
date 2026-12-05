#include "VideoEncoder.h"

static void SetCodecValue(ICodecAPI* api, const GUID& key, ULONG value) {
  VARIANT v;
  VariantInit(&v);
  v.vt = VT_UI4;
  v.ulVal = value;
  api->SetValue(&key, &v);  // best effort: not every vendor supports every knob
}
static void SetCodecBool(ICodecAPI* api, const GUID& key, bool value) {
  VARIANT v;
  VariantInit(&v);
  v.vt = VT_BOOL;
  v.boolVal = value ? VARIANT_TRUE : VARIANT_FALSE;
  api->SetValue(&key, &v);
}

static const wchar_t* VendorId(const std::wstring& name, UINT adapterVendor) {
  if (name == L"nvidia") return L"VEN_10DE";
  if (name == L"amd") return L"VEN_1002";
  if (name == L"intel") return L"VEN_8086";
  switch (adapterVendor) {  // auto: match the GPU we capture on
    case 0x10DE: return L"VEN_10DE";
    case 0x1002: return L"VEN_1002";
    case 0x8086: return L"VEN_8086";
  }
  return nullptr;
}

bool VideoEncoder::Init(ID3D11Device*, IMFDXGIDeviceManager* mgr, UINT adapterVendor, const VideoSettings& s, UINT w,
                        UINT h, PacketCb cb) {
  mft_ = nullptr;
  gen_ = nullptr;
  cb_ = std::move(cb);
  frameDur_ = 10'000'000 / s.fps;
  stopping_ = false;
  needInput_ = 0;
  haveSeqHeader_ = false;
  outType_ = nullptr;
  ownSample_ = nullptr;
  loopDone_ = {};
  subtype_ = (s.codec == L"h264") ? MFVideoFormat_H264 : MFVideoFormat_HEVC;

  // ---- find a hardware encoder ----
  MFT_REGISTER_TYPE_INFO outInfo{MFMediaType_Video, subtype_};
  IMFActivate** acts = nullptr;
  UINT32 count = 0;
  HR_CHECK(MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER, nullptr,
                     &outInfo, &acts, &count),
           "MFTEnumEx");
  if (count == 0) {
    CoTaskMemFree(acts);
    Log("No hardware %s encoder found", s.codec == L"h264" ? "H.264" : "HEVC");
    return false;
  }
  const wchar_t* want = VendorId(s.encoder, adapterVendor);
  UINT32 pick = 0;
  for (UINT32 i = 0; i < count && want; ++i) {
    wchar_t* ven = nullptr;
    UINT32 len = 0;
    if (SUCCEEDED(acts[i]->GetAllocatedString(MFT_ENUM_HARDWARE_VENDOR_ID_Attribute, &ven, &len))) {
      bool match = wcsstr(ven, want) != nullptr;
      CoTaskMemFree(ven);
      if (match) { pick = i; break; }
    }
  }
  {
    wchar_t* fn = nullptr;
    UINT32 len = 0;
    if (SUCCEEDED(acts[pick]->GetAllocatedString(MFT_FRIENDLY_NAME_Attribute, &fn, &len))) {
      name_ = Utf8(fn);
      CoTaskMemFree(fn);
    }
  }
  HRESULT hr = acts[pick]->ActivateObject(IID_PPV_ARGS(mft_.put()));
  for (UINT32 i = 0; i < count; ++i) acts[i]->Release();
  CoTaskMemFree(acts);
  HR_CHECK(hr, "ActivateObject(encoder)");
  Log("Encoder: %s", name_.c_str());

  // ---- unlock async + hand it our D3D device ----
  com_ptr<IMFAttributes> attrs;
  HR_CHECK(mft_->GetAttributes(attrs.put()), "GetAttributes");
  attrs->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE);
  attrs->SetUINT32(MF_LOW_LATENCY, TRUE);
  HR_CHECK(mft_->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, reinterpret_cast<ULONG_PTR>(mgr)), "SET_D3D_MANAGER");

  // ---- rate control & quality ----
  if (auto api = mft_.try_as<ICodecAPI>()) {
    if (s.rateControl == L"cbr") {
      SetCodecValue(api.get(), CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_CBR);
      SetCodecValue(api.get(), CODECAPI_AVEncCommonMeanBitRate, s.bitrateKbps * 1000);
    } else if (s.rateControl == L"quality") {
      SetCodecValue(api.get(), CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_Quality);
      SetCodecValue(api.get(), CODECAPI_AVEncCommonQuality, s.quality);
      SetCodecValue(api.get(), CODECAPI_AVEncCommonMaxBitRate, s.maxBitrateKbps * 1000);
    } else {
      SetCodecValue(api.get(), CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_PeakConstrainedVBR);
      SetCodecValue(api.get(), CODECAPI_AVEncCommonMeanBitRate, s.bitrateKbps * 1000);
      SetCodecValue(api.get(), CODECAPI_AVEncCommonMaxBitRate, s.maxBitrateKbps * 1000);
    }
    SetCodecValue(api.get(), CODECAPI_AVEncMPVGOPSize, s.fps * s.keyframeSec);
    SetCodecValue(api.get(), CODECAPI_AVEncMPVDefaultBPictureCount, 0);  // no B-frames: simple, exact cuts
    SetCodecValue(api.get(), CODECAPI_AVEncCommonQualityVsSpeed, s.speedQuality);
    SetCodecBool(api.get(), CODECAPI_AVLowLatencyMode, true);
  }

  // ---- output type (must come before input type for encoders) ----
  com_ptr<IMFMediaType> ot;
  HR_CHECK(MFCreateMediaType(ot.put()), "MFCreateMediaType");
  ot->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
  ot->SetGUID(MF_MT_SUBTYPE, subtype_);
  ot->SetUINT32(MF_MT_AVG_BITRATE, s.bitrateKbps * 1000);
  MFSetAttributeSize(ot.get(), MF_MT_FRAME_SIZE, w, h);
  MFSetAttributeRatio(ot.get(), MF_MT_FRAME_RATE, s.fps, 1);
  MFSetAttributeRatio(ot.get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
  ot->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
  ot->SetUINT32(MF_MT_MPEG2_PROFILE,
                subtype_ == MFVideoFormat_H264 ? eAVEncH264VProfile_High : eAVEncH265VProfile_Main_420_8);
  ot->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709);
  ot->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
  ot->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709);
  ot->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
  HR_CHECK(mft_->SetOutputType(0, ot.get(), 0), "SetOutputType");

  // ---- input type: NV12 ----
  bool inputSet = false;
  for (DWORD i = 0; !inputSet; ++i) {
    com_ptr<IMFMediaType> it;
    if (FAILED(mft_->GetInputAvailableType(0, i, it.put()))) break;
    GUID sub{};
    it->GetGUID(MF_MT_SUBTYPE, &sub);
    if (sub != MFVideoFormat_NV12) continue;
    MFSetAttributeSize(it.get(), MF_MT_FRAME_SIZE, w, h);
    MFSetAttributeRatio(it.get(), MF_MT_FRAME_RATE, s.fps, 1);
    inputSet = SUCCEEDED(mft_->SetInputType(0, it.get(), 0));
  }
  if (!inputSet) {
    Log("Encoder rejected NV12 %ux%u", w, h);
    return false;
  }

  MFT_OUTPUT_STREAM_INFO info{};
  mft_->GetOutputStreamInfo(0, &info);
  providesSamples_ = (info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;
  outSize_ = info.cbSize ? info.cbSize : 8 * 1024 * 1024;

  gen_ = mft_.as<IMFMediaEventGenerator>();
  HR_CHECK(mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0), "BEGIN_STREAMING");
  HR_CHECK(mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0), "START_OF_STREAM");

  th_ = std::thread([this] { EventLoop(); });
  return true;
}

void VideoEncoder::EventLoop() {
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);
  while (true) {
    com_ptr<IMFMediaEvent> ev;
    if (FAILED(gen_->GetEvent(0, ev.put()))) break;
    MediaEventType type = MEUnknown;
    ev->GetType(&type);
    if (type == METransformNeedInput) needInput_++;
    else if (type == METransformHaveOutput) PullOutput();
    else if (type == METransformDrainComplete) break;
  }
  loopDone_.set_value();
  CoUninitialize();
}

bool VideoEncoder::CanAcceptFrame() {
  if (stopping_ || !mft_) return false;
  if (needInput_.load() > 0) return true;
  dropped_++;
  return false;
}

bool VideoEncoder::Submit(ID3D11Texture2D* nv12, int64_t pts) {
  if (!CanAcceptFrame()) return false;
  needInput_--;

  com_ptr<IMFMediaBuffer> buf;
  if (FAILED(MFCreateDXGISurfaceBuffer(__uuidof(ID3D11Texture2D), nv12, 0, FALSE, buf.put()))) return false;
  if (auto b2 = buf.try_as<IMF2DBuffer>()) {
    DWORD len = 0;
    if (SUCCEEDED(b2->GetContiguousLength(&len))) buf->SetCurrentLength(len);
  }
  com_ptr<IMFSample> sample;
  if (FAILED(MFCreateSample(sample.put()))) return false;
  sample->AddBuffer(buf.get());
  sample->SetSampleTime(pts);
  sample->SetSampleDuration(frameDur_);
  HRESULT hr = mft_->ProcessInput(0, sample.get(), 0);
  if (FAILED(hr)) {
    dropped_++;
    return false;
  }
  return true;
}

void VideoEncoder::PullOutput() {
  MFT_OUTPUT_DATA_BUFFER odb{};
  if (!providesSamples_) {
    // one output sample reused for every frame (outSize_ can be 8 MB: don't allocate that 60+ times a second)
    if (!ownSample_) {
      com_ptr<IMFMediaBuffer> b;
      if (FAILED(MFCreateSample(ownSample_.put())) || FAILED(MFCreateMemoryBuffer(outSize_, b.put()))) {
        ownSample_ = nullptr;
        return;
      }
      ownSample_->AddBuffer(b.get());
    }
    com_ptr<IMFMediaBuffer> b;
    if (SUCCEEDED(ownSample_->GetBufferByIndex(0, b.put()))) b->SetCurrentLength(0);
    ownSample_->DeleteAllItems();  // no stale CleanPoint / time from the last frame
    odb.pSample = ownSample_.get();
  }
  DWORD status = 0;
  HRESULT hr = mft_->ProcessOutput(0, 1, &odb, &status);
  if (odb.pEvents) odb.pEvents->Release();

  if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
    com_ptr<IMFMediaType> t;
    if (SUCCEEDED(mft_->GetOutputAvailableType(0, 0, t.put()))) mft_->SetOutputType(0, t.get(), 0);
    std::lock_guard lk(typeMtx_);
    RefreshOutputTypeLocked();
    haveSeqHeader_ = false;
    return;
  }
  if (FAILED(hr) || !odb.pSample) {
    if (providesSamples_ && odb.pSample) odb.pSample->Release();  // the MFT's sample is ours to free
    return;
  }

  IMFSample* s = odb.pSample;
  auto pkt = std::make_shared<Packet>();
  pkt->stream = 0;
  com_ptr<IMFMediaBuffer> cb;
  if (SUCCEEDED(s->ConvertToContiguousBuffer(cb.put()))) {
    BYTE* p = nullptr;
    DWORD len = 0;
    if (SUCCEEDED(cb->Lock(&p, nullptr, &len))) {
      pkt->data.assign(p, p + len);
      cb->Unlock();
    }
  }
  LONGLONG t = 0, d = 0;
  s->GetSampleTime(&t);
  if (FAILED(s->GetSampleDuration(&d)) || d <= 0) d = frameDur_;
  pkt->pts = t;
  pkt->dur = d;
  pkt->key = MFGetAttributeUINT32(s, MFSampleExtension_CleanPoint, FALSE) != 0;
  if (providesSamples_) s->Release();

  if (pkt->data.empty()) return;
  if (pkt->key && !haveSeqHeader_) EnsureSequenceHeader(pkt->data);
  if (cb_) cb_(pkt);
}

void VideoEncoder::RefreshOutputTypeLocked() {
  com_ptr<IMFMediaType> cur;
  if (FAILED(mft_->GetOutputCurrentType(0, cur.put()))) return;
  outType_ = nullptr;
  MFCreateMediaType(outType_.put());
  cur->CopyAllItems(outType_.get());
}

// The MP4 muxer needs SPS/PPS (+VPS for HEVC). Most drivers put them on the
// output type; if not, pull them out of the first Annex-B keyframe.
void VideoEncoder::EnsureSequenceHeader(const std::vector<uint8_t>& d) {
  std::lock_guard lk(typeMtx_);
  if (!outType_) RefreshOutputTypeLocked();
  if (!outType_) return;
  UINT32 size = 0;
  if (SUCCEEDED(outType_->GetBlobSize(MF_MT_MPEG_SEQUENCE_HEADER, &size)) && size > 0) {
    haveSeqHeader_ = true;
    return;
  }
  const bool hevc = subtype_ == MFVideoFormat_HEVC;
  std::vector<std::pair<size_t, size_t>> nals;  // (payload start, start code pos)
  for (size_t i = 0; i + 3 <= d.size();) {
    if (d[i] == 0 && d[i + 1] == 0 && d[i + 2] == 1) {
      nals.push_back({i + 3, i});
      i += 3;
    } else {
      ++i;
    }
  }
  std::vector<uint8_t> hdr;
  for (size_t k = 0; k < nals.size(); ++k) {
    size_t b = nals[k].first;
    size_t e = (k + 1 < nals.size()) ? nals[k + 1].second : d.size();
    while (e > b && d[e - 1] == 0) --e;
    if (b >= e) continue;
    int type = hevc ? (d[b] >> 1) & 0x3F : d[b] & 0x1F;
    bool ps = hevc ? (type >= 32 && type <= 34) : (type == 7 || type == 8);
    if (!ps) continue;
    const uint8_t sc[4] = {0, 0, 0, 1};
    hdr.insert(hdr.end(), sc, sc + 4);
    hdr.insert(hdr.end(), d.begin() + b, d.begin() + e);
  }
  if (!hdr.empty()) outType_->SetBlob(MF_MT_MPEG_SEQUENCE_HEADER, hdr.data(), (UINT32)hdr.size());
  haveSeqHeader_ = true;
}

com_ptr<IMFMediaType> VideoEncoder::OutputType() {
  std::lock_guard lk(typeMtx_);
  if (!outType_ && mft_) RefreshOutputTypeLocked();
  if (!outType_) return nullptr;
  com_ptr<IMFMediaType> copy;
  MFCreateMediaType(copy.put());
  outType_->CopyAllItems(copy.get());
  return copy;
}

void VideoEncoder::Stop() {
  if (!mft_) return;
  stopping_ = true;
  mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
  mft_->ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, 0);
  if (th_.joinable()) {
    auto fut = loopDone_.get_future();
    if (fut.wait_for(std::chrono::seconds(2)) != std::future_status::ready) {
      if (auto sd = mft_.try_as<IMFShutdown>()) sd->Shutdown();  // unblocks GetEvent
    }
    th_.join();
  }
  mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
  if (auto sd = mft_.try_as<IMFShutdown>()) sd->Shutdown();
  gen_ = nullptr;
  mft_ = nullptr;
  ownSample_ = nullptr;
  cb_ = nullptr;
}

std::string ListEncodersJson() {
  std::string out = "[";
  bool first = true;
  const std::pair<const char*, GUID> codecs[] = {{"hevc", MFVideoFormat_HEVC}, {"h264", MFVideoFormat_H264}};
  for (auto& [codec, sub] : codecs) {
    MFT_REGISTER_TYPE_INFO info{MFMediaType_Video, sub};
    IMFActivate** acts = nullptr;
    UINT32 n = 0;
    if (FAILED(MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER, nullptr, &info,
                         &acts, &n)))
      continue;
    for (UINT32 i = 0; i < n; ++i) {
      std::wstring ven, name;
      wchar_t* s = nullptr;
      UINT32 len = 0;
      if (SUCCEEDED(acts[i]->GetAllocatedString(MFT_ENUM_HARDWARE_VENDOR_ID_Attribute, &s, &len))) { ven = s; CoTaskMemFree(s); }
      if (SUCCEEDED(acts[i]->GetAllocatedString(MFT_FRIENDLY_NAME_Attribute, &s, &len))) { name = s; CoTaskMemFree(s); }
      const char* vendor = ven.find(L"10DE") != std::wstring::npos ? "nvidia"
                           : ven.find(L"1002") != std::wstring::npos ? "amd"
                           : ven.find(L"8086") != std::wstring::npos ? "intel" : "other";
      out += std::string(first ? "" : ",") + "{\"codec\":\"" + codec + "\",\"vendor\":\"" + vendor + "\",\"name\":\"" +
             JsonEscape(name) + "\"}";
      first = false;
      acts[i]->Release();
    }
    CoTaskMemFree(acts);
  }
  return out + "]";
}
