#pragma once
#include "Common.h"

// Counter-Strike 2 Game State Integration listener (official Valve feature,
// no memory reading, anti-cheat safe). CS2 POSTs JSON to 127.0.0.1:<port>.
// Snapshot of the match from each GSI update (for whole-match recordings + stats).
struct Cs2State {
  bool inMap = false;
  std::wstring map, mode, phase;   // phase: warmup | live | intermission | gameover
  int round = 0, ctScore = 0, tScore = 0;
  std::wstring roundPhase, winTeam; // roundPhase: freezetime | live | over
  bool me = false;                  // player block is you (not someone you spectate)
  std::wstring name, team;          // your name / CT | T
  int kills = 0, assists = 0, deaths = 0, mvps = 0, score = 0;
  int roundKills = 0, roundHs = 0, roundDmg = 0;
};

class Cs2Gsi {
 public:
  using StateCb = std::function<void(const Cs2State&)>;
  void SetStateCb(StateCb cb) { stateCb_ = std::move(cb); }
  // type: kill | death | mvp | plant | defuse | roundwin ; count: how many (kills)
  using EventCb = std::function<void(const std::string& type, int count, const std::wstring& map)>;
  bool Start(uint16_t port, EventCb cb);
  void Stop();
  // seconds since CS2 last sent us anything (-1 = never this session)
  double SecondsSinceMessage() const { const int64_t t = lastMsg_.load(); return t ? (QpcNow() - t) / 1e7 : -1; }

 private:
  void Loop();
  void Handle(const std::string& body);
  EventCb cb_;
  StateCb stateCb_;
  uintptr_t sock_ = ~uintptr_t(0);
  std::thread th_;
  std::atomic<bool> running_{false};
  std::atomic<int64_t> lastMsg_{0};
  int lastRoundKills_ = 0;
  int lastHealth_ = -1;
  int lastMvps_ = -1;
  std::wstring lastBomb_, lastWinTeam_, myTeam_;
};
