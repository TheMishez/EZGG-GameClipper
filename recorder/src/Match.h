#pragma once
#include "Common.h"
#include "Cs2Gsi.h"
#include "ReplayBuffer.h"

#include <condition_variable>

// Writes the live encoded packets straight to an MP4 on disk (no re-encode).
// Used for whole-match recordings. Disk I/O happens on its own low-priority thread.
class MatchWriter {
 public:
  // types[i] = media type for stream i (0 video, 1 game audio, 2 mic); null = skip
  bool Open(const std::wstring& path, const std::vector<com_ptr<IMFMediaType>>& types);
  void Push(const PacketPtr& p);  // starts at the next video keyframe
  // flush + finalize (blocks). true = a playable file. It may still be cut short: see CutShort().
  bool Close();
  bool Active() const { return active_; }
  // the writer stopped taking packets early (drive too slow / write error); the file ends there
  bool CutShort() const { return cutShort_; }
  int64_t Base() const { return base_; }  // QPC time of the first frame, -1 until it starts
  const std::wstring& Path() const { return path_; }

 private:
  void Loop();
  HRESULT WritePacket(const Packet& packet, std::vector<uint8_t>& scratch);
  com_ptr<IMFSinkWriter> w_;
  DWORD map_[kMaxStreams] = {MAXDWORD, MAXDWORD, MAXDWORD};
  std::atomic<bool> active_{false};
  std::atomic<int64_t> base_{-1};
  std::wstring path_;
  std::thread th_;
  std::mutex m_;
  std::condition_variable cv_;
  std::deque<PacketPtr> q_;
  bool stop_ = false;
  size_t queuedBytes_ = 0;
  HRESULT writeError_ = S_OK;
  std::atomic<bool> cutShort_{false};  // set with writeError_, readable without m_
};

// Follows CS2 game state: when a match starts/ends, rounds, and your stats.
struct RoundInfo {
  int n = 0;
  int64_t start = 0, end = 0;  // QPC
  std::wstring winner;         // CT | T
  int kills = 0, hs = 0, dmg = 0;
};

class MatchTracker {
 public:
  enum class Action { None, Begin, End };
  Action Update(const Cs2State& s, int64_t now, bool modeAllowed);
  bool EndDue(int64_t now) const { return active_ && endAt_ && now >= endAt_; }
  void Reset() { *this = MatchTracker(); }
  bool Active() const { return active_; }
  const std::wstring& Map() const { return map_; }
  // full match summary; times relative to `base` (QPC of the recording's first frame)
  std::string Json(int64_t base, int64_t end, const std::vector<std::pair<int64_t, std::string>>& events) const;

 private:
  bool active_ = false;
  int64_t endAt_ = 0;
  std::wstring map_, mode_, name_, team_, startSide_;
  int ct_ = 0, t_ = 0;
  int kills_ = 0, assists_ = 0, deaths_ = 0, mvps_ = 0, score_ = 0;
  bool inRound_ = false;
  RoundInfo cur_;
  std::vector<RoundInfo> rounds_;
};
