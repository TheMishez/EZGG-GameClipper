#include "Webcam.h"

#include <cmath>
#include <sstream>

static std::wstring AttrString(IMFActivate* a, REFGUID key) {
  WCHAR* s = nullptr;
  UINT32 n = 0;
  std::wstring out;
  if (SUCCEEDED(a->GetAllocatedString(key, &s, &n)) && s) out.assign(s, n);
  CoTaskMemFree(s);
  return out;
}

static std::vector<com_ptr<IMFActivate>> EnumCameras() {
  std::vector<com_ptr<IMFActivate>> out;
  com_ptr<IMFAttributes> a;
  if (FAILED(MFCreateAttributes(a.put(), 1))) return out;
  a->SetGUID(MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE, MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_GUID);
  IMFActivate** arr = nullptr;
  UINT32 n = 0;
  if (FAILED(MFEnumDeviceSources(a.get(), &arr, &n))) return out;
  for (UINT32 i = 0; i < n; ++i) {
    com_ptr<IMFActivate> p;
    p.attach(arr[i]);
    out.push_back(std::move(p));
  }
  CoTaskMemFree(arr);
  return out;
}

std::string ListCamerasJson() {
  std::ostringstream js;
  js << "[";
  bool first = true;
  for (auto& c : EnumCameras()) {
    js << (first ? "" : ",") << "{\"id\":\"" << JsonEscape(AttrString(c.get(), MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK))
       << "\",\"name\":\"" << JsonEscape(AttrString(c.get(), MF_DEVSOURCE_ATTRIBUTE_FRIENDLY_NAME)) << "\"}";
    first = false;
  }
  js << "]";
  return js.str();
}

