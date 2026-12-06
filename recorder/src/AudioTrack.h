#pragma once
#include "Common.h"
#include "ReplayBuffer.h"

#include <audioclient.h>
#include <mmdeviceapi.h>

// Shared PCM ring used to mix one source (mic, Discord) into the game-audio track.
// Positions are absolute 48 kHz frame indexes on the QPC clock, so sources line
// up even though each device delivers audio at different moments.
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

// Where a track's audio comes from.
struct AudioSource {
  enum Kind {
    Device,          // everything playing on an output device (loopback)
    Mic,             // a capture device
    ProcessInclude,  // only this process tree (e.g. the game, Discord)     Win10 2004+
    ProcessExclude,  // everything except this process tree (e.g. Spotify)  Win10 2004+
  } kind = Device;
  std::wstring deviceId;  // Device/Mic: endpoint id, empty = Windows default (followed on change)
  DWORD pid = 0;          // Process*: root process id
  const char* label = "audio";
  // mic extras
  bool mono = false;                      // average L+R
  unsigned pttVk = 0;                     // push-to-talk: silent unless this key is held
  const std::atomic<bool>* muted = nullptr;  // mute toggle (recording only)
};

// WASAPI capture -> AAC (Windows built-in encoder).
//   Encode mode: this source is its own track in the clip.
//   Bus mode:    writes PCM into a MixBus, no track of its own.
// A track given buses to read mixes them in (100 ms behind real time so the
// other sources have always arrived) before encoding.
class AudioTrack {
 public:
  using PacketCb = std::function<void(PacketPtr)>;

  bool Init(const AudioSource& src, int stream, uint32_t kbps, float gain, PacketCb cb, MixBus* writeBus = nullptr,
            std::vector<MixBus*> readBuses = {});
  void Start();
  void Stop();
  com_ptr<IMFMediaType> OutputType();
  // loudness (RMS, 0..1) of each chunk as it arrives; set before Start (used for stream highlights)
  void SetLevelCb(std::function<void(int64_t qpc, float rms)> cb) { levelCb_ = std::move(cb); }

 private:
  bool OpenClient();  // (re)opens the WASAPI client for src_
  void Loop();
  void Feed(const BYTE* pcm, UINT32 frames);  // pcm null = silence
  void Flush(bool all);
  void Encode(const int16_t* pcm, UINT32 frames);
  void Pull();
  int64_t AbsPos(int64_t frameOffset) const;

  static constexpr UINT32 kRate = 48000;
  static constexpr UINT32 kBlock = 4;  // 16-bit stereo

  AudioSource src_;
  bool loopback_ = false;
  int stream_ = 1;
  float gain_ = 1.0f;
  PacketCb cb_;
  MixBus* writeBus_ = nullptr;
  std::vector<MixBus*> readBuses_;
  com_ptr<IAudioClient> client_;
  com_ptr<IAudioCaptureClient> capture_;
  HANDLE event_ = nullptr;  // used by process loopback
  uint32_t defaultGen_ = 0;
  com_ptr<IMFTransform> aac_;
  com_ptr<IMFSample> outSample_;  // reused by Pull()
  com_ptr<IMFMediaBuffer> outBuf_;
  DWORD outSize_ = 0;
  bool encodeErrLogged_ = false;
  std::thread th_;
  std::atomic<bool> running_{false};
  int64_t base_ = -1;             // QPC time of frame 0
  int64_t recv_ = 0;              // frames received (incl. filled silence)
  int64_t fed_ = 0;               // frames sent to the encoder / bus
  std::vector<int16_t> pending_;  // received but not yet mixed+encoded
  std::function<void(int64_t, float)> levelCb_;
};

// {"outputs":[{"id","name","default"}...],"inputs":[...]} for the settings UI
std::string ListAudioDevicesJson();

// Call once at startup: makes tracks on "Windows default" follow device switches
// (headset plugged in, default changed in Sound settings).
void StartAudioDeviceWatcher();
