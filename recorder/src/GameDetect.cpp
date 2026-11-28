#include "GameDetect.h"

#include <tlhelp32.h>
#include <algorithm>
#include <map>
#include <cwctype>
#include <set>
#include <sstream>

static const std::set<std::wstring> kKnownGames = {
    L"cs2.exe", L"csgo.exe", L"valorant-win64-shipping.exe", L"league of legends.exe", L"dota2.exe",
    L"project8.exe" /* deadlock */, L"deadlock.exe", L"fortniteclient-win64-shipping.exe", L"rainbowsix.exe",
    L"rainbowsix_vulkan.exe", L"r5apex.exe", L"r5apex_dx12.exe", L"overwatch.exe", L"rocketleague.exe",
    L"cod.exe", L"cod24-cod.exe", L"modernwarfare.exe", L"tslgame.exe" /* pubg */, L"marvel-win64-shipping.exe",
    L"thefinals.exe", L"escapefromtarkov.exe", L"rust.exe", L"minecraft.exe",
    L"gta5.exe", L"gta5_enhanced.exe", L"eldenring.exe", L"helldivers2.exe", L"destiny2.exe",
    L"deadbydaylight-win64-shipping.exe", L"propnight.exe", L"contentwarning.exe", L"lethal company.exe",
    L"halflife2.exe", L"hl2.exe", L"tf_win64.exe", L"left4dead2.exe", L"splitgate.exe",
    L"bf2042.exe", L"bf6.exe", L"arc raiders.exe", L"pioneergame.exe" /* arc raiders */,
};

// fullscreen apps that are NOT games
static const std::set<std::wstring> kNotGames = {
    L"explorer.exe", L"chrome.exe", L"msedge.exe", L"firefox.exe", L"opera.exe", L"brave.exe", L"vlc.exe",
    L"mpc-hc64.exe", L"mpv.exe", L"obs64.exe", L"discord.exe", L"spotify.exe", L"applicationframehost.exe",
    L"textinputhost.exe", L"searchhost.exe", L"shellexperiencehost.exe", L"startmenuexperiencehost.exe",
    L"lockapp.exe", L"steamwebhelper.exe", L"steam.exe", L"ezgg-clipper.exe", L"ezgg-recorder.exe",
    L"powerpnt.exe", L"msedgewebview2.exe", L"code.exe", L"devenv.exe",
};

static std::wstring Lower(std::wstring s) {
  std::transform(s.begin(), s.end(), s.begin(), ::towlower);
  return s;
}

static std::set<std::wstring> ParseList(const std::wstring& csv) {
  std::set<std::wstring> out;
  std::wstringstream ss(csv);
  std::wstring item;
  while (std::getline(ss, item, L',')) {
    item.erase(0, item.find_first_not_of(L" \t\""));
    item.erase(item.find_last_not_of(L" \t\"") + 1);
    if (item.empty()) continue;
    item = Lower(item);
    if (item.size() < 4 || item.substr(item.size() - 4) != L".exe") item += L".exe";
    out.insert(item);
  }
  return out;
}

static bool IsFullscreen(HWND hwnd) {
  RECT wr{};
  if (!GetWindowRect(hwnd, &wr)) return false;
  MONITORINFO mi{sizeof(mi)};
  if (!GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), &mi)) return false;
  return wr.left <= mi.rcMonitor.left && wr.top <= mi.rcMonitor.top && wr.right >= mi.rcMonitor.right &&
         wr.bottom >= mi.rcMonitor.bottom;
}

bool DetectGame(const std::wstring& extraGames, bool detectFullscreen, GameInfo& out) {
  HWND hwnd = GetForegroundWindow();
  if (!hwnd || !IsWindowVisible(hwnd)) return false;
  // the root owner is the real game window (not a popup/tooltip)
  if (HWND root = GetAncestor(hwnd, GA_ROOTOWNER)) hwnd = root;

  wchar_t cls[64]{};
  GetClassNameW(hwnd, cls, 64);
  if (!wcscmp(cls, L"Progman") || !wcscmp(cls, L"WorkerW") || !wcscmp(cls, L"Shell_TrayWnd")) return false;

  DWORD pid = 0;
  GetWindowThreadProcessId(hwnd, &pid);
  if (!pid || pid == GetCurrentProcessId()) return false;
  HANDLE p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!p) return false;
  wchar_t path[MAX_PATH]{};
  DWORD len = MAX_PATH;
  BOOL ok = QueryFullProcessImageNameW(p, 0, path, &len);
  CloseHandle(p);
  if (!ok) return false;

  std::wstring exe = path;
  exe = Lower(exe.substr(exe.find_last_of(L"\\/") + 1));

  bool isGame = kKnownGames.count(exe) || ParseList(extraGames).count(exe);
  if (!isGame && detectFullscreen && !kNotGames.count(exe)) isGame = IsFullscreen(hwnd);
  if (!isGame) return false;

  out.pid = pid;
  out.hwnd = hwnd;
  out.exe = exe;
  return true;
}

DWORD FindAppRoot(const std::wstring& exeIn) {
  std::wstring exe = Lower(exeIn);
  if (exe.size() < 4 || exe.substr(exe.size() - 4) != L".exe") exe += L".exe";
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE) return 0;
  std::map<DWORD, std::pair<std::wstring, DWORD>> procs;  // pid -> (name, parent)
  PROCESSENTRY32W pe{sizeof(pe)};
  for (BOOL ok = Process32FirstW(snap, &pe); ok; ok = Process32NextW(snap, &pe))
    procs[pe.th32ProcessID] = {Lower(pe.szExeFile), pe.th32ParentProcessID};
  CloseHandle(snap);
  for (auto& [pid, info] : procs) {
    if (info.first != exe) continue;
    auto parent = procs.find(info.second);
    if (parent == procs.end() || parent->second.first != exe) return pid;  // top of the tree
  }
  return 0;
}
