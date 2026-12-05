#include "VideoCapture.h"

#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>

using namespace winrt::Windows::Graphics;
using namespace winrt::Windows::Graphics::Capture;
using namespace winrt::Windows::Graphics::DirectX;
using namespace winrt::Windows::Graphics::DirectX::Direct3D11;

static BOOL CALLBACK EnumMon(HMONITOR m, HDC, LPRECT, LPARAM p) {
  reinterpret_cast<std::vector<HMONITOR>*>(p)->push_back(m);
  return TRUE;
}

bool VideoCapture::Init(const VideoSettings& s, HWND window) {
  s_ = s;
  dev_ = nullptr; ctx_ = nullptr; mgr_ = nullptr; item_ = nullptr; rtDevice_ = nullptr; vdev_ = nullptr; vctx_ = nullptr;
  frameDur_ = 10'000'000 / s.fps;

  D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0};
  HR_CHECK(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr,
                             D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT, levels,
                             ARRAYSIZE(levels), D3D11_SDK_VERSION, dev_.put(), nullptr, ctx_.put()),
           "D3D11CreateDevice");

  if (auto mt = dev_.try_as<ID3D11Multithread>()) mt->SetMultithreadProtected(TRUE);

  auto dxgiDev = dev_.as<IDXGIDevice>();
  dxgiDev->SetGPUThreadPriority(7);  // best effort: keeps capture smooth when the GPU is pegged
  {
    com_ptr<IDXGIAdapter> ad;
    DXGI_ADAPTER_DESC d{};
    if (SUCCEEDED(dxgiDev->GetAdapter(ad.put())) && SUCCEEDED(ad->GetDesc(&d))) {
      vendor_ = d.VendorId;
      Log("GPU: %s (vendor 0x%04X)", Utf8(d.Description).c_str(), d.VendorId);
    }
  }

  HR_CHECK(MFCreateDXGIDeviceManager(&resetToken_, mgr_.put()), "MFCreateDXGIDeviceManager");
  HR_CHECK(mgr_->ResetDevice(dev_.get(), resetToken_), "ResetDevice");

  com_ptr<::IInspectable> insp;
  HR_CHECK(CreateDirect3D11DeviceFromDXGIDevice(dxgiDev.get(), insp.put()),
           "CreateDirect3D11DeviceFromDXGIDevice");
  rtDevice_ = insp.as<IDirect3DDevice>();

  // monitor 0 = primary, then the rest in enumeration order
  std::vector<HMONITOR> mons;
  HMONITOR primary = MonitorFromPoint({0, 0}, MONITOR_DEFAULTTOPRIMARY);
  mons.push_back(primary);
  std::vector<HMONITOR> all;
  EnumDisplayMonitors(nullptr, nullptr, EnumMon, reinterpret_cast<LPARAM>(&all));
  for (auto m : all)
    if (m != primary) mons.push_back(m);
  HMONITOR mon = mons[std::min<size_t>(s.monitor, mons.size() - 1)];

  auto interop = winrt::get_activation_factory<GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
  if (window && IsWindow(window)) {
    HR_CHECK(interop->CreateForWindow(window, winrt::guid_of<GraphicsCaptureItem>(), winrt::put_abi(item_)),
             "CreateForWindow");
    Log("Capturing game window only");
  } else {
    HR_CHECK(interop->CreateForMonitor(mon, winrt::guid_of<GraphicsCaptureItem>(), winrt::put_abi(item_)),
             "CreateForMonitor");
  }

  poolSize_ = item_.Size();
  inW_ = poolSize_.Width;
  inH_ = poolSize_.Height;
  if (s.outputHeight == 0 || s.outputHeight >= inH_) {
    outW_ = inW_ & ~1u;
    outH_ = inH_ & ~1u;
  } else {
    outH_ = s.outputHeight & ~1u;
    outW_ = UINT((uint64_t)inW_ * outH_ / inH_) & ~1u;
  }
  Log("Capture %ux%u -> encode %ux%u @ %u fps", inW_, inH_, outW_, outH_, s.fps);
  return true;
}

