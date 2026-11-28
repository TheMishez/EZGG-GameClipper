// EZGG Game Clipper - background recorder
// Tray-less, window-less process. Captures the screen + audio into a RAM
// replay buffer of compressed packets and writes an MP4 on demand.

#include "Common.h"

#include <algorithm>
#include <shellapi.h>
#include <sstream>
#include <winrt/Windows.Foundation.h>

#include "AudioTrack.h"
#include "ClipWriter.h"
#include "Cs2Gsi.h"
#include "GameDetect.h"
#include "PipeServer.h"
#include "ReplayBuffer.h"
#include "Settings.h"
#include "VideoCapture.h"
#include "VideoEncoder.h"

constexpr UINT WM_APP_RELOAD = WM_APP + 1;
constexpr UINT WM_APP_SAVE = WM_APP + 2;
constexpr int kHotkeyId = 1;

class Recorder {
 public:
  bool Start();
  void Stop();
  void SaveClip(int seconds, const std::wstring& tag);
  void OnKill(int newKills, const std::wstring& map);
  void Tick();
  std::string Status();
  std::string Trim(const std::string& args);
  int ClipSeconds() const { return (int)s_.clipSeconds; }

 private:
  bool StartPipeline(HWND window);
  void StopPipeline();
  void WatchGame();

  Settings s_;
  std::wstring outDir_;
  ReplayBuffer buf_;
  VideoCapture cap_;
  VideoEncoder enc_;
  AudioTrack desk_, mic_;
  bool deskOn_ = false, micOn_ = false, micMixed_ = false, discordOn_ = false;
  MixBus bus_, discordBus_;
  AudioTrack discord_;
  Cs2Gsi gsi_;
  bool running_ = false;
  bool hotkeyOn_ = false;
  std::string error_;

  std::mutex clipMtx_;
  std::wstring lastClip_;
  std::atomic<int> saved_{0};
  std::atomic<int> saving_{0};

  // CS2 auto-clip state
  std::mutex killMtx_;
  bool pending_ = false;
  int64_t firstKill_ = 0, saveAt_ = 0;
  int kills_ = 0;
  std::wstring map_;

  // game detection
  GameInfo game_;
  HANDLE gameProc_ = nullptr;
  int64_t nextDetect_ = 0;
};

bool Recorder::Start() {
  error_.clear();
  s_ = LoadSettings();
  outDir_ = ResolveOutputDir(s_);
  nextDetect_ = 0;
  if (s_.recordMode == L"always") {
    if (StartPipeline(nullptr)) return true;
    StopPipeline();  // clean up a half-started pipeline
    return false;
  }
  Log("Waiting for a game (record mode: games)");
  return true;  // WatchGame() starts the pipeline when a game shows up
}

void Recorder::Stop() {
  StopPipeline();
  if (gameProc_) CloseHandle(gameProc_);
  gameProc_ = nullptr;
  game_ = {};
}

// Runs once a second from Tick() in "games" mode.
void Recorder::WatchGame() {
  if (s_.recordMode == L"always") return;
  const int64_t now = QpcNow();
  if (now < nextDetect_) return;
  nextDetect_ = now + 10'000'000;

  if (running_) {
    // keep recording through alt-tabs; stop only when the game process exits
    if (gameProc_ && WaitForSingleObject(gameProc_, 0) == WAIT_OBJECT_0) {
      Log("%s closed, stopping capture", Utf8(game_.exe).c_str());
      Stop();
    }
    return;
  }
  GameInfo g;
  if (!DetectGame(s_.extraGames, s_.detectFullscreen, g)) return;
  Log("Game detected: %s", Utf8(g.exe).c_str());
  game_ = g;
  gameProc_ = OpenProcess(SYNCHRONIZE, FALSE, g.pid);
  if (!StartPipeline(s_.captureTarget == L"game" ? g.hwnd : nullptr)) {
    nextDetect_ = now + 100'000'000;  // back off 10 s before retrying
    Stop();
  }
}

