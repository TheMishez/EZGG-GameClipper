#pragma once
#include "Common.h"

// Counter-Strike 2 Game State Integration listener (official Valve feature,
// no memory reading, anti-cheat safe). CS2 POSTs JSON to 127.0.0.1:<port>.
class Cs2Gsi {
 public:
  // newKills: kills since last update, roundKills: total this round
  using KillCb = std::function<void(int newKills, int roundKills, const std::wstring& map)>;
  bool Start(uint16_t port, KillCb cb);
  void Stop();

 private:
  void Loop();
  void Handle(const std::string& body);
  KillCb cb_;
  uintptr_t sock_ = ~uintptr_t(0);
  std::thread th_;
  std::atomic<bool> running_{false};
  int lastRoundKills_ = 0;
};
