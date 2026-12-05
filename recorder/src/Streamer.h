#pragma once
#include "Common.h"

#include <map>

// ---------------------------------------------------------------------------
// Twitch chat, read-only. Uses Twitch's anonymous chat login (justinfan), so no
// password, token or account link is needed: it just reads the public chat.
// ---------------------------------------------------------------------------
struct ChatMsg {
  std::string user, text;
  bool broadcaster = false, mod = false, vip = false, sub = false;
  bool reward = false;  // a channel point redemption that asked for text
};

class TwitchChat {
 public:
  using MsgCb = std::function<void(const ChatMsg&)>;
  ~TwitchChat() { Stop(); }
  void Start(const std::string& channel, MsgCb cb);
  void Stop();
  bool Connected() const { return connected_; }
  int MessagesLastMinute();
  std::string Channel() const { std::lock_guard lk(chMtx_); return channel_; }

 private:
  void Loop();
  void Handle(const std::string& line);
  bool SendRaw(const std::string& s);
  std::string channel_;
  mutable std::mutex chMtx_;  // channel_ is read by status requests on other threads
  MsgCb cb_;
  std::thread th_;
  std::atomic<bool> running_{false}, connected_{false};
  std::atomic<uintptr_t> sock_{~uintptr_t(0)};
  std::mutex rateMtx_;
  std::deque<int64_t> recent_;
};

// ---------------------------------------------------------------------------
// Per-second signals for a stream session: chat activity, hype words, mic
// loudness and game events. Drives live clip triggers and, after the stream,
// picks the best moments of the whole session.
// ---------------------------------------------------------------------------
struct StreamTuning {
  int chatSens = 2;  // 1 low .. 3 high
  int micSens = 2;
  std::vector<std::string> hypeWords;
};

class StreamSignals {
 public:
  void Reset(int64_t base);
  void Chat(int64_t t, bool hype, bool cmd);
  void Level(int64_t t, float rms);  // mic loudness, 0..1
  void Event(int64_t t, const std::string& type);
  // live checks, call about once a second; returns "chat" / "hype" / "loud" or ""
  std::string LiveTrigger(int64_t now, const StreamTuning& tu, bool useChat, bool useHype, bool useMic);
  // a moment worth keeping as a highlight candidate just happened (call once a second, after LiveTrigger)
  bool Candidate(int64_t now);
  // how good each second of the session was (whole-session averages), smoothed like the highlight picker
  std::vector<double> SmoothedScores() const;
  int SecondOf(int64_t t) const { return int((t - base_) / 10'000'000); }
  // best moments, seconds from base: {peak second, score}, strongest first
  std::vector<std::pair<int, double>> Highlights(int count, int minGapSec) const;
  int64_t Base() const { return base_; }

 private:
  struct Sec { float chat = 0, hype = 0, mic = 0, kills = 0, other = 0, cmd = 0; };
  Sec& At(int64_t t);
  mutable std::mutex m_;
  int64_t base_ = 0;
  std::vector<Sec> s_;
  float micAvg_ = 0.02f;   // long-term mic loudness
  float chatAvg_ = 0.2f;   // long-term chat messages per second
  int64_t lastCur_ = -1, lastCand_ = -1;
  std::vector<double> RawScores() const;  // needs m_ held
};

// Score moments of any video file by its sound (for "Scan a video"): loud, sudden
// moments stand out. Fills one value per second, 0 = quiet.
bool AudioLoudnessPerSecond(const std::wstring& path, std::vector<float>& out, std::atomic<float>* progress,
                            const std::atomic<bool>* cancel);

// Peaks from a per-second score (smoothed), strongest first, at least minGap apart.
std::vector<std::pair<int, double>> PickPeaks(const std::vector<double>& score, int count, int minGapSec, double minScore);
