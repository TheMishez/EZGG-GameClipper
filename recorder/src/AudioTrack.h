#pragma once
#include "Common.h"
#include "ReplayBuffer.h"

#include <audioclient.h>
#include <mmdeviceapi.h>

// WASAPI capture (system loopback or microphone) -> AAC (Windows built-in encoder).
// Each source becomes its own audio track in the clip.
class AudioTrack {
 public:
  using PacketCb = std::function<void(PacketPtr)>;

  bool Init(bool loopback, int stream, uint32_t kbps, PacketCb cb);
  void Start();
  void Stop();
  com_ptr<IMFMediaType> OutputType();
  bool Active() const { return aac_ != nullptr; }

 private:
  void Loop();
  void Feed(const BYTE* pcm, UINT32 frames);
  void Pull();

  static constexpr UINT32 kRate = 48000;
  static constexpr UINT32 kBlock = 4;  // 16-bit stereo

  bool loopback_ = false;
  int stream_ = 1;
  PacketCb cb_;
  com_ptr<IAudioClient> client_;
  com_ptr<IAudioCaptureClient> capture_;
  com_ptr<IMFTransform> aac_;
  std::thread th_;
  std::atomic<bool> running_{false};
  int64_t base_ = -1;
  int64_t fed_ = 0;  // frames given to the encoder
  std::vector<BYTE> zeros_;
};
