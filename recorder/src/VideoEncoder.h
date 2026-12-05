#pragma once
#include "Common.h"
#include "ReplayBuffer.h"
#include "Settings.h"

#include <future>

// Hardware H.264/HEVC encoder via Media Foundation (NVENC / AMF / QuickSync
// are exposed as hardware MFTs by the GPU drivers). Input stays on the GPU.
// [{"codec":"hevc","vendor":"nvidia","name":"NVIDIA HEVC Encoder MFT"},...] hardware encoders on this PC
std::string ListEncodersJson();

class VideoEncoder {
 public:
  using PacketCb = std::function<void(PacketPtr)>;

  bool Init(ID3D11Device* dev, IMFDXGIDeviceManager* mgr, UINT adapterVendor, const VideoSettings& s, UINT w,
            UINT h, PacketCb cb);
  bool CanAcceptFrame();  // count backpressure before doing GPU work
  bool Submit(ID3D11Texture2D* nv12, int64_t pts);  // false = encoder busy, frame dropped
  void Stop();

  com_ptr<IMFMediaType> OutputType();  // clone, safe to hand to the muxer
  const std::string& Name() const { return name_; }
  uint64_t Dropped() const { return dropped_; }

 private:
  void EventLoop();
  void PullOutput();
  void RefreshOutputTypeLocked();
  void EnsureSequenceHeader(const std::vector<uint8_t>& keyframe);

  com_ptr<IMFTransform> mft_;
  com_ptr<IMFMediaEventGenerator> gen_;
  std::thread th_;
  std::promise<void> loopDone_;
  std::atomic<int> needInput_{0};
  std::atomic<bool> stopping_{false};
  std::atomic<uint64_t> dropped_{0};
  bool providesSamples_ = false;
  DWORD outSize_ = 0;
  com_ptr<IMFSample> ownSample_;  // output sample when the MFT doesn't provide its own
  GUID subtype_{};
  int64_t frameDur_ = 166666;
  PacketCb cb_;
  std::string name_;

  std::mutex typeMtx_;
  com_ptr<IMFMediaType> outType_;
  bool haveSeqHeader_ = false;
};
