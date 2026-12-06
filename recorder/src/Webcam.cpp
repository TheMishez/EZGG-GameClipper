#include "Webcam.h"

#include <wincodec.h>

#include <algorithm>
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
  SetError({});
  if (abandoned_) {
    SetError("The webcam got stuck last time. Restart the clipper to use it again.");
    return false;
  }
  auto cams = EnumCameras();
  if (cams.empty()) {
    SetError("No webcam found");
    Log("Webcam: none found");
    return false;
  }
  IMFActivate* pick = cams[0].get();
  for (auto& c : cams)
    if (!deviceId.empty() && AttrString(c.get(), MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK) == deviceId) pick = c.get();
  {
    std::lock_guard lk(infoM_);
    name_ = Utf8(AttrString(pick, MF_DEVSOURCE_ATTRIBUTE_FRIENDLY_NAME));
  }
  devId_ = AttrString(pick, MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK);
  TheCamPreview().Stop();  // the Settings preview may be holding this camera: recording comes first

  HRESULT hr = pick->ActivateObject(IID_PPV_ARGS(src_.put()));
  if (FAILED(hr)) {
    SetError("Couldn't open the webcam. Another app may be using it, or camera access is off in Windows privacy settings.");
    Log("Webcam: ActivateObject failed 0x%08X", (unsigned)hr);
    return false;
  }
  com_ptr<IMFAttributes> ra;
  MFCreateAttributes(ra.put(), 2);
  ra->SetUINT32(MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING, TRUE);  // decode MJPG / YUY2 -> NV12, resize
  ra->SetUINT32(MF_READWRITE_DISABLE_CONVERTERS, FALSE);
  hr = MFCreateSourceReaderFromMediaSource(src_.get(), ra.get(), reader_.put());
  if (FAILED(hr)) {
    SetError("Couldn't read from the webcam");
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
    SetError("The webcam's video format isn't supported");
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
  for (auto& st : staging_)
    if (FAILED(dev_->CreateTexture2D(&td, nullptr, st.put()))) {
      SetError("Webcam texture setup failed");
      Stop();
      return false;
    }
  nextStaging_ = 0;
  td.Usage = D3D11_USAGE_DEFAULT;
  td.CPUAccessFlags = 0;
  td.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_VIDEO_ENCODER;
  for (auto& t : tex_)
    if (FAILED(dev_->CreateTexture2D(&td, nullptr, t.put()))) {
      td.BindFlags = D3D11_BIND_RENDER_TARGET;  // older drivers
      if (FAILED(dev_->CreateTexture2D(&td, nullptr, t.put()))) {
        SetError("Webcam texture setup failed");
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
    SetError("No hardware encoder free for the webcam");
    Stop();
    return false;
  }
  running_ = true;
  loopDone_ = false;
  th_ = std::thread([this] { Loop(); });
  Log("Webcam: %s at %ux%u %ufps (%s)", Name().c_str(), w_, h_, fps, enc_.Name().c_str());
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
  // someone has the Settings preview open: keep a copy of a frame ~30 times a second
  const uint64_t now = GetTickCount64();
  if (now < snapUntil_ && now - snapLast_ >= 30) {
    snapLast_ = now;
    std::lock_guard lk(snapM_);
    snap_.resize(size_t(w_) * h_ * 3 / 2);
    for (UINT y = 0; y < h_ * 3 / 2; ++y) memcpy(snap_.data() + size_t(y) * w_, src + size_t(y) * pitch, w_);
  }

  ID3D11Texture2D* staging = staging_[nextStaging_].get();
  nextStaging_ = (nextStaging_ + 1) % kStaging;
  D3D11_MAPPED_SUBRESOURCE m{};
  bool ok = SUCCEEDED(ctx_->Map(staging, 0, D3D11_MAP_WRITE, 0, &m));
  if (ok) {
    BYTE* dst = static_cast<BYTE*>(m.pData);
    for (UINT y = 0; y < h_; ++y) memcpy(dst + size_t(y) * m.RowPitch, src + size_t(y) * pitch, w_);  // Y
    const BYTE* uvSrc = src + size_t(pitch) * h_;
    BYTE* uvDst = dst + size_t(m.RowPitch) * h_;
    for (UINT y = 0; y < h_ / 2; ++y) memcpy(uvDst + size_t(y) * m.RowPitch, uvSrc + size_t(y) * pitch, w_);  // UV
    ctx_->Unmap(staging, 0);
    ID3D11Texture2D* t = tex_[next_].get();
    next_ = (next_ + 1) % kPool;
    ctx_->CopyResource(t, staging);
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
        SetError("The webcam stopped sending video (unplugged, or another app took it)");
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
  for (auto& st : staging_) st = nullptr;
  ctx_ = nullptr;
  dev_ = nullptr;
}

bool Webcam::Peek(std::vector<uint8_t>& nv12, UINT& w, UINT& h) {
  snapUntil_ = GetTickCount64() + 3000;
  std::lock_guard lk(snapM_);
  if (snap_.empty() || !running_) return false;
  nv12 = snap_;
  w = w_;
  h = h_;
  return true;
}

CamPreview& TheCamPreview() {
  static CamPreview p;
  return p;
}

bool CamPreview::Get(const std::wstring& deviceId, std::vector<uint8_t>& nv12, UINT& w, UINT& h, std::string& name, std::string& err) {
  lastAsk_ = GetTickCount64();
  if (!run_ || deviceId != dev_) {
    Stop();
    std::lock_guard lk(m_);
    dev_ = deviceId;
    frame_.clear();
    err_.clear();
    name_.clear();
    run_ = true;
    done_ = false;
    th_ = std::thread([this] { Loop(); });
  }
  std::lock_guard lk(m_);
  name = name_;
  err = err_;
  if (frame_.empty()) return false;
  nv12 = frame_;
  w = w_;
  h = h_;
  return true;
}

void CamPreview::Stop() {
  run_ = false;
  if (!th_.joinable()) return;
  for (int i = 0; i < 150 && !done_; ++i) Sleep(10);
  if (!done_) {
    std::lock_guard lk(m_);
    if (src_) src_->Shutdown();  // a waiting ReadSample gives up
  }
  for (int i = 0; i < 300 && !done_; ++i) Sleep(10);
  if (done_) th_.join();
  else { Log("Camera preview: the camera didn't let go"); th_.detach(); }
}

void CamPreview::Loop() {
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  auto fail = [&](const char* msg) {
    std::lock_guard lk(m_);
    err_ = msg;
  };
  com_ptr<IMFSourceReader> reader;
  auto cams = EnumCameras();
  if (cams.empty()) fail("No webcam found. Is it plugged in?");
  else {
    IMFActivate* pick = cams[0].get();
    for (auto& c : cams)
      if (!dev_.empty() && AttrString(c.get(), MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK) == dev_) pick = c.get();
    {
      std::lock_guard lk(m_);
      name_ = Utf8(AttrString(pick, MF_DEVSOURCE_ATTRIBUTE_FRIENDLY_NAME));
    }
    com_ptr<IMFMediaSource> src;
    if (FAILED(pick->ActivateObject(IID_PPV_ARGS(src.put()))))
      fail("Couldn't open the camera. Another app may be using it, or camera access is off in Windows Settings > Privacy > Camera.");
    else {
      { std::lock_guard lk(m_); src_ = src; }
      com_ptr<IMFAttributes> ra;
      MFCreateAttributes(ra.put(), 1);
      ra->SetUINT32(MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING, TRUE);
      if (FAILED(MFCreateSourceReaderFromMediaSource(src.get(), ra.get(), reader.put()))) fail("Couldn't read from the camera");
    }
  }
  UINT w = 0, h = 0;
  if (reader) {
    com_ptr<IMFMediaType> nt;
    UINT32 nw = 1280, nh = 720;
    if (SUCCEEDED(reader->GetNativeMediaType((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, nt.put())))
      MFGetAttributeSize(nt.get(), MF_MT_FRAME_SIZE, &nw, &nh);
    if (!nw || !nh) { nw = 1280; nh = 720; }
    w = 640;
    h = UINT(std::lround(640.0 * nh / nw / 2.0)) * 2;
    com_ptr<IMFMediaType> out;
    MFCreateMediaType(out.put());
    out->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    out->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
    MFSetAttributeSize(out.get(), MF_MT_FRAME_SIZE, w, h);
    if (FAILED(reader->SetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, nullptr, out.get()))) {
      fail("The camera's video format isn't supported");
      reader = nullptr;
    }
  }
  int fails = 0;
  while (reader && run_ && GetTickCount64() - lastAsk_ < 3000) {
    DWORD si = 0, flags = 0;
    LONGLONG ts = 0;
    com_ptr<IMFSample> smp;
    const HRESULT hr = reader->ReadSample((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, &si, &flags, &ts, smp.put());
    if (FAILED(hr) || (flags & (MF_SOURCE_READERF_ERROR | MF_SOURCE_READERF_ENDOFSTREAM))) {
      if (++fails > 20) { fail("The camera stopped sending video (unplugged, or another app took it)"); break; }
      Sleep(50);
      continue;
    }
    if (!smp) continue;
    fails = 0;
    com_ptr<IMFMediaBuffer> buf;
    if (FAILED(smp->ConvertToContiguousBuffer(buf.put()))) continue;
    BYTE* p = nullptr;
    LONG pitch = 0;
    auto b2 = buf.try_as<IMF2DBuffer>();
    bool l2 = false;
    DWORD mx = 0, len = 0;
    if (b2 && SUCCEEDED(b2->Lock2D(&p, &pitch))) l2 = true;
    else if (SUCCEEDED(buf->Lock(&p, &mx, &len))) pitch = LONG(w);
    else continue;
    if (pitch >= LONG(w)) {
      std::lock_guard lk(m_);
      frame_.resize(size_t(w) * h * 3 / 2);
      for (UINT y = 0; y < h * 3 / 2; ++y) memcpy(frame_.data() + size_t(y) * w, p + size_t(y) * pitch, w);
      w_ = w;
      h_ = h;
    }
    l2 ? b2->Unlock2D() : buf->Unlock();
  }
  reader = nullptr;
  {
    std::lock_guard lk(m_);
    if (src_) src_->Shutdown();
    src_ = nullptr;
  }
  run_ = false;
  done_ = true;
  CoUninitialize();
}

bool CamJpeg(const std::vector<uint8_t>& nv12, UINT w, UINT h, const std::wstring& path, UINT maxW) {
  if (nv12.size() < size_t(w) * h * 3 / 2 || !w || !h) return false;
  const double k = std::min(1.0, double(maxW) / w);
  const UINT tw = std::max(2u, UINT(w * k)), th = std::max(2u, UINT(h * k));
  std::vector<uint8_t> px(size_t(tw) * th * 4);
  const uint8_t* Y = nv12.data();
  const uint8_t* UV = Y + size_t(w) * h;
  for (UINT y = 0; y < th; ++y) {
    const UINT sy = std::min(h - 1, UINT(y / k));
    for (UINT x = 0; x < tw; ++x) {
      const UINT sx = std::min(w - 1, UINT(x / k));
      const int c = Y[size_t(sy) * w + sx] - 16;
      const uint8_t* uv = UV + size_t(sy / 2) * w + (sx & ~1u);
      const int d = uv[0] - 128, e = uv[1] - 128;
      auto cl = [](int v) { return uint8_t(std::clamp(v, 0, 255)); };
      uint8_t* o = &px[(size_t(y) * tw + x) * 4];
      o[0] = cl((298 * c + 516 * d + 128) >> 8);            // B
      o[1] = cl((298 * c - 100 * d - 208 * e + 128) >> 8);  // G
      o[2] = cl((298 * c + 409 * e + 128) >> 8);            // R
      o[3] = 255;
    }
  }
  com_ptr<IWICImagingFactory> f;
  com_ptr<IWICBitmap> bmp;
  com_ptr<IWICStream> st;
  com_ptr<IWICBitmapEncoder> enc;
  com_ptr<IWICBitmapFrameEncode> fr;
  com_ptr<IPropertyBag2> props;
  if (FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(f.put())))) return false;
  if (FAILED(f->CreateBitmapFromMemory(tw, th, GUID_WICPixelFormat32bppBGR, tw * 4, UINT(px.size()), px.data(), bmp.put()))) return false;
  const std::wstring tmp = path + L".tmp";
  if (FAILED(f->CreateStream(st.put())) || FAILED(st->InitializeFromFilename(tmp.c_str(), GENERIC_WRITE))) return false;
  bool ok = SUCCEEDED(f->CreateEncoder(GUID_ContainerFormatJpeg, nullptr, enc.put())) &&
            SUCCEEDED(enc->Initialize(st.get(), WICBitmapEncoderNoCache)) &&
            SUCCEEDED(enc->CreateNewFrame(fr.put(), props.put())) && SUCCEEDED(fr->Initialize(props.get())) &&
            SUCCEEDED(fr->SetSize(tw, th)) && SUCCEEDED(fr->WriteSource(bmp.get(), nullptr)) && SUCCEEDED(fr->Commit()) &&
            SUCCEEDED(enc->Commit());
  fr = nullptr;
  enc = nullptr;
  st = nullptr;
  if (ok) ok = MoveFileExW(tmp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING) != FALSE;
  else DeleteFileW(tmp.c_str());
  return ok;
}
