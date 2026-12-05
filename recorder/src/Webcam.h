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
  // copies: the capture thread can set the error while the app's status poll reads it
  std::string Name() const { std::lock_guard lk(infoM_); return name_; }
  std::string Error() const { std::lock_guard lk(infoM_); return error_; }
  const std::wstring& DeviceId() const { return devId_; }
  // newest frame as NV12 (w x h, tightly packed) for the Settings preview. Asking makes the loop keep copies
  // for the next 3 s (it doesn't copy frames nobody looks at).
  bool Peek(std::vector<uint8_t>& nv12, UINT& w, UINT& h);

 private:
  void Loop();
  bool Upload(IMFSample* s, ID3D11Texture2D*& out);

  com_ptr<IMFMediaSource> src_;
  com_ptr<IMFSourceReader> reader_;
  com_ptr<ID3D11Device> dev_;
  com_ptr<ID3D11DeviceContext> ctx_;
  // a few CPU-writable textures in turn: Map() on one the GPU is still copying from would stall the
  // device the screen capture shares with us
  static constexpr int kStaging = 3;
  com_ptr<ID3D11Texture2D> staging_[kStaging];
  int nextStaging_ = 0;
  static constexpr int kPool = 6;
  com_ptr<ID3D11Texture2D> tex_[kPool];
  int next_ = 0;
  VideoEncoder enc_;
  UINT w_ = 0, h_ = 0;
  std::thread th_;
  std::atomic<bool> running_{false}, loopDone_{true};
  bool abandoned_ = false;  // a stuck camera thread was left behind; the webcam stays off until restart
  mutable std::mutex infoM_;  // guards name_ / error_
  std::string name_, error_;
  void SetError(std::string e) { std::lock_guard lk(infoM_); error_ = std::move(e); }
  std::wstring devId_;
  std::mutex snapM_;
  std::vector<uint8_t> snap_;
  std::atomic<uint64_t> snapUntil_{0};
  uint64_t snapLast_ = 0;
};

// Settings preview while the webcam isn't recording: opens the camera just for the preview and lets go of it
// ~3 s after the page stops asking (and right away when the webcam starts recording).
class CamPreview {
 public:
  ~CamPreview() { Stop(); }
  // false while it's still starting, or with err set when the camera can't be opened
  bool Get(const std::wstring& deviceId, std::vector<uint8_t>& nv12, UINT& w, UINT& h, std::string& name, std::string& err);
  void Stop();

 private:
  void Loop();
  std::mutex m_;
  std::thread th_;
  std::atomic<bool> run_{false}, done_{true};
  std::atomic<uint64_t> lastAsk_{0};
  com_ptr<IMFMediaSource> src_;
  std::wstring dev_;
  std::vector<uint8_t> frame_;
  UINT w_ = 0, h_ = 0;
  std::string name_, err_;
};
CamPreview& TheCamPreview();

// NV12 -> small JPEG (at most maxW wide) for the preview
bool CamJpeg(const std::vector<uint8_t>& nv12, UINT w, UINT h, const std::wstring& path, UINT maxW = 640);