bool Webcam::Start(const std::wstring& deviceId, UINT height, UINT fps, ID3D11Device* dev, IMFDXGIDeviceManager* mgr,
                   UINT vendor, const VideoSettings& base, VideoEncoder::PacketCb cb) {
  Stop();
  error_.clear();
  if (abandoned_) {
    error_ = "The webcam got stuck last time. Restart the clipper to use it again.";
    return false;
  }
  auto cams = EnumCameras();
  if (cams.empty()) {
    error_ = "No webcam found";
    Log("Webcam: none found");
    return false;
  }
  IMFActivate* pick = cams[0].get();
  for (auto& c : cams)
    if (!deviceId.empty() && AttrString(c.get(), MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK) == deviceId) pick = c.get();
  name_ = Utf8(AttrString(pick, MF_DEVSOURCE_ATTRIBUTE_FRIENDLY_NAME));

  HRESULT hr = pick->ActivateObject(IID_PPV_ARGS(src_.put()));
  if (FAILED(hr)) {
    error_ = "Couldn't open the webcam. Another app may be using it, or camera access is off in Windows privacy settings.";
    Log("Webcam: ActivateObject failed 0x%08X", (unsigned)hr);
    return false;
  }
  com_ptr<IMFAttributes> ra;
  MFCreateAttributes(ra.put(), 2);
  ra->SetUINT32(MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING, TRUE);  // decode MJPG / YUY2 -> NV12, resize
  ra->SetUINT32(MF_READWRITE_DISABLE_CONVERTERS, FALSE);
  hr = MFCreateSourceReaderFromMediaSource(src_.get(), ra.get(), reader_.put());
  if (FAILED(hr)) {
    error_ = "Couldn't read from the webcam";
    Log("Webcam: source reader failed 0x%08X", (unsigned)hr);
    src_->Shutdown();
    src_ = nullptr;
    return false;
  }

  // pick the camera mode closest to what we want: the target height (or the next one up) at >= fps
  com_ptr<IMFMediaType> best;
  double bestScore = 1e18;
  UINT nativeW = 0, nativeH = 0;
  for (DWORD i = 0;; ++i) {
    com_ptr<IMFMediaType> t;
    if (FAILED(reader_->GetNativeMediaType((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, i, t.put()))) break;
    UINT32 w = 0, h = 0, num = 0, den = 1;
    MFGetAttributeSize(t.get(), MF_MT_FRAME_SIZE, &w, &h);
    MFGetAttributeRatio(t.get(), MF_MT_FRAME_RATE, &num, &den);
    if (!w || !h) continue;
    const double rate = den ? double(num) / den : 0;
    double score = std::abs(double(h) - height) + (h < height ? 2000 : 0);  // prefer not upscaling
    if (rate + 0.5 < fps) score += 5000;                                     // too slow
    score += std::abs(rate - fps) * 2;
    if (score < bestScore) { bestScore = score; best = t; nativeW = w; nativeH = h; }
  }
  if (best) reader_->SetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, nullptr, best.get());
  if (!nativeH) { nativeW = 1280; nativeH = 720; }

  h_ = std::min<UINT>(height, nativeH) & ~1u;
  w_ = UINT(std::lround(double(nativeW) * h_ / nativeH / 2.0)) * 2;
  com_ptr<IMFMediaType> out;
  MFCreateMediaType(out.put());
  out->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
  out->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
  MFSetAttributeSize(out.get(), MF_MT_FRAME_SIZE, w_, h_);
  hr = reader_->SetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, nullptr, out.get());
  if (FAILED(hr)) {
    error_ = "The webcam's video format isn't supported";
    Log("Webcam: NV12 %ux%u not available 0x%08X", w_, h_, (unsigned)hr);
    Stop();
    return false;
  }

  dev_.copy_from(dev);
  dev_->GetImmediateContext(ctx_.put());  // the capture device is multithread protected
  D3D11_TEXTURE2D_DESC td{};
  td.Width = w_;
  td.Height = h_;
  td.MipLevels = 1;
  td.ArraySize = 1;
  td.Format = DXGI_FORMAT_NV12;
  td.SampleDesc.Count = 1;
  td.Usage = D3D11_USAGE_STAGING;
  td.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
  if (FAILED(dev_->CreateTexture2D(&td, nullptr, staging_.put()))) {
    error_ = "Webcam texture setup failed";
    Stop();
    return false;
  }
  td.Usage = D3D11_USAGE_DEFAULT;
  td.CPUAccessFlags = 0;
  td.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_VIDEO_ENCODER;
  for (auto& t : tex_)
    if (FAILED(dev_->CreateTexture2D(&td, nullptr, t.put()))) {
      td.BindFlags = D3D11_BIND_RENDER_TARGET;  // older drivers
      if (FAILED(dev_->CreateTexture2D(&td, nullptr, t.put()))) {
        error_ = "Webcam texture setup failed";
        Stop();
        return false;
      }
    }

  VideoSettings vs = base;
  vs.codec = L"h264";  // plays everywhere, and the facecam is small
  vs.rateControl = L"vbr";
  vs.bitrateKbps = h_ >= 1000 ? 8000 : h_ >= 700 ? 5000 : 2500;
  vs.maxBitrateKbps = vs.bitrateKbps * 3 / 2;
  vs.fps = fps;
  vs.keyframeSec = 1;
  vs.outputHeight = 0;
  if (!enc_.Init(dev_.get(), mgr, vendor, vs, w_, h_, std::move(cb))) {
    error_ = "No hardware encoder free for the webcam";
    Stop();
    return false;
  }
  running_ = true;
  loopDone_ = false;
  th_ = std::thread([this] { Loop(); });
  Log("Webcam: %s at %ux%u %ufps (%s)", name_.c_str(), w_, h_, fps, enc_.Name().c_str());
  return true;
}

