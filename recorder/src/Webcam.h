#pragma once
#include "Common.h"
#include "ReplayBuffer.h"
#include "VideoEncoder.h"

// [{"id":"<symbolic link>","name":"Logitech BRIO"},...] cameras Windows can see
std::string ListCamerasJson();

// Webcam -> NV12 (Media Foundation does the decode / colour convert / resize on the CPU, it's small)
// -> GPU texture -> its own hardware H.264 encoder -> packets for a separate replay buffer.
// Saved next to each clip as <clip>_cam.mp4 so the Studio can drop it on an overlay track.
class Webcam {
 public:
  // deviceId empty = first camera. height 480 / 720 / 1080.
  ~Webcam() { Stop(); }
  bool Start(const std::wstring& deviceId, UINT height, UINT fps, ID3D11Device* dev, IMFDXGIDeviceManager* mgr,
             UINT vendor, const VideoSettings& base, VideoEncoder::PacketCb cb);
  void Stop();
  bool Running() const { return running_; }
  com_ptr<IMFMediaType> OutputType() { return enc_.OutputType(); }
  const std::string& Name() const { return name_; }
  const std::string& Error() const { return error_; }

 private:
  void Loop();
  bool Upload(IMFSample* s, ID3D11Texture2D*& out);

  com_ptr<IMFMediaSource> src_;
  com_ptr<IMFSourceReader> reader_;
  com_ptr<ID3D11Device> dev_;
  com_ptr<ID3D11DeviceContext> ctx_;
  com_ptr<ID3D11Texture2D> staging_;
  static constexpr int kPool = 6;
  com_ptr<ID3D11Texture2D> tex_[kPool];
  int next_ = 0;
  VideoEncoder enc_;
  UINT w_ = 0, h_ = 0;
  std::thread th_;
  std::atomic<bool> running_{false}, loopDone_{true};
  bool abandoned_ = false;  // a stuck camera thread was left behind; the webcam stays off until restart
  std::string name_, error_;
};
