#pragma once
#include "Common.h"
#include "Settings.h"
#include "DeadlockHud.h"

#include <map>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <winrt/Windows.Security.Authorization.AppCapabilityAccess.h>

// Windows.Graphics.Capture -> GPU colour convert/scale (BGRA -> NV12) -> callback.
// Frames never leave VRAM. No injection into the game process.
class VideoCapture {
 public:
  using FrameCb = std::function<void(ID3D11Texture2D* nv12, int64_t pts)>;

  // window = capture only that game window; nullptr = whole monitor
  bool Init(const VideoSettings& s, HWND window = nullptr);
  bool Start(FrameCb cb, std::function<bool()> canEncode, std::function<void(int64_t, int)> onBadge = {});
  void Stop();

  ID3D11Device* Device() const { return dev_.get(); }
  IMFDXGIDeviceManager* Manager() const { return mgr_.get(); }
  UINT OutWidth() const { return outW_; }
  UINT OutHeight() const { return outH_; }
  UINT AdapterVendor() const { return vendor_; }

 private:
  void OnFrame(winrt::Windows::Graphics::Capture::Direct3D11CaptureFramePool const& pool,
               winrt::Windows::Foundation::IInspectable const&);

  void SampleDeadlockBadge(ID3D11Texture2D* frame, UINT w, UINT h, int64_t pts);
  HWND captureWindow_ = nullptr;
  HMONITOR captureMonitor_ = nullptr;
  HWND badgeForeground_ = nullptr;
  DWORD badgePid_ = 0;
  bool badgeIsDeadlock_ = false;
  bool badgeLogged_ = false;
  std::function<void(int64_t, int)> onBadge_;
  DeadlockHud::BadgeEdge badgeEdge_;
  com_ptr<ID3D11Texture2D> badgeReadback_;
  int64_t badgeDue_ = 0, badgeSamplePts_ = 0;
  UINT badgeFrameHeight_ = 0;

  VideoSettings s_;
  FrameCb cb_;
  std::function<bool()> canEncode_;
  com_ptr<ID3D11Device> dev_;
  com_ptr<ID3D11DeviceContext> ctx_;
  com_ptr<IMFDXGIDeviceManager> mgr_;
  UINT resetToken_ = 0;
  UINT vendor_ = 0;

  winrt::Windows::Graphics::DirectX::Direct3D11::IDirect3DDevice rtDevice_{nullptr};
  winrt::Windows::Graphics::Capture::GraphicsCaptureItem item_{nullptr};
  winrt::Windows::Graphics::Capture::Direct3D11CaptureFramePool pool_{nullptr};
  winrt::Windows::Graphics::Capture::GraphicsCaptureSession session_{nullptr};
  winrt::Windows::Graphics::Capture::Direct3D11CaptureFramePool::FrameArrived_revoker revoker_;
  winrt::Windows::Graphics::SizeInt32 poolSize_{};

  com_ptr<ID3D11VideoDevice> vdev_;
  com_ptr<ID3D11VideoContext> vctx_;
  com_ptr<ID3D11VideoProcessorEnumerator> vpEnum_;
  com_ptr<ID3D11VideoProcessor> vp_;
  std::map<ID3D11Texture2D*, com_ptr<ID3D11VideoProcessorInputView>> inViews_;

  static constexpr int kPool = 8;
  com_ptr<ID3D11Texture2D> nv12_[kPool];
  com_ptr<ID3D11VideoProcessorOutputView> outViews_[kPool];
  int next_ = 0;

  UINT inW_ = 0, inH_ = 0, outW_ = 0, outH_ = 0;
  int64_t frameDur_ = 166666;
  int64_t nextDue_ = 0;
  std::mutex frameMtx_;
};
