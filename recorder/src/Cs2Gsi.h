#pragma once
#include "Common.h"

// Counter-Strike 2 Game State Integration listener (official Valve feature,
// no memory reading, anti-cheat safe). CS2 POSTs JSON to 127.0.0.1:<port>.
class Cs2Gsi {
 public:
  // type: kill | death | mvp | plant | defuse | roundwin ; count: how many (kills)
  using EventCb = std::function<void(const std::string& type, int count, const std::wstring& map)>;
  bool Start(uint16_t port, EventCb cb);
  void Stop();

 private:
  void Loop();
  void Handle(const std::string& body);
  EventCb cb_;
  uintptr_t sock_ = ~uintptr_t(0);
  std::thread th_;
  std::atomic<bool> running_{false};
  int lastRoundKills_ = 0;
  int lastHealth_ = -1;
  int lastMvps_ = -1;
  std::wstring lastBomb_, lastWinTeam_, myTeam_;
};