bool Recorder::StartPipeline(HWND window) {
  error_.clear();
  buf_.Clear();
  buf_.Configure(s_.bufferSeconds, size_t(s_.maxBufferMB) << 20);

  auto push = [this](PacketPtr p) { buf_.Push(std::move(p)); };

  if (!cap_.Init(s_.video, window)) {
    error_ = "Screen capture failed to start (needs Windows 10 2004+ / Windows 11)";
    return false;
  }
  if (!enc_.Init(cap_.Device(), cap_.Manager(), cap_.AdapterVendor(), s_.video, cap_.OutWidth(), cap_.OutHeight(),
                 push)) {
    // HEVC not available on this GPU? fall back to H.264 once
    if (s_.video.codec != L"h264") {
      Log("Falling back to H.264");
      s_.video.codec = L"h264";
      if (!enc_.Init(cap_.Device(), cap_.Manager(), cap_.AdapterVendor(), s_.video, cap_.OutWidth(),
                     cap_.OutHeight(), push)) {
        error_ = "No hardware video encoder found";
        return false;
      }
    } else {
      error_ = "No hardware video encoder found";
      return false;
    }
  }
  if (!cap_.Start([this](ID3D11Texture2D* t, int64_t pts) { enc_.Submit(t, pts); })) {
    error_ = "Capture pipeline failed";
    return false;
  }

  const auto& a = s_.audio;
  const float deskGain = a.desktopVolume / 100.f, micGain = a.micVolume / 100.f;
  // "mix" puts your mic inside the game-audio track so every player (and Discord) plays it.
  // It needs the desktop track to mix into; otherwise the mic gets its own track.
  micMixed_ = a.mic && a.desktop && a.micMode != L"separate";
  bus_.Reset();
  discordBus_.Reset();
  std::vector<MixBus*> mixIns;

  // what the game-audio track listens to
  AudioSource gameSrc;
  gameSrc.kind = AudioSource::Device;
  gameSrc.deviceId = a.outputDevice;
  gameSrc.label = "game audio";
  if (a.gameAudioSource == L"game" && game_.pid) {
    gameSrc.kind = AudioSource::ProcessInclude;  // only the game: no music, no browser, no notifications
    gameSrc.pid = game_.pid;
  } else if (a.gameAudioSource == L"exclude") {
    if (DWORD pid = FindAppRoot(a.excludeApp)) {
      gameSrc.kind = AudioSource::ProcessExclude;  // everything except e.g. Spotify
      gameSrc.pid = pid;
    } else {
      Log("%s isn't running, recording all audio", Utf8(a.excludeApp).c_str());
    }
  }

  if (a.mic) {
    AudioSource micSrc;
    micSrc.kind = AudioSource::Mic;
    micSrc.deviceId = a.inputDevice;
    micSrc.label = "microphone";
    micOn_ = micMixed_ ? mic_.Init(micSrc, 2, a.bitrateKbps, micGain, nullptr, &bus_)
                       : mic_.Init(micSrc, 2, a.bitrateKbps, micGain, push);
    if (!micOn_) micMixed_ = false;
    if (micMixed_) mixIns.push_back(&bus_);
  }
  // game-only audio drops Discord, so add your friends' voices back in
  if (a.desktop && a.discord && gameSrc.kind == AudioSource::ProcessInclude) {
    if (DWORD pid = FindAppRoot(L"discord.exe")) {
      AudioSource dsrc;
      dsrc.kind = AudioSource::ProcessInclude;
      dsrc.pid = pid;
      dsrc.label = "Discord";
      discordOn_ = discord_.Init(dsrc, 3, a.bitrateKbps, a.discordVolume / 100.f, nullptr, &discordBus_);
      if (discordOn_) mixIns.push_back(&discordBus_);
    }
  }
  if (a.desktop) {
    deskOn_ = desk_.Init(gameSrc, 1, a.bitrateKbps, deskGain, push, nullptr, mixIns);
    if (!deskOn_ && gameSrc.kind != AudioSource::Device) {
      Log("Per-app audio unavailable, falling back to the whole output device");
      gameSrc.kind = AudioSource::Device;
      deskOn_ = desk_.Init(gameSrc, 1, a.bitrateKbps, deskGain, push, nullptr, mixIns);
    }
  }
  if (micOn_) mic_.Start();
  if (discordOn_) discord_.Start();
  if (deskOn_) desk_.Start();

  unsigned mods = 0, vk = 0;
  if (ParseHotkey(s_.hotkey, mods, vk)) {
    hotkeyOn_ = RegisterHotKey(nullptr, kHotkeyId, mods, vk) != FALSE;
    if (!hotkeyOn_) error_ = "Hotkey " + Utf8(s_.hotkey) + " is taken by another app";
  }
  if (s_.cs2.autoClipKills)
    gsi_.Start((uint16_t)s_.cs2.port, [this](int n, int, const std::wstring& map) { OnKill(n, map); });

  running_ = true;
  Log("Recording. Buffer %us, clip %us, hotkey %s", s_.bufferSeconds, s_.clipSeconds, Utf8(s_.hotkey).c_str());
  return true;
}

