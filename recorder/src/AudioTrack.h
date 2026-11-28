#pragma once
#include "Common.h"
#include "ReplayBuffer.h"

#include <audioclient.h>
#include <mmdeviceapi.h>

// Shared PCM ring used to mix the mic into the game-audio track.
// Positions are absolute 48 kHz frame indexes on the QPC clock, so the two
// devices line up even though they deliver audio at different moments.
class MixBus {
 public:
  void Reset();
  void Write(int64_t absStart, const int16_t* pcm, uint32_t frames, float gain);  // pcm null = silence
  void MixInto(int64_t absStart, int16_t* dst, uint32_t frames);                  // adds what it has

 private:
  static constexpr int64_t kFrames = 48000 * 2;  // 2 s
  std::mutex m_;
  std::vector<int16_t> ring_ = std::vector<int16_t>(kFrames * 2, 0);
  int64_t first_ = -1, end_ = -1;
};

// WASAPI capture (system loopback or microphone) -> AAC (Windows built-in encoder).
//   Encode mode: this source is its own track in the clip.
//   Bus mode:    mic only -> writes PCM into a MixBus, no track of its own.
// A track given a bus to read mixes the bus in (with a 100 ms delay so the mic
// has always arrived) before encoding.
class AudioTrack {
 public:
  using PacketCb = std::function<void(PacketPtr)>;

  // deviceId: endpoint id from ListAudioDevicesJson(); empty = Windows default
  // writeBus: send PCM here instead of encoding.  readBus: mix this bus in.
  bool Init(bool loopback, const std::wstring& deviceId, int stream, uint32_t kbps, float gain, PacketCb cb,
            MixBus* writeBus = nullptr, MixBus* readBus = nullptr);
  void Start();
  void Stop();
  com_ptr<IMFMediaType> OutputType();

 private:
  void Loop();
  void Feed(const BYTE* pcm, UINT32 frames);  // pcm null = silence
  void Flush(bool all);
  void Encode(const int16_t* pcm, UINT32 frames);
  void Pull();
  int64_t AbsPos(int64_t frameOffset) const;

  static constexpr UINT32 kRate = 48000;
  static constexpr UINT32 kBlock = 4;  // 16-bit stereo

  bool loopback_ = false;
  int stream_ = 1;
  float gain_ = 1.0f;
  PacketCb cb_;
  MixBus* writeBus_ = nullptr;
  MixBus* readBus_ = nullptr;
  com_ptr<IAudioClient> client_;
  com_ptr<IAudioCaptureClient> capture_;
  com_ptr<IMFTransform> aac_;
  std::thread th_;
  std::atomic<bool> running_{false};
  int64_t base_ = -1;            // QPC time of frame 0
  int64_t recv_ = 0;             // frames received (incl. filled silence)
  int64_t fed_ = 0;              // frames sent to the encoder / bus
  std::vector<int16_t> pending_; // received but not yet mixed+encoded
};

// {"outputs":[{"id","name","default"}...],"inputs":[...]} for the settings UI
std::string ListAudioDevicesJson();