bool VideoCapture::Start(FrameCb cb, HWND badgeWindow, std::function<void(int64_t)> onBadge) {
  badgeWindow_ = badgeWindow;
  onBadge_ = std::move(onBadge);
  badgeEdge_ = {};
  badgeDue_ = badgeSamplePts_ = 0;
  cb_ = std::move(cb);
  vdev_ = dev_.as<ID3D11VideoDevice>();
  vctx_ = ctx_.as<ID3D11VideoContext>();

  D3D11_VIDEO_PROCESSOR_CONTENT_DESC cd{};
  cd.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
  cd.InputFrameRate = {s_.fps, 1};
  cd.InputWidth = inW_;
  cd.InputHeight = inH_;
  cd.OutputFrameRate = {s_.fps, 1};
  cd.OutputWidth = outW_;
  cd.OutputHeight = outH_;
  cd.Usage = D3D11_VIDEO_USAGE_OPTIMAL_SPEED;
  HR_CHECK(vdev_->CreateVideoProcessorEnumerator(&cd, vpEnum_.put()), "CreateVideoProcessorEnumerator");
  HR_CHECK(vdev_->CreateVideoProcessor(vpEnum_.get(), 0, vp_.put()), "CreateVideoProcessor");

  // full-range RGB in -> BT.709 limited-range YUV out (what players expect)
  D3D11_VIDEO_PROCESSOR_COLOR_SPACE inCs{};
  inCs.RGB_Range = 0;
  D3D11_VIDEO_PROCESSOR_COLOR_SPACE outCs{};
  outCs.YCbCr_Matrix = 1;
  outCs.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_16_235;
  vctx_->VideoProcessorSetStreamColorSpace(vp_.get(), 0, &inCs);
  vctx_->VideoProcessorSetOutputColorSpace(vp_.get(), &outCs);
  vctx_->VideoProcessorSetStreamAutoProcessingMode(vp_.get(), 0, FALSE);

  D3D11_TEXTURE2D_DESC td{};
  td.Width = outW_;
  td.Height = outH_;
  td.MipLevels = 1;
  td.ArraySize = 1;
  td.Format = DXGI_FORMAT_NV12;
  td.SampleDesc.Count = 1;
  td.Usage = D3D11_USAGE_DEFAULT;
  td.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_VIDEO_ENCODER;
  for (int i = 0; i < kPool; ++i) {
    nv12_[i] = nullptr;
    if (FAILED(dev_->CreateTexture2D(&td, nullptr, nv12_[i].put()))) {
      td.BindFlags = D3D11_BIND_RENDER_TARGET;  // older drivers
      HR_CHECK(dev_->CreateTexture2D(&td, nullptr, nv12_[i].put()), "CreateTexture2D(NV12)");
    }
    D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC ov{};
    ov.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
    outViews_[i] = nullptr;
    HR_CHECK(vdev_->CreateVideoProcessorOutputView(nv12_[i].get(), vpEnum_.get(), &ov, outViews_[i].put()),
             "CreateVideoProcessorOutputView");
  }

  try {
    // Windows 11: no yellow capture border (best effort)
    GraphicsCaptureAccess::RequestAccessAsync(GraphicsCaptureAccessKind::Borderless).get();
  } catch (...) {
  }

  pool_ = Direct3D11CaptureFramePool::CreateFreeThreaded(rtDevice_, DirectXPixelFormat::B8G8R8A8UIntNormalized, 2,
                                                         poolSize_);
  session_ = pool_.CreateCaptureSession(item_);
  try { session_.IsCursorCaptureEnabled(s_.captureCursor); } catch (...) {}
  try { session_.IsBorderRequired(false); } catch (...) {}
  revoker_ = pool_.FrameArrived(winrt::auto_revoke, {this, &VideoCapture::OnFrame});
  nextDue_ = 0;
  session_.StartCapture();
  return true;
}