void Recorder::StopPipeline() {
  gsi_.Stop();
  if (hotkeyOn_) UnregisterHotKey(nullptr, kHotkeyId);
  hotkeyOn_ = false;
  cap_.Stop();
  enc_.Stop();
  if (deskOn_) desk_.Stop();
  if (micOn_) mic_.Stop();
  if (discordOn_) discord_.Stop();
  deskOn_ = micOn_ = micMixed_ = discordOn_ = false;
  running_ = false;
  // let in-flight saves finish (they hold their own packet refs)
  for (int i = 0; i < 100 && saving_ > 0; ++i) Sleep(50);
}

static std::wstring SafeName(std::wstring s) {
  for (auto& c : s)
    if (!iswalnum(c) && c != L'-' && c != L'_') c = L'_';
  return s;
}

void Recorder::SaveClip(int seconds, const std::wstring& tag) {
  if (!running_) return;
  ClipSnapshot snap;
  if (!buf_.Snapshot(seconds, snap)) {
    Log("Save requested but buffer is empty");
    return;
  }
  std::vector<ClipWriter::Track> tracks(3);
  tracks[0].type = enc_.OutputType();
  tracks[0].packets = std::move(snap.streams[0]);
  if (deskOn_) { tracks[1].type = desk_.OutputType(); tracks[1].packets = std::move(snap.streams[1]); }
  if (micOn_ && !micMixed_) { tracks[2].type = mic_.OutputType(); tracks[2].packets = std::move(snap.streams[2]); }

  SYSTEMTIME t;
  GetLocalTime(&t);
  wchar_t name[128];
  swprintf_s(name, L"EZClip_%04d-%02d-%02d_%02d-%02d-%02d", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond);
  std::wstring path = outDir_ + L"\\" + name + (tag.empty() ? L"" : L"_" + SafeName(tag)) + L".mp4";
  const int64_t start = snap.start;
  const bool beep = s_.saveSound;

  saving_++;
  std::thread([this, path, start, beep, tracks = std::move(tracks)]() mutable {
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    // low priority: muxing must never steal frames from the game
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
    bool ok = ClipWriter::Write(path, tracks, start);
    Log("%s %s", ok ? "Saved" : "FAILED to save", Utf8(path).c_str());
    if (ok) {
      std::lock_guard lk(clipMtx_);
      lastClip_ = path;
      saved_++;
    }
    if (beep) MessageBeep(ok ? MB_OK : MB_ICONHAND);
    saving_--;
    CoUninitialize();
  }).detach();
}

void Recorder::OnKill(int newKills, const std::wstring& map) {
  std::lock_guard lk(killMtx_);
  const int64_t now = QpcNow();
  if (!pending_) {
    pending_ = true;
    firstKill_ = now;
    kills_ = 0;
  }
  kills_ += newKills;
  map_ = map;
  saveAt_ = now + int64_t(s_.cs2.secondsAfterKill) * 10'000'000;  // extends on multi-kills
}

void Recorder::Tick() {
  WatchGame();
  int seconds = 0;
  std::wstring tag;
  {
    std::lock_guard lk(killMtx_);
    if (!pending_ || QpcNow() < saveAt_) return;
    pending_ = false;
    seconds = int((saveAt_ - firstKill_) / 10'000'000) + (int)s_.cs2.preRollSec;
    seconds = std::min<int>({seconds, (int)s_.cs2.maxClipSec, (int)s_.bufferSeconds});
    std::wstring m = map_;
    if (m.rfind(L"de_", 0) == 0) m = m.substr(3);
    tag = L"CS2_" + (m.empty() ? L"" : m + L"_") + std::to_wstring(kills_) + L"K";
  }
  SaveClip(seconds, tag);
}

