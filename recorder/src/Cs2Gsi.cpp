#include <winsock2.h>
#include <ws2tcpip.h>

#include "Cs2Gsi.h"

#include <winrt/Windows.Data.Json.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Collections.h>

using namespace winrt::Windows::Data::Json;

bool Cs2Gsi::Start(uint16_t port, EventCb cb) {
  cb_ = std::move(cb);
  WSADATA wsa;
  if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) return false;
  SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (s == INVALID_SOCKET) { WSACleanup(); return false; }
  sockaddr_in addr{};
  addr.sin_family = AF_INET;
  addr.sin_port = htons(port);
  inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);  // localhost only
  if (bind(s, (sockaddr*)&addr, sizeof(addr)) != 0 || listen(s, 8) != 0) {
    Log("CS2 GSI: can't listen on port %u", port);
    closesocket(s);
    WSACleanup();  // Start can be retried (settings change), keep the WSAStartup count balanced
    return false;
  }
  sock_ = s;
  running_ = true;
  th_ = std::thread([this] { Loop(); });
  Log("CS2 GSI listening on 127.0.0.1:%u", port);
  return true;
}

void Cs2Gsi::Loop() {
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  SOCKET ls = (SOCKET)sock_;
  while (running_) {
    fd_set fds;
    FD_ZERO(&fds);
    FD_SET(ls, &fds);
    timeval tv{0, 300000};
    if (select(0, &fds, nullptr, nullptr, &tv) <= 0) continue;
    SOCKET c = accept(ls, nullptr, nullptr);
    if (c == INVALID_SOCKET) continue;
    DWORD to = 1000;
    setsockopt(c, SOL_SOCKET, SO_RCVTIMEO, (const char*)&to, sizeof(to));

    std::string req;
    char buf[8192];
    size_t headerEnd = std::string::npos, need = 0;
    while (true) {
      int n = recv(c, buf, sizeof(buf), 0);
      if (n <= 0) break;
      req.append(buf, n);
      if (headerEnd == std::string::npos) {
        headerEnd = req.find("\r\n\r\n");
        if (headerEnd != std::string::npos) {
          std::string head = req.substr(0, headerEnd);
          for (auto& ch : head) ch = (char)tolower((unsigned char)ch);
          auto p = head.find("content-length:");
          need = p == std::string::npos ? 0 : strtoul(head.c_str() + p + 15, nullptr, 10);
        }
      }
      if (headerEnd != std::string::npos && req.size() >= headerEnd + 4 + need) break;
      if (req.size() > 1 << 20) break;
    }
    static const char ok[] = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    send(c, ok, sizeof(ok) - 1, 0);
    closesocket(c);
    if (headerEnd != std::string::npos) Handle(req.substr(headerEnd + 4));
  }
  CoUninitialize();
}

void Cs2Gsi::Handle(const std::string& body) {
  JsonObject root{nullptr};
  if (!JsonObject::TryParse(winrt::to_hstring(body), root)) return;
  lastMsg_ = QpcNow();
  auto getObj = [](JsonObject const& o, const wchar_t* k) -> JsonObject {
    if (o && o.HasKey(k) && o.GetNamedValue(k).ValueType() == JsonValueType::Object) return o.GetNamedObject(k);
    return nullptr;
  };
  auto getStr = [](JsonObject const& o, const wchar_t* k) -> std::wstring {
    if (o && o.HasKey(k) && o.GetNamedValue(k).ValueType() == JsonValueType::String)
      return std::wstring(o.GetNamedString(k));
    return {};
  };
  auto getNum = [](JsonObject const& o, const wchar_t* k, int d) -> int {
    if (o && o.HasKey(k) && o.GetNamedValue(k).ValueType() == JsonValueType::Number) return (int)o.GetNamedNumber(k);
    return d;
  };
  auto provider = getObj(root, L"provider");
  auto player = getObj(root, L"player");
  auto round = getObj(root, L"round");
  const std::wstring map = getStr(getObj(root, L"map"), L"name");
  auto fire = [&](const char* type, int n) {
    if (cb_) cb_(type, n, map);
  };

  // only YOU count (not the player you spectate after dying)
  const bool me = provider && player && getStr(provider, L"steamid") == getStr(player, L"steamid");
  if (stateCb_) {
    Cs2State st;
    auto mapO = getObj(root, L"map");
    st.inMap = (bool)mapO;
    st.map = map;
    st.mode = getStr(mapO, L"mode");
    st.phase = getStr(mapO, L"phase");
    st.round = getNum(mapO, L"round", 0);
    st.ctScore = getNum(getObj(mapO, L"team_ct"), L"score", 0);
    st.tScore = getNum(getObj(mapO, L"team_t"), L"score", 0);
    st.roundPhase = getStr(round, L"phase");
    st.winTeam = getStr(round, L"win_team");
    st.me = me;
    if (me) {
      st.name = getStr(player, L"name");
      st.team = getStr(player, L"team");
      auto ms = getObj(player, L"match_stats");
      st.kills = getNum(ms, L"kills", 0);
      st.assists = getNum(ms, L"assists", 0);
      st.deaths = getNum(ms, L"deaths", 0);
      st.mvps = getNum(ms, L"mvps", 0);
      st.score = getNum(ms, L"score", 0);
      auto ps = getObj(player, L"state");
      st.roundKills = getNum(ps, L"round_kills", 0);
      st.roundHs = getNum(ps, L"round_killhs", 0);
      st.roundDmg = getNum(ps, L"round_totaldmg", 0);
    }
    stateCb_(st);
  }
  if (me) {
    if (auto t = getStr(player, L"team"); !t.empty()) myTeam_ = t;
    if (auto state = getObj(player, L"state")) {
      int rk = getNum(state, L"round_kills", 0);
      if (rk > lastRoundKills_) fire("kill", rk - lastRoundKills_);
      lastRoundKills_ = rk;
      int hp = getNum(state, L"health", -1);
      if (lastHealth_ > 0 && hp == 0) fire("death", 1);
      lastHealth_ = hp;
    }
    if (auto ms = getObj(player, L"match_stats")) {
      int mvps = getNum(ms, L"mvps", -1);
      if (lastMvps_ >= 0 && mvps > lastMvps_) fire("mvp", 1);
      lastMvps_ = mvps;
    }
  }
  if (round) {
    std::wstring bomb = getStr(round, L"bomb");
    if (bomb != lastBomb_) {
      if (bomb == L"planted") fire("plant", 1);
      if (bomb == L"defused") fire("defuse", 1);
      lastBomb_ = bomb;
    }
    std::wstring win = getStr(round, L"win_team");
    if (win != lastWinTeam_) {
      if (!win.empty() && win == myTeam_) fire("roundwin", 1);
      lastWinTeam_ = win;
    }
  }
}

void Cs2Gsi::Stop() {
  if (!running_) return;
  running_ = false;
  if (th_.joinable()) th_.join();
  closesocket((SOCKET)sock_);
  sock_ = ~uintptr_t(0);
  WSACleanup();
}
