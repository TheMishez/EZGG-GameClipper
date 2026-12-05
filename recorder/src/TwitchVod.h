#pragma once
#include "Common.h"

#include <condition_variable>

// Highlights from a Twitch VOD (the third stream-highlight option).
//
// Twitch has no official way to download VODs. This uses the same public web endpoints the
// Twitch website and tools like yt-dlp / TwitchDownloader use (gql.twitch.tv + usher.ttvnw.net),
// read-only and without logging in. If Twitch changes them, this stops working until updated.
//
// Steps: chat replay + the audio-only track are scored second by second, the best moments are
// picked, and only those few seconds of video are downloaded and turned into normal clips.

struct VodJobParams {
  std::string vodOrUrl;   // VOD id, a twitch.tv/videos/<id> link, or empty = the channel's latest past broadcast
  std::string channel;    // used when vodOrUrl is empty
  int count = 10;
  std::string quality = "source";  // source | 720p
  std::string command = "!CLIP";   // upper case
  std::vector<std::string> hypeWords;  // upper case
  std::wstring outDir;
  bool skipIfDone = false;  // auto runs: don't redo a VOD that already has highlights
};

class VodJob {
 public:
  std::string Start(const VodJobParams& p);  // JSON {"ok":..}
  std::string Status();
  void Cancel() { cancel_ = true; }
  void Join() { cancel_ = true; if (th_.joinable()) th_.join(); }
  bool Running() const { return running_; }

 private:
  void Run(VodJobParams p);
  void SetStage(const std::string& s, float prog);
  std::thread th_;
  std::atomic<bool> running_{false}, cancel_{false};
  std::atomic<float> progress_{0};
  std::atomic<int> made_{0};
  std::mutex m_;
  std::string stage_, error_, title_;
};

// Watches whether a channel is live; when a stream ends, calls onEnded a few minutes later
// (Twitch needs a moment to finish the VOD).
class LiveWatcher {
 public:
  ~LiveWatcher() { Stop(); }
  void Start(const std::string& channel, std::function<void()> onEnded);
  // returns right away: a check still waiting on Twitch finishes on its own and is then ignored
  void Stop();
  bool Live() const {
    std::lock_guard lk(stMtx_);
    return st_ && st_->live;
  }

 private:
  struct State {
    std::mutex m;
    std::condition_variable cv;
    bool running = true;
    std::atomic<bool> live{false};
  };
  std::shared_ptr<State> st_;
  mutable std::mutex stMtx_;
};
  std::mutex m_;
  std::condition_variable cv_;
};