std::string Recorder::Status() {
  std::wstring last;
  {
    std::lock_guard lk(clipMtx_);
    last = lastClip_;
  }
  std::ostringstream o;
  o << "{\"running\":" << (running_ ? "true" : "false") << ",\"mode\":\"" << JsonEscape(s_.recordMode)
    << "\",\"game\":\"" << JsonEscape(game_.exe) << "\",\"error\":\"" << JsonEscape(Wide(error_))
    << "\",\"encoder\":\"" << JsonEscape(Wide(enc_.Name())) << "\",\"width\":" << cap_.OutWidth()
    << ",\"height\":" << cap_.OutHeight() << ",\"fps\":" << s_.video.fps
    << ",\"bufferMB\":" << (buf_.Bytes() >> 20) << ",\"bufferSec\":" << int(buf_.Seconds())
    << ",\"dropped\":" << enc_.Dropped() << ",\"clipsSaved\":" << saved_.load() << ",\"outputDir\":\""
    << JsonEscape(outDir_) << "\",\"lastClip\":\"" << JsonEscape(last) << "\",\"hotkey\":\""
    << JsonEscape(s_.hotkey) << "\"}";
  return o.str();
}

// trim\t<in>\t<out>\t<startSec>\t<endSec>
std::string Recorder::Trim(const std::string& args) {
  std::vector<std::string> p;
  std::stringstream ss(args);
  std::string x;
  while (std::getline(ss, x, '\t')) p.push_back(x);
  if (p.size() != 5) return "{\"ok\":false,\"error\":\"bad args\"}";
  bool ok = ClipWriter::Trim(Wide(p[1]), Wide(p[2]), atof(p[3].c_str()), atof(p[4].c_str()));
  return ok ? "{\"ok\":true}" : "{\"ok\":false,\"error\":\"trim failed\"}";
}

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
  HANDLE single = CreateMutexW(nullptr, TRUE, L"Local\\EZGGGameClipperRecorder");
  if (GetLastError() == ERROR_ALREADY_EXISTS) return 0;

  winrt::init_apartment(winrt::apartment_type::multi_threaded);
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  MFStartup(MF_VERSION);
  LogInit(AppDataDir() + L"\\recorder.log");
  StartAudioDeviceWatcher();
  Log("EZGG Game Clipper recorder starting");

  const DWORD mainThread = GetCurrentThreadId();
  Recorder rec;
  rec.Start();

  PipeServer pipe;
  pipe.Start([&](const std::string& cmd) -> std::string {
    if (cmd == "status") return rec.Status();
    if (cmd == "devices") return ListAudioDevicesJson();
    if (cmd == "save") { PostThreadMessageW(mainThread, WM_APP_SAVE, 0, 0); return "{\"ok\":true}"; }
    if (cmd == "reload") { PostThreadMessageW(mainThread, WM_APP_RELOAD, 0, 0); return "{\"ok\":true}"; }
    if (cmd == "quit") { PostThreadMessageW(mainThread, WM_QUIT, 0, 0); return "{\"ok\":true}"; }
    if (cmd.rfind("trim\t", 0) == 0) return rec.Trim(cmd);
    return "{\"ok\":false,\"error\":\"unknown command\"}";
  });

  bool run = true;
  while (run) {
    MsgWaitForMultipleObjects(0, nullptr, FALSE, 100, QS_ALLINPUT);
    MSG m;
    while (PeekMessageW(&m, nullptr, 0, 0, PM_REMOVE)) {
      if (m.message == WM_QUIT) run = false;
      else if (m.message == WM_HOTKEY && m.wParam == kHotkeyId) rec.SaveClip(rec.ClipSeconds(), L"");
      else if (m.message == WM_APP_SAVE) rec.SaveClip(rec.ClipSeconds(), L"");
      else if (m.message == WM_APP_RELOAD) {
        Log("Reloading settings");
        rec.Stop();
        rec.Start();
      }
    }
    rec.Tick();
  }

  pipe.Stop();
  rec.Stop();
  MFShutdown();
  if (single) CloseHandle(single);
  return 0;
}
