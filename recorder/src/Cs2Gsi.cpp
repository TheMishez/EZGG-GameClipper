#include <winsock2.h>
#include <ws2tcpip.h>

#include "Cs2Gsi.h"

#include <winrt/Windows.Data.Json.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Collections.h>

using namespace winrt::Windows::Data::Json;

bool Cs2Gsi::Start(uint16_t port, KillCb cb) {
  cb_ = std::move(cb);
  WSADATA wsa;
  if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) return false;
  SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (s == INVALID_SOCKET) return false;
  sockaddr_in addr{};
  addr.sin_family = AF_INET;
  addr.sin_port = htons(port);
  inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);  // localhost only
  if (bind(s, (sockaddr*)&addr, sizeof(addr)) != 0 || listen(s, 8) != 0) {
    Log("CS2 GSI: can't listen on port %u", port);
    closesocket(s);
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
  auto getObj = [](JsonObject const& o, const wchar_t* k) -> JsonObject {
    if (o && o.HasKey(k) && o.GetNamedValue(k).ValueType() == JsonValueType::Object) return o.GetNamedObject(k);
    return nullptr;
  };
  auto getStr = [](JsonObject const& o, const wchar_t* k) -> std::wstring {
    if (o && o.HasKey(k) && o.GetNamedValue(k).ValueType() == JsonValueType::String)
      return std::wstring(o.GetNamedString(k));
    return {};
  };
  auto provider = getObj(root, L"provider");
  auto player = getObj(root, L"player");
  auto state = getObj(player, L"state");
  if (!provider || !player || !state) return;
  // only count kills for YOU (not the player you're spectating after death)
  if (getStr(provider, L"steamid") != getStr(player, L"steamid")) return;
  if (!state.HasKey(L"round_kills")) return;
  int rk = (int)state.GetNamedNumber(L"round_kills");
  if (rk > lastRoundKills_) {
    std::wstring map = getStr(getObj(root, L"map"), L"name");
    if (cb_) cb_(rk - lastRoundKills_, rk, map);
  }
  lastRoundKills_ = rk;
}

void Cs2Gsi::Stop() {
  if (!running_) return;
  running_ = false;
  if (th_.joinable()) th_.join();
  closesocket((SOCKET)sock_);
  sock_ = ~uintptr_t(0);
  WSACleanup();
}
