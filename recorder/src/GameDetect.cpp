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
    // chat / work apps (often frameless or full-screen) and game launchers
    L"claude.exe", L"chatgpt.exe", L"slack.exe", L"teams.exe", L"ms-teams.exe", L"zoom.exe", L"notion.exe",
    L"whatsapp.exe", L"telegram.exe", L"signal.exe", L"figma.exe", L"cursor.exe", L"winword.exe", L"excel.exe",
    L"outlook.exe", L"onenote.exe", L"acrord32.exe", L"acrobat.exe", L"photoshop.exe", L"premiere pro.exe",
    L"resolve.exe", L"vegas.exe", L"potplayermini64.exe", L"wmplayer.exe", L"microsoft.media.player.exe",
    L"epicgameslauncher.exe", L"battle.net.exe", L"riotclientux.exe", L"riotclientservices.exe", L"galaxyclient.exe",
    L"eadesktop.exe", L"ubisoftconnect.exe", L"upc.exe", L"xboxpcapp.exe", L"gamebar.exe", L"nvidia app.exe",
    L"nvidia share.exe", L"msiafterburner.exe", L"rtss.exe", L"mstsc.exe", L"vmware.exe", L"virtualboxvm.exe",
    L"goxlr app.exe", L"ezgg game clipper.exe", L"faceit.exe", L"leetify.exe", L"medal.exe", L"overwolf.exe",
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

// apps built on Chromium / Electron (Claude, Discord, Slack, ...) are never games: they ship these files
static bool IsChromiumApp(const std::wstring& path) {
  static std::map<std::wstring, bool> cache;
  auto it = cache.find(path);
  if (it != cache.end()) return it->second;
  const std::wstring dir = path.substr(0, path.find_last_of(L"\\/") + 1);
  bool web = false;
  for (const wchar_t* f : {L"resources\\app.asar", L"resources\\electron.asar", L"chrome_elf.dll", L"v8_context_snapshot.bin", L"icudtl.dat", L"libcef.dll"})
    if (GetFileAttributesW((dir + f).c_str()) != INVALID_FILE_ATTRIBUTES) { web = true; break; }
  // Windows' own programs aren't games either
  wchar_t win[MAX_PATH]{};
  if (GetWindowsDirectoryW(win, MAX_PATH) && Lower(path).rfind(Lower(std::wstring(win) + L"\\"), 0) == 0) web = true;
  cache[path] = web;
  return web;
}

bool IsUserNotGame(const std::wstring& notGames, const std::wstring& exe) { return ParseList(notGames).count(Lower(exe)) > 0; }

static bool IsFullscreen(HWND hwnd) {
  RECT wr{};
  if (!GetWindowRect(hwnd, &wr)) return false;
  MONITORINFO mi{sizeof(mi)};
  if (!GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), &mi)) return false;
  return wr.left <= mi.rcMonitor.left && wr.top <= mi.rcMonitor.top && wr.right >= mi.rcMonitor.right &&
         wr.bottom >= mi.rcMonitor.bottom;
}

bool DetectGame(const std::wstring& extraGames, const std::wstring& notGames, bool detectFullscreen, GameInfo& out) {
  static std::wstring pendingExe;  // a full-screen app has to stay that way for a few seconds first
  static int pendingCount = 0;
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

  const bool listed = ParseList(extraGames).count(exe) > 0;
  if (!listed && ParseList(notGames).count(exe)) return false;  // the user said "never a game"
  bool isGame = listed || kKnownGames.count(exe);
  if (!isGame && detectFullscreen && !kNotGames.count(exe)) {
    const LONG style = GetWindowLongW(hwnd, GWL_STYLE);
    // games run full screen with no title bar; normal apps that are just maximized have one
    const bool full = IsFullscreen(hwnd) && !(style & WS_CAPTION) && !IsChromiumApp(path);
    if (full) {
      if (exe == pendingExe) ++pendingCount;
      else { pendingExe = exe; pendingCount = 1; }
      isGame = pendingCount >= 3;
    } else if (exe == pendingExe) pendingCount = 0;
  }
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