bool Webcam::Upload(IMFSample* s, ID3D11Texture2D*& out) {
  com_ptr<IMFMediaBuffer> buf;
  if (FAILED(s->ConvertToContiguousBuffer(buf.put()))) return false;
  BYTE* src = nullptr;
  LONG pitch = 0;
  com_ptr<IMF2DBuffer> b2 = buf.try_as<IMF2DBuffer>();
  DWORD maxLen = 0, len = 0;
  bool locked2d = false;
  if (b2 && SUCCEEDED(b2->Lock2D(&src, &pitch))) locked2d = true;
  else if (SUCCEEDED(buf->Lock(&src, &maxLen, &len))) pitch = (LONG)w_;
  else return false;
  if (pitch < 0) {  // bottom-up never happens for NV12, but don't read backwards
    locked2d ? b2->Unlock2D() : buf->Unlock();
    return false;
  }

  D3D11_MAPPED_SUBRESOURCE m{};
  bool ok = SUCCEEDED(ctx_->Map(staging_.get(), 0, D3D11_MAP_WRITE, 0, &m));
  if (ok) {
    BYTE* dst = static_cast<BYTE*>(m.pData);
    for (UINT y = 0; y < h_; ++y) memcpy(dst + size_t(y) * m.RowPitch, src + size_t(y) * pitch, w_);  // Y
    const BYTE* uvSrc = src + size_t(pitch) * h_;
    BYTE* uvDst = dst + size_t(m.RowPitch) * h_;
    for (UINT y = 0; y < h_ / 2; ++y) memcpy(uvDst + size_t(y) * m.RowPitch, uvSrc + size_t(y) * pitch, w_);  // UV
    ctx_->Unmap(staging_.get(), 0);
    ID3D11Texture2D* t = tex_[next_].get();
    next_ = (next_ + 1) % kPool;
    ctx_->CopyResource(t, staging_.get());
    out = t;
  }
  locked2d ? b2->Unlock2D() : buf->Unlock();
  return ok;
}

void Webcam::Loop() {
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  int fails = 0;
  while (running_) {
    DWORD si = 0, flags = 0;
    LONGLONG ts = 0;
    com_ptr<IMFSample> s;
    HRESULT hr = reader_->ReadSample((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, &si, &flags, &ts, s.put());
    if (!running_) break;
    if (FAILED(hr) || (flags & (MF_SOURCE_READERF_ERROR | MF_SOURCE_READERF_ENDOFSTREAM))) {
      if (++fails > 20) {
        error_ = "The webcam stopped sending video (unplugged, or another app took it)";
        Log("Webcam: read failed 0x%08X, stopping the webcam", (unsigned)hr);
        break;
      }
      Sleep(50);
      continue;
    }
    if (!s) continue;  // stream tick / gap
    fails = 0;
    const int64_t pts = QpcNow();  // same clock as the game video, so the facecam lines up
    ID3D11Texture2D* t = nullptr;
    if (Upload(s.get(), t) && t) enc_.Submit(t, pts);
  }
  running_ = false;
  loopDone_ = true;
  CoUninitialize();
}

void Webcam::Stop() {
  running_ = false;
  if (th_.joinable()) {
    // the camera keeps sending frames, so the loop normally notices within a frame and exits by itself
    auto waitDone = [this](int ms) {
      for (int i = 0; i < ms / 10 && !loopDone_; ++i) Sleep(10);
      return loopDone_.load();
    };
    if (!waitDone(1500)) {
      Log("Webcam: no frame for 1.5 s, closing the camera to stop it");
      if (src_) src_->Shutdown();  // makes a waiting ReadSample give up
      if (!waitDone(3000)) {
        // never hang the recorder for the webcam: leave the stuck thread (and what it uses) behind
        Log("Webcam: the camera didn't let go, leaving it (restart the clipper to use the webcam again)");
        th_.detach();
        abandoned_ = true;
        return;
      }
    }
    th_.join();
  }
  if (src_) src_->Shutdown();
  enc_.Stop();
  reader_ = nullptr;
  src_ = nullptr;
  for (auto& t : tex_) t = nullptr;
  staging_ = nullptr;
  ctx_ = nullptr;
  dev_ = nullptr;
}