void VideoCapture::OnFrame(Direct3D11CaptureFramePool const& pool, winrt::Windows::Foundation::IInspectable const&) {
  auto frame = pool.TryGetNextFrame();
  if (!frame) return;
  std::lock_guard lk(frameMtx_);

  const int64_t pts = frame.SystemRelativeTime().count();
  // FPS cap without drifting: accept a frame when it reaches the next slot
  if (nextDue_ != 0 && pts < nextDue_ - frameDur_ / 4) {
    frame.Close();
    return;
  }
  nextDue_ = (nextDue_ == 0 || pts - nextDue_ > frameDur_) ? pts + frameDur_ : nextDue_ + frameDur_;

  auto size = frame.ContentSize();
  if (size.Width != poolSize_.Width || size.Height != poolSize_.Height) {
    poolSize_ = size;
    inViews_.clear();
    pool_.Recreate(rtDevice_, DirectXPixelFormat::B8G8R8A8UIntNormalized, 2, size);
  }

  auto access = frame.Surface().as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
  com_ptr<ID3D11Texture2D> tex;
  if (FAILED(access->GetInterface(IID_PPV_ARGS(tex.put())))) {
    frame.Close();
    return;
  }

  auto it = inViews_.find(tex.get());
  if (it == inViews_.end()) {
    if (inViews_.size() > 8) inViews_.clear();
    D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC iv{};
    iv.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
    com_ptr<ID3D11VideoProcessorInputView> view;
    if (FAILED(vdev_->CreateVideoProcessorInputView(tex.get(), vpEnum_.get(), &iv, view.put()))) {
      frame.Close();
      return;
    }
    it = inViews_.emplace(tex.get(), view).first;
  }

  const int i = next_;
  next_ = (next_ + 1) % kPool;

  RECT src{0, 0, size.Width, size.Height};
  vctx_->VideoProcessorSetStreamSourceRect(vp_.get(), 0, TRUE, &src);
  D3D11_VIDEO_PROCESSOR_STREAM st{};
  st.Enable = TRUE;
  st.pInputSurface = it->second.get();
  vctx_->VideoProcessorBlt(vp_.get(), outViews_[i].get(), 0, 1, &st);
  if (onBadge_) SampleDeadlockBadge(tex.get(), size.Width, size.Height, pts);
  frame.Close();

  if (cb_) cb_(nv12_[i].get(), pts);
}

void VideoCapture::SampleDeadlockBadge(ID3D11Texture2D* frame, UINT w, UINT h, int64_t pts) {
  if (GetForegroundWindow() != badgeWindow_) { badgeSamplePts_ = 0; return; }
  if (pts < badgeDue_) return;
  badgeDue_ = pts + 2'000'000;  // 5 Hz, independent of capture FPS
  D3D11_TEXTURE2D_DESC source{};
  frame->GetDesc(&source);
  if (h < 360 || w < h || w > source.Width || h > source.Height) return;
  const UINT width = h * 2 / 9, height = h * 17 / 72;
  if (!badgeReadback_ || badgeFrameHeight_ != h) {
    badgeReadback_ = nullptr;
    badgeSamplePts_ = 0;
    badgeFrameHeight_ = h;
    D3D11_TEXTURE2D_DESC staging{};
    staging.Width = width;
    staging.Height = height;
    staging.MipLevels = staging.ArraySize = staging.SampleDesc.Count = 1;
    staging.Format = source.Format;
    staging.Usage = D3D11_USAGE_STAGING;
    staging.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    if (FAILED(dev_->CreateTexture2D(&staging, nullptr, badgeReadback_.put()))) return;
  }
  if (badgeSamplePts_) {
    D3D11_MAPPED_SUBRESOURCE data{};
    // If the GPU is busy, keep encoding and try this sample on the next tick.
    const auto hr = ctx_->Map(badgeReadback_.get(), 0, D3D11_MAP_READ, D3D11_MAP_FLAG_DO_NOT_WAIT, &data);
    if (FAILED(hr)) return;
    const bool visible = DeadlockHud::HasKillBadge(static_cast<const uint8_t*>(data.pData), data.RowPitch, width, height, h);
    ctx_->Unmap(badgeReadback_.get(), 0);
    if (badgeEdge_.Update(visible)) onBadge_(badgeSamplePts_);
  }
  const UINT left = (w - width) / 2, top = h * 5 / 36;
  const D3D11_BOX crop{left, top, 0, left + width, top + height, 1};
  ctx_->CopySubresourceRegion(badgeReadback_.get(), 0, 0, 0, 0, frame, 0, &crop);
  badgeSamplePts_ = pts;
}

void VideoCapture::Stop() {
  revoker_.revoke();
  if (session_) { session_.Close(); session_ = nullptr; }
  if (pool_) { pool_.Close(); pool_ = nullptr; }
  std::lock_guard lk(frameMtx_);
  inViews_.clear();
  for (int i = 0; i < kPool; ++i) { outViews_[i] = nullptr; nv12_[i] = nullptr; }
  vp_ = nullptr;
  vpEnum_ = nullptr;
  cb_ = nullptr;
  onBadge_ = nullptr;
  badgeReadback_ = nullptr;
}
