// EZGG Game Clipper - background recorder
// Tray-less, window-less process. Captures the screen + audio into a RAM
// replay buffer of compressed packets and writes an MP4 on demand.

#include "Common.h"
#include <psapi.h>

#include <algorithm>
#include <shellapi.h>
#include <dbghelp.h>
#include <sstream>
#include <iostream>
#include <string_view>
#include <cmath>
#include <cstdlib>
#include <filesystem>
#include <winrt/Windows.Foundation.h>

#include "AudioTrack.h"
#include "ClipWriter.h"
#include "Cs2Gsi.h"
#include "Exporter.h"
#include "Sounds.h"
#include "Tray.h"
#include "Extras.h"
#include "GameDetect.h"
#include "Inputs.h"
#include "Match.h"
#include "PipeServer.h"
#include "ReplayBuffer.h"
#include "Settings.h"
#include "VideoCapture.h"
#include "VideoEncoder.h"
#include "Webcam.h"
#include "Streamer.h"
#include "TwitchVod.h"

constexpr UINT WM_APP_RELOAD = WM_APP + 1;
constexpr UINT WM_APP_SAVE = WM_APP + 2;
constexpr UINT WM_APP_MARK = WM_APP + 3;
constexpr UINT WM_APP_RECORD = WM_APP + 4;
constexpr int kHotkeyId = 1, kMarkHotkeyId = 2, kMuteHotkeyId = 3, kRecordHotkeyId = 4;

static Toast g_toast;
static std::atomic<int64_t> g_loopBeat{0};  // last time the main loop ran (QPC); the pipe reports if it's stuck
static VodJob g_vod;
static MicMeter g_meter;
static Exporter g_export;
static InputRecorder g_inputs;

// Can Windows decode HEVC here? (needs the HEVC Video Extensions from the Microsoft Store; checked once)
static bool CanDecodeHevc() {
  static std::atomic<int> cached{-1};  // main thread and the pipe thread (status) both ask
  if (cached < 0) {
    MFT_REGISTER_TYPE_INFO in{MFMediaType_Video, MFVideoFormat_HEVC};
    IMFActivate** arr = nullptr;
    UINT32 n = 0;
    if (SUCCEEDED(MFTEnumEx(MFT_CATEGORY_VIDEO_DECODER, MFT_ENUM_FLAG_ALL, &in, nullptr, &arr, &n))) {
      for (UINT32 i = 0; i < n; ++i) arr[i]->Release();
      CoTaskMemFree(arr);
    }
    cached = n > 0 ? 1 : 0;
    Log("HEVC decoder on this PC: %s", cached ? "yes" : "no");
  }
  return cached == 1;
}

class Recorder {
 public:
  bool Start();
  void Stop();
  // dir set = a quiet save there (no sound, toast or library entry); done gets the saved path
  void SaveClip(int seconds, const std::wstring& tag, const std::wstring& dir = L"",
                std::function<void(const std::wstring&)> done = nullptr);
  void OnEvent(const std::string& type, int count, const std::wstring& map);
  void Mark();
  void ToggleMute();
  void ToggleRecord();
  void FinishManual(bool wait = true);  // wait = false: finalize on a background thread
  void Tick();
  std::string Status();
  std::string CamPreviewJson(const std::wstring& deviceId);  // Settings: what the camera sees right now
  std::string Trim(const std::string& args);
  VodJobParams VodParams(const std::string& vodOrUrl);
  void SetClipPlayer(HWND window);
  int ClipSeconds() const { return (int)s_.clipSeconds; }
  bool IsRecording() const { return running_; }
  bool Recording() const { return mw_.Active() || recw_.Active(); }  // a match or Record (F9) recording is being written
  // also called from the pipe thread: copies taken under infoMtx_
  std::wstring Game() const { std::lock_guard lk(infoMtx_); return game_.exe; }
  std::wstring Mode() const { std::lock_guard lk(infoMtx_); return s_.recordMode; }
  std::wstring OutDir() const { std::lock_guard lk(infoMtx_); return outDir_; }

 private:
  bool StartPipeline(HWND window);
  void StopPipeline();
  void WatchGame();
  void TickDeadlockKills();
  void OnCs2State(const Cs2State& s);
  void BeginMatch();
  void EndMatch(bool wait);
  // streaming
  void SyncChat();
  void OnChat(const ChatMsg& m);
  void QueueStreamClip(const std::wstring& tag, int64_t now);
  void BeginSession();
  void EndSession();

  Settings s_;
  std::wstring outDir_;
  ReplayBuffer buf_;
  VideoCapture cap_;
  VideoEncoder enc_;
  AudioTrack desk_, mic_;
  // webcam (optional): its own encoder + replay buffer, saved as <clip>_cam.mp4
  bool hevcAuto_ = false;  // recording H.264 because this PC can't play HEVC
  Webcam cam_;
  ReplayBuffer camBuf_;
  std::atomic<bool> camOn_{false};
  // streaming: Twitch chat + mic loudness -> live clips; whole session -> best moments afterwards
  TwitchChat chat_;
  std::wstring chatFor_, watchFor_;
  LiveWatcher watcher_;  // "from the Twitch VOD": notices when the stream ends
  std::mutex chatCfgMtx_;
  std::string chatCmd_, chatWho_;
  std::vector<std::string> chatWords_;
  bool chatLive_ = true;
  StreamSignals sig_;
  std::atomic<bool> streamOn_{false};
  MatchWriter sw_;          // whole stream session
  std::mutex streamMtx_;
  bool spPending_ = false;
  int64_t spAt_ = 0, lastStreamClip_ = 0;
  std::atomic<uint32_t> spCooldown_{30}, spDelay_{6};
  std::wstring spTag_;
  std::atomic<int> highlightsMade_{0};
  std::atomic<bool> highlightsBusy_{false};
  // "smart" highlights: candidate moments saved quietly as they happen; the best are kept at the end
  struct Cand { std::wstring path; int sec = 0; };
  std::wstring candDir_;
  std::vector<Cand> cands_;
  bool candPending_ = false;
  int64_t candAt_ = 0, lastCand_ = 0;
  int candSec_ = 0;
  void AddCandidate(const std::wstring& path, int sec);
  bool deskOn_ = false, micOn_ = false, micMixed_ = false, discordOn_ = false;
  MixBus bus_, discordBus_;
  AudioTrack discord_;
  // extra output devices (GoXLR Chat / Music lines etc.), each mixed in at its own level
  static constexpr int kExtra = 4;
  MixBus extraBus_[kExtra];
  AudioTrack extra_[kExtra];
  bool extraOn_[kExtra] = {};
  Cs2Gsi gsi_;
  std::atomic<bool> running_{false};  // (also read by the pipe thread)
  bool hotkeyOn_ = false, markOn_ = false, muteOn_ = false, recordOn_ = false;
  // manual recording (F9)
  MatchWriter recw_;
  std::atomic<bool> recClosing_{false};  // recw_ is being finalized (no new recording until it's done)
  std::atomic<int> finalizing_{0};       // recordings / matches being finalized on background threads
  bool mwWarned_ = false, recWarned_ = false, swWarned_ = false;  // "stopped early" toast shown (main thread)
  bool manualPipeline_ = false;  // we started capture just for this recording
  int64_t manualStart_ = 0;
  std::atomic<bool> micMuted_{false};
  // marks + game events on the QPC clock, written next to each clip
  std::mutex evMtx_;
  std::deque<std::pair<int64_t, std::string>> events_;
  std::string error_;
  // s_, outDir_, game_ and error_ are written only on the main thread (always under infoMtx_), and read under it
  // from the pipe thread (status, VOD, camera preview). A settings reload replaces these strings while the app polls.
  mutable std::mutex infoMtx_;
  void SetError(std::string e) { std::lock_guard lk(infoMtx_); error_ = std::move(e); }

  std::mutex clipMtx_;
  std::wstring lastClip_;
  std::atomic<int> saved_{0};
  std::atomic<int> saving_{0};

  // The capture callback publishes badge timestamps. Tick owns clip timing.
  std::atomic<int64_t> deadlockBadge_{0};
  int64_t deadlockFirst_ = 0, deadlockSaveAt_ = 0;
  int deadlockKills_ = 0;

  // CS2 auto-clip state
  std::mutex killMtx_;
  int64_t deadlockSuppressBefore_ = 0;  // guarded by killMtx_
  HWND clipPlayer_ = nullptr;  // guarded by killMtx_
  bool ClipPlayerVisible() const {
    return clipPlayer_ && IsWindowVisible(clipPlayer_) && !IsIconic(clipPlayer_);
  }
  bool pending_ = false;
  int64_t firstKill_ = 0, saveAt_ = 0;
  int kills_ = 0, others_ = 0;
  std::wstring map_, lastTag_;

  // whole-match recording (CS2)
  std::mutex matchMtx_;
  // Held while mw_ opens or closes. Finalizing a match file can take seconds: it must not hold matchMtx_,
  // which Tick() takes on the main loop (that would hold up the clip hotkey).
  std::mutex mwLifeMtx_;
  MatchWriter mw_;
  MatchTracker mt_;
  std::atomic<int> matchesSaved_{0};

  // game detection
  GameInfo game_;
  HANDLE gameProc_ = nullptr;
  int64_t nextDetect_ = 0;
};

bool Recorder::Start() {
  {
    Settings loaded = LoadSettings();
    std::wstring dir = ResolveOutputDir(loaded);
    std::lock_guard lk(infoMtx_);
    error_.clear();
    s_ = std::move(loaded);
    outDir_ = std::move(dir);
  }
  g_toast.SetOverFullscreen(s_.notify.overFullscreen);
  nextDetect_ = 0;
  SyncChat();  // honor the optional always-connected Twitch setting, even before capture starts
  if (s_.recordMode == L"off") {
    Log("Recording is off");
    return true;
  }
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
  manualPipeline_ = false;
  if (gameProc_) CloseHandle(gameProc_);
  gameProc_ = nullptr;
  {
    std::lock_guard lk(infoMtx_);
    game_ = {};
  }
}

// Runs once a second from Tick() in "games" mode.
void Recorder::WatchGame() {
  if (s_.recordMode != L"games") return;
  const int64_t now = QpcNow();
  if (now < nextDetect_) return;
  nextDetect_ = now + 10'000'000;

  if (running_) {
    // the user just marked this app as "not a game": let it go
    if (!game_.exe.empty() && IsUserNotGame(s_.notGames, game_.exe)) {
      Log("%s marked as not a game, stopping capture", Utf8(game_.exe).c_str());
      Stop();
      return;
    }
    // keep recording through alt-tabs; stop only when the game process exits
    if (gameProc_ && WaitForSingleObject(gameProc_, 0) == WAIT_OBJECT_0) {
      Log("%s closed, stopping capture", Utf8(game_.exe).c_str());
      if (s_.sounds.recording) PlayCue(Cue::RecStop, s_.sounds.volume);
      Stop();
    }
    return;
  }
  GameInfo g;
  if (!DetectGame(s_.extraGames, s_.notGames, s_.detectFullscreen, g)) return;
  Log("Game detected: %s", Utf8(g.exe).c_str());
  {
    std::lock_guard lk(infoMtx_);
    game_ = g;
  }
  gameProc_ = OpenProcess(SYNCHRONIZE, FALSE, g.pid);
  if (StartPipeline(s_.captureTarget == L"game" ? g.hwnd : nullptr)) {
    if (s_.sounds.recording) PlayCue(Cue::RecStart, s_.sounds.volume);
  } else {
    nextDetect_ = now + 100'000'000;  // back off 10 s before retrying
    Stop();
  }
}

bool Recorder::StartPipeline(HWND window) {
  SetError({});
  buf_.Clear();
  // the replay lives in RAM (default) or, if the user picked it, in temp files on an SSD
  std::wstring diskDir;
  if (s_.replayStorage == L"disk") diskDir = s_.replayDiskDir.empty() ? outDir_ + L"\\.replay-buffer" : s_.replayDiskDir;
  buf_.Configure(s_.bufferSeconds, size_t(s_.maxBufferMB) << 20, diskDir);
  if (!diskDir.empty()) {
    if (buf_.OnDisk()) Log("Replay buffer on disk: %s", Utf8(diskDir).c_str());
    else Log("Replay buffer: %s, using RAM", Utf8(buf_.DiskError()).c_str());
  }

  auto push = [this](PacketPtr p) {
    if (mw_.Active()) mw_.Push(p);
    if (recw_.Active()) recw_.Push(p);
    if (sw_.Active()) sw_.Push(p);
    buf_.Push(std::move(p));
  };

  // HEVC clips only play / edit where Windows has an HEVC decoder (the "HEVC Video Extensions").
  // Unless the user picked a codec themselves, record H.264 on PCs without one so every clip just works.
  hevcAuto_ = false;
  if (s_.video.codec == L"hevc" && !s_.video.codecChosen && !CanDecodeHevc()) {
    Log("This PC can't decode HEVC (no HEVC Video Extensions): recording H.264 instead");
    { std::lock_guard lk(infoMtx_); s_.video.codec = L"h264"; }
    hevcAuto_ = true;
  }
  if (!cap_.Init(s_.video, window)) {
    SetError("Screen capture failed to start (needs Windows 10 2004+ / Windows 11)");
    return false;
  }
  if (!enc_.Init(cap_.Device(), cap_.Manager(), cap_.AdapterVendor(), s_.video, cap_.OutWidth(), cap_.OutHeight(),
                 push)) {
    // HEVC not available on this GPU? fall back to H.264 once
    if (s_.video.codec != L"h264") {
      Log("Falling back to H.264");
      { std::lock_guard lk(infoMtx_); s_.video.codec = L"h264"; }
      if (!enc_.Init(cap_.Device(), cap_.Manager(), cap_.AdapterVendor(), s_.video, cap_.OutWidth(),
                     cap_.OutHeight(), push)) {
        SetError("No hardware video encoder found");
        return false;
      }
    } else {
      SetError("No hardware video encoder found");
      return false;
    }
  }
  std::function<void(int64_t, int)> badge;
  if (s_.deadlockAutoClip) badge = [this](int64_t pts, int count) {
    // Publish the frame timestamp and its badge count in one atomic handoff.
    deadlockBadge_.store((pts << 3) | count);
  };
  if (!cap_.Start([this](ID3D11Texture2D* t, int64_t pts) { enc_.Submit(t, pts); },
                  [this] { return enc_.CanAcceptFrame(); }, std::move(badge))) {
    SetError("Capture pipeline failed");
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
    micSrc.mono = a.micMono;
    micSrc.muted = &micMuted_;
    unsigned pm = 0, pvk = 0;
    if (a.pushToTalk && ParseHotkey(s_.pttKey, pm, pvk)) micSrc.pttVk = pvk;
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
  for (int i = 0; i < kExtra; ++i) {
    extraOn_[i] = false;
    extraBus_[i].Reset();
    if (!a.desktop || i >= (int)a.extraOutputs.size()) continue;
    const auto& eo = a.extraOutputs[i];
    if (gameSrc.kind == AudioSource::Device && eo.id == gameSrc.deviceId) continue;  // already the main output
    AudioSource es;
    es.kind = AudioSource::Device;
    es.deviceId = eo.id;
    es.label = "extra output";
    extraOn_[i] = extra_[i].Init(es, 4 + i, a.bitrateKbps, eo.volume / 100.f, nullptr, &extraBus_[i]);
    if (extraOn_[i]) mixIns.push_back(&extraBus_[i]);
  }
  if (a.desktop) {
    deskOn_ = desk_.Init(gameSrc, 1, a.bitrateKbps, deskGain, push, nullptr, mixIns);
    if (!deskOn_ && gameSrc.kind != AudioSource::Device) {
      Log("Per-app audio unavailable, falling back to the whole output device");
      gameSrc.kind = AudioSource::Device;
      deskOn_ = desk_.Init(gameSrc, 1, a.bitrateKbps, deskGain, push, nullptr, mixIns);
    }
  }
  camOn_ = false;
  if (s_.webcam.enabled) {
    camBuf_.Clear();
    camBuf_.Configure(s_.bufferSeconds, size_t(512) << 20);
    camOn_ = cam_.Start(s_.webcam.device, s_.webcam.height, s_.webcam.fps, cap_.Device(), cap_.Manager(),
                        cap_.AdapterVendor(), s_.video, [this](PacketPtr p) { camBuf_.Push(std::move(p)); });
    if (!camOn_) Log("Webcam not recording: %s", cam_.Error().c_str());  // the game recording carries on
  }
  if (micOn_) mic_.SetLevelCb([this](int64_t t, float r) { if (streamOn_) sig_.Level(t, r); });
  if (micOn_) mic_.Start();
  if (discordOn_) discord_.Start();
  for (int i = 0; i < kExtra; ++i)
    if (extraOn_[i]) extra_[i].Start();
  if (deskOn_) desk_.Start();

  unsigned mods = 0, vk = 0;
  if (ParseHotkey(s_.hotkey, mods, vk)) {
    hotkeyOn_ = RegisterHotKey(nullptr, kHotkeyId, mods, vk) != FALSE;
    if (!hotkeyOn_) SetError("Hotkey " + Utf8(s_.hotkey) + " is taken by another app");
  }
  if (ParseHotkey(s_.markHotkey, mods, vk)) markOn_ = RegisterHotKey(nullptr, kMarkHotkeyId, mods, vk) != FALSE;
  if (ParseHotkey(s_.muteHotkey, mods, vk)) muteOn_ = RegisterHotKey(nullptr, kMuteHotkeyId, mods, vk) != FALSE;
  // GSI always listens so clips get event markers; auto-clipping is decided in OnEvent
  if (s_.recordInputs) g_inputs.Start();
  gsi_.SetStateCb([this](const Cs2State& st) { OnCs2State(st); });
  gsi_.Start((uint16_t)s_.cs2.port,
             [this](const std::string& type, int n, const std::wstring& map) { OnEvent(type, n, map); });
  {
    std::lock_guard lk(evMtx_);
    events_.clear();
  }

  running_ = true;
  SyncChat();  // optional Twitch services follow the idle-connection setting
  if (s_.streamer.enabled) BeginSession();
  if (s_.notify.recordingStarted)
    g_toast.Show(game_.exe.empty() ? L"Recording" : L"Recording " + game_.exe.substr(0, game_.exe.size() - 4),
                 s_.hotkey + L" saves the last " + std::to_wstring(s_.clipSeconds) + L"s", s_.notify.position);
  Log("Recording. Buffer %us, clip %us, hotkey %s", s_.bufferSeconds, s_.clipSeconds, Utf8(s_.hotkey).c_str());
  return true;
}

void Recorder::StopPipeline() {
  // each step is timed: a slow one is named in the log (helps find what holds things up)
  int64_t t0 = QpcNow();
  auto step = [&t0](const char* what) {
    const int64_t now = QpcNow();
    if (now - t0 > 5'000'000) Log("Stopping: %s took %.1f s", what, double(now - t0) / 1e7);
    t0 = now;
  };
  gsi_.Stop();
  step("CS2 connection");
  EndMatch(true);   // finalize a running match recording before the encoder goes away
  step("match recording");
  EndSession();     // same for a stream session, then cut its best moments
  step("stream session");
  FinishManual();
  step("manual recording");
  g_inputs.Stop();
  if (hotkeyOn_) UnregisterHotKey(nullptr, kHotkeyId);
  if (markOn_) UnregisterHotKey(nullptr, kMarkHotkeyId);
  if (muteOn_) UnregisterHotKey(nullptr, kMuteHotkeyId);
  hotkeyOn_ = markOn_ = muteOn_ = false;
  cap_.Stop();
  deadlockBadge_ = 0;
  deadlockKills_ = 0;
  step("screen capture");
  if (camOn_) cam_.Stop();
  step("webcam");
  camOn_ = false;
  camBuf_.Clear();
  enc_.Stop();
  step("video encoder");
  if (deskOn_) desk_.Stop();
  if (micOn_) mic_.Stop();
  if (discordOn_) discord_.Stop();
  step("audio");
  for (int i = 0; i < kExtra; ++i) {
    if (extraOn_[i]) extra_[i].Stop();
    extraOn_[i] = false;
  }
  deskOn_ = micOn_ = micMixed_ = discordOn_ = false;
  running_ = false;
  SyncChat();  // release Twitch connections unless always-connected mode is enabled
  Log("Capture stopped");
  // let in-flight saves finish (they hold their own packet refs). A long recording or match being finalized
  // gets longer: quitting under it would leave an unplayable file.
  for (int i = 0; i < 1200 && (finalizing_ > 0 || (i < 100 && saving_ > 0)); ++i) Sleep(50);
}

static std::wstring SafeName(std::wstring s) {
  for (auto& c : s)
    if (!iswalnum(c) && c != L'-' && c != L'_') c = L'_';
  return s;
}

void Recorder::SaveClip(int seconds, const std::wstring& tag, const std::wstring& dir,
                        std::function<void(const std::wstring&)> done) {
  const bool quiet = !dir.empty();
  if (!running_) return;
  const auto requestedAt = QpcNow();
  ClipSnapshot snap;
  if (!buf_.Snapshot(seconds, snap)) {
    Log("Save requested but buffer is empty");
    return;
  }
  // webcam for the same moment, written as its own small file next to the clip
  std::vector<ClipWriter::Track> camTracks;
  int64_t camStart = 0;
  if (camOn_ && cam_.Running()) {
    ClipSnapshot cs;
    if (camBuf_.Snapshot(seconds, cs) && !cs.streams[0].empty()) {
      camTracks.resize(1);
      camTracks[0].type = cam_.OutputType();
      camTracks[0].packets = std::move(cs.streams[0]);
      camStart = cs.start;
    }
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
  std::wstring path = (quiet ? dir : outDir_) + L"\\" + name + (tag.empty() ? L"" : L"_" + SafeName(tag)) + L".mp4";
  const int64_t start = snap.start;
  const int64_t end = tracks[0].packets.empty() ? start : tracks[0].packets.back()->pts + tracks[0].packets.back()->dur;
  const bool beep = s_.sounds.clipSaved && !quiet;
  const uint32_t soundVol = s_.sounds.volume;
  const bool notify = s_.notify.clipSaved && !quiet;
  const std::wstring notifyPos = s_.notify.position;
  const uint32_t limitGB = s_.storage.limitGB, days = s_.storage.deleteAfterDays;
  const std::wstring clipDir = outDir_;  // the save thread can outlive a settings reload

  // sidecar: game, tag, and every mark / game event inside the clip (for the player timeline)
  std::ostringstream js;
  js << "{\n  \"game\": \"" << JsonEscape(game_.exe) << "\",\n  \"tag\": \"" << JsonEscape(tag)
     << "\",\n  \"duration\": " << double(end - start) / 1e7 << ",\n  \"starred\": false,\n  \"events\": [";
  {
    std::lock_guard lk(evMtx_);
    bool first = true;
    for (auto& [t, type] : events_) {
      if (t < start || t > end) continue;
      js << (first ? "" : ",") << "\n    {\"t\": " << double(t - start) / 1e7 << ", \"type\": \"" << type << "\"}";
      first = false;
    }
  }
  js << "\n  ]";
  if (s_.recordInputs) js << ",\n  \"inputs\": " << g_inputs.Json(start, end);
  js << "\n}\n";
  std::string sidecar = js.str();

  const auto preparedAt = QpcNow();
  saving_++;
  std::thread([this, requestedAt, preparedAt, clipDir, path, start, beep, soundVol, notify, notifyPos, limitGB, days, sidecar, tag, camStart, quiet,
               done = std::move(done), tracks = std::move(tracks), camTracks = std::move(camTracks)]() mutable {
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    // low priority: muxing must never steal frames from the game
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
    const auto writeAt = QpcNow();
    bool ok = ClipWriter::Write(path, tracks, start);
    Log("%s %s", ok ? "Saved" : "FAILED to save", Utf8(path).c_str());
    if (ok && !camTracks.empty()) {
      const std::wstring camPath = path.substr(0, path.size() - 4) + L"_cam.mp4";
      if (ClipWriter::Write(camPath, camTracks, camStart, true)) {
        // where the facecam starts on the clip's timeline (it starts on its own keyframe)
        const size_t at = sidecar.rfind("\n}");
        const std::wstring camName = camPath.substr(camPath.find_last_of(L'\\') + 1);
        char off[64];
        snprintf(off, sizeof(off), "%.3f", double(camStart - start) / 1e7);
        if (at != std::string::npos)
          sidecar.insert(at, ",\n  \"webcam\": {\"file\": \"" + JsonEscape(camName) + "\", \"offset\": " + off + "}");
      } else {
        Log("Webcam file failed to save (the clip itself is fine)");
      }
    }
    const auto mediaAt = QpcNow();
    double cleanupMs = 0;
    if (ok) {
      std::wstring jsPath = path.substr(0, path.size() - 4) + L".json";
      if (FILE* f = _wfopen(jsPath.c_str(), L"wb")) {
        fwrite(sidecar.data(), 1, sidecar.size(), f);
        fclose(f);
      }
      if (!quiet) {
        {
          std::lock_guard lk(clipMtx_);
          lastClip_ = path;
          saved_++;
        }
        const auto cleanupAt = QpcNow();
        EnforceStorage(clipDir, limitGB, days);
        cleanupMs = double(QpcNow() - cleanupAt) / 10'000;
      }
      if (done) done(path);
    }
    if (notify)
      g_toast.Show(ok ? L"Clip saved" : L"Clip failed to save", ok ? (tag.empty() ? L"EZGG Game Clipper" : tag) : L"See logs",
                   notifyPos, !ok);
    if (beep || (!ok && !quiet)) PlayCue(ok ? Cue::ClipSaved : Cue::ClipFailed, soundVol);
    if (!quiet)
      Log("Clip save timing: prepare %.1f ms, worker start %.1f ms, media write %.1f ms, storage cleanup %.1f ms, total %.1f ms",
          double(preparedAt - requestedAt) / 10'000, double(writeAt - preparedAt) / 10'000,
          double(mediaAt - writeAt) / 10'000, cleanupMs, double(QpcNow() - requestedAt) / 10'000);
    saving_--;
    CoUninitialize();
  }).detach();
}

void Recorder::SetClipPlayer(HWND window) {
  std::lock_guard lk(killMtx_);
  // Cancel any queued post-roll before the library can start playing.
  if (window) {
    pending_ = false;
    deadlockSuppressBefore_ = QpcNow();
  }
  clipPlayer_ = window;
}

void Recorder::OnEvent(const std::string& type, int count, const std::wstring& map) {
  const int64_t now = QpcNow();
  if (streamOn_)
    for (int i = 0; i < std::max(1, count); ++i) sig_.Event(now, type);
  {
    std::lock_guard lk(evMtx_);
    for (int i = 0; i < std::max(1, count); ++i) events_.push_back({now, type});
    while (events_.size() > 2000 || (!events_.empty() && now - events_.front().first > 600LL * 10'000'000))
      events_.pop_front();
  }
  const auto& c = s_.cs2;
  if (!c.autoClipKills || !running_) return;
  const bool wanted = (type == "kill" && (c.evKills || c.evMultiOnly)) || (type == "death" && c.evDeaths) ||
                      (type == "mvp" && c.evMvps) || (type == "plant" && c.evPlants) ||
                      (type == "defuse" && c.evDefuses) || (type == "roundwin" && c.evRoundWins);
  if (!wanted) return;
  std::lock_guard lk(killMtx_);
  if (ClipPlayerVisible()) return;
  if (!pending_) {
    pending_ = true;
    firstKill_ = now;
    kills_ = others_ = 0;
    lastTag_.clear();
  }
  if (type == "kill") kills_ += count;
  else {
    others_++;
    lastTag_ = Wide(type);
  }
  map_ = map;
  saveAt_ = now + int64_t(c.secondsAfterKill) * 10'000'000;  // nearby events stack into one clip
}

void Recorder::Mark() {
  if (!running_) return;
  if (streamOn_) sig_.Event(QpcNow(), "mark");
  {
    std::lock_guard lk(evMtx_);
    events_.push_back({QpcNow(), "mark"});
  }
  if (s_.sounds.marks) PlayCue(Cue::Mark, s_.sounds.volume);
  if (s_.notify.marks) g_toast.Show(L"Marked", L"It'll show on the clip timeline", s_.notify.position);
}

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------
static std::string UpperAscii(std::string s) {
  for (auto& c : s) c = (char)toupper((unsigned char)c);
  return s;
}

void Recorder::SyncChat() {
  const auto& st = s_.streamer;
  {
    std::lock_guard lk(chatCfgMtx_);
    chatCmd_ = UpperAscii(Utf8(st.command));
    while (!chatCmd_.empty() && chatCmd_.back() == ' ') chatCmd_.pop_back();
    chatWho_ = Utf8(st.commandWho);
    chatLive_ = st.liveClips;
    chatWords_.clear();
    std::stringstream ss(UpperAscii(Utf8(st.words)));
    std::string w;
    while (std::getline(ss, w, ',')) {
      while (!w.empty() && w.front() == ' ') w.erase(0, 1);
      while (!w.empty() && w.back() == ' ') w.pop_back();
      if (!w.empty()) chatWords_.push_back(w);
    }
  }
  spCooldown_ = st.cooldownSec;
  spDelay_ = st.delaySec;
  const bool servicesActive = running_ || st.keepConnectedWhenIdle;
  const std::wstring watch = servicesActive && st.enabled && st.highlights && st.highlightMode == L"vod" ? st.channel : L"";
  if (watch != watchFor_) {
    watcher_.Stop();
    watchFor_ = watch;
    if (!watch.empty())
      watcher_.Start(Utf8(watch), [this] {
        auto p = VodParams("");
        p.skipIfDone = true;
        g_vod.Start(p);
      });
  }
  const std::wstring want = servicesActive && st.enabled ? st.channel : L"";
  if (want == chatFor_) return;
  chat_.Stop();
  chatFor_ = want;
  if (!want.empty()) chat_.Start(Utf8(want), [this](const ChatMsg& m) { OnChat(m); });
}

void Recorder::OnChat(const ChatMsg& m) {
  if (!streamOn_) return;
  const int64_t now = QpcNow();
  const std::string up = UpperAscii(m.text);
  std::vector<std::string> tokens;
  {
    std::stringstream ss(up);
    std::string t;
    while (ss >> t) {
      while (!t.empty() && !isalnum((unsigned char)t.back())) t.pop_back();  // "W!" -> "W"
      if (!t.empty()) tokens.push_back(t);
    }
  }
  bool hype = false, cmd = false, live = true;
  {
    std::lock_guard lk(chatCfgMtx_);
    live = chatLive_;
    if (!chatCmd_.empty() && up.rfind(chatCmd_, 0) == 0 && (up.size() == chatCmd_.size() || up[chatCmd_.size()] == ' ')) {
      cmd = m.broadcaster || chatWho_ == "everyone" || (chatWho_ == "subs" && (m.sub || m.vip || m.mod)) ||
            (chatWho_ == "vips" && (m.vip || m.mod)) || (chatWho_ == "mods" && m.mod);
    }
    for (auto& w : chatWords_) {
      if (w.find(' ') != std::string::npos) hype = up.find(w) != std::string::npos;
      else hype = std::find(tokens.begin(), tokens.end(), w) != tokens.end();
      if (hype) break;
    }
  }
  sig_.Chat(now, hype, cmd);
  if (cmd && live) QueueStreamClip(L"clip_" + SafeName(Wide(m.user)), now);
}

void Recorder::QueueStreamClip(const std::wstring& tag, int64_t now) {
  {
    std::lock_guard lk(streamMtx_);
    if (spPending_) return;  // one is already on its way; it covers this moment too
    if (lastStreamClip_ && now - lastStreamClip_ < int64_t(spCooldown_.load()) * 10'000'000) return;
    spPending_ = true;
    spAt_ = now + int64_t(spDelay_.load()) * 10'000'000;  // let the reactions play out
    spTag_ = tag;
    lastStreamClip_ = now;
  }
  std::lock_guard lk(evMtx_);
  events_.push_back({now, "stream"});
}

// Cuts a short clip around each moment out of a long video (no re-encode) and saves it like any
// other clip. secOffset turns a moment's second into a second of the video. Returns how many it made.
static int CutHighlights(const std::wstring& src, double secOffset, const std::vector<std::pair<int, double>>& picks,
                         const std::vector<std::pair<int64_t, std::string>>& ev, int64_t fileBase, const std::wstring& outDir,
                         const std::wstring& game, const std::wstring& tag, std::atomic<float>* progress = nullptr,
                         float p0 = 0, float p1 = 1) {
  SYSTEMTIME t;
  GetLocalTime(&t);
  int made = 0, rank = 0;
  for (auto& [sec, score] : picks) {
    ++rank;
    const double center = sec + secOffset;
    const double a = std::max(0.0, center - 20.0), b = center + 8.0;
    wchar_t name[160];
    swprintf_s(name, L"EZClip_%04d-%02d-%02d_%02d-%02d-%02d_%s_%d", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond,
               tag.c_str(), rank);
    const std::wstring out = outDir + L"\\" + name + L".mp4";
    if (ClipWriter::Trim(src, out, a, b)) {
      std::ostringstream js;
      js << "{\n  \"game\": \"" << JsonEscape(game) << "\",\n  \"tag\": \"" << JsonEscape(tag) << "\",\n  \"duration\": " << (b - a)
         << ",\n  \"starred\": false,\n  \"highlight\": " << score << ",\n  \"events\": [";
      bool first = true;
      for (auto& [qpc, type] : ev) {
        const double fs = double(qpc - fileBase) / 1e7;
        if (fs < a || fs > b) continue;
        js << (first ? "" : ",") << "\n    {\"t\": " << fs - a << ", \"type\": \"" << type << "\"}";
        first = false;
      }
      js << "\n  ]\n}\n";
      const std::string side = js.str();
      if (FILE* f = _wfopen((out.substr(0, out.size() - 4) + L".json").c_str(), L"wb")) {
        fwrite(side.data(), 1, side.size(), f);
        fclose(f);
      }
      made++;
    } else {
      Log("Highlight %d couldn't be cut", rank);
    }
    if (progress) *progress = p0 + (p1 - p0) * float(rank) / float(picks.size());
  }
  return made;
}

void Recorder::BeginSession() {
  sig_.Reset(QpcNow());
  {
    std::lock_guard lk(streamMtx_);
    spPending_ = false;
    lastStreamClip_ = 0;
  }
  streamOn_ = true;
  candDir_.clear();
  if (!s_.streamer.highlights || sw_.Active()) return;
  if (s_.streamer.highlightMode == L"vod") return;  // made from the Twitch VOD after the stream: nothing stored here
  if (s_.streamer.highlightMode == L"smart") {
    candDir_ = outDir_ + L"\\.stream-moments";
    CreateDirectoryW(candDir_.c_str(), nullptr);
    SetFileAttributesW(candDir_.c_str(), FILE_ATTRIBUTE_HIDDEN);
    std::error_code ec;  // leftovers from a session that never ended (crash, power cut)
    for (auto& e : std::filesystem::directory_iterator(candDir_, ec)) std::filesystem::remove(e.path(), ec);
    std::lock_guard lk(streamMtx_);
    cands_.clear();
    candPending_ = false;
    lastCand_ = 0;
    Log("Stream highlights: saving moments as they happen");
    return;
  }
  const std::wstring dir = outDir_ + L"\\Streams";
  CreateDirectoryW(dir.c_str(), nullptr);
  SYSTEMTIME t;
  GetLocalTime(&t);
  wchar_t name[96];
  swprintf_s(name, L"Stream_%04d-%02d-%02d_%02d-%02d", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute);
  std::vector<com_ptr<IMFMediaType>> types(3);
  types[0] = enc_.OutputType();
  if (deskOn_) types[1] = desk_.OutputType();
  if (micOn_ && !micMixed_) types[2] = mic_.OutputType();
  if (sw_.Open(dir + L"\\" + name + L".mp4", types)) Log("Stream session recording for highlights");
  else Log("Stream session recording couldn't start");
}

void Recorder::EndSession() {
  if (!streamOn_) return;
  streamOn_ = false;
  {
    std::lock_guard lk(streamMtx_);
    spPending_ = false;
  }
  if (!candDir_.empty()) {
    for (int i = 0; i < 100 && saving_ > 0; ++i) Sleep(50);  // moments still being written
    std::vector<Cand> cands;
    {
      std::lock_guard lk(streamMtx_);
      cands.swap(cands_);
      candPending_ = false;
    }
    const auto score = sig_.SmoothedScores();
    std::vector<std::pair<double, Cand>> ranked;
    for (auto& c : cands) ranked.push_back({c.sec >= 0 && c.sec < (int)score.size() ? score[c.sec] : 0.0, c});
    std::sort(ranked.begin(), ranked.end(), [](auto& a, auto& b) { return a.first > b.first; });
    const std::wstring dir = candDir_, outDir = outDir_, notifyPos = s_.notify.position;
    const int want = (int)s_.streamer.highlightCount;
    candDir_.clear();
    highlightsBusy_ = true;
    std::thread([this, ranked = std::move(ranked), dir, outDir, notifyPos, want]() {
      CoInitializeEx(nullptr, COINIT_MULTITHREADED);
      SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
      auto del = [](const std::wstring& p) {
        const std::wstring stem = p.substr(0, p.size() - 4);
        DeleteFileW(p.c_str());
        DeleteFileW((stem + L".json").c_str());
        DeleteFileW((stem + L"_cam.mp4").c_str());
      };
      int made = 0;
      for (auto& [sc, c] : ranked) {
        if (made >= want || sc < 2.0) { del(c.path); continue; }
        // into the library: EZClip_<time>_Stream_moment.mp4 -> EZClip_<time>_Stream_highlight.mp4
        std::wstring name = c.path.substr(c.path.find_last_of(L'\\') + 1);
        if (auto p = name.find(L"_Stream_moment"); p != std::wstring::npos) name.replace(p, 14, L"_Stream_highlight");
        const std::wstring to = outDir + L"\\" + name, fromStem = c.path.substr(0, c.path.size() - 4), toStem = to.substr(0, to.size() - 4);
        if (MoveFileExW(c.path.c_str(), to.c_str(), MOVEFILE_COPY_ALLOWED)) {
          MoveFileExW((fromStem + L".json").c_str(), (toStem + L".json").c_str(), MOVEFILE_COPY_ALLOWED);
          MoveFileExW((fromStem + L"_cam.mp4").c_str(), (toStem + L"_cam.mp4").c_str(), MOVEFILE_COPY_ALLOWED);
          made++;
        } else {
          del(c.path);
        }
      }
      RemoveDirectoryW(dir.c_str());
      Log("Stream over: kept %d of %zu moments as highlights", made, ranked.size());
      highlightsMade_ += made;
      highlightsBusy_ = false;
      if (made) g_toast.Show(L"Stream highlights ready", std::to_wstring(made) + L" clips in your library", notifyPos);
      CoUninitialize();
    }).detach();
    return;
  }
  if (!sw_.Active()) return;
  const int64_t fileBase = sw_.Base(), sigBase = sig_.Base();
  const std::wstring path = sw_.Path();
  const double lenSec = double(QpcNow() - (fileBase < 0 ? sigBase : fileBase)) / 1e7;
  if (!sw_.Close() || sw_.CutShort()) {
    Log("Stream highlights skipped because the recording was incomplete");
    return;
  }
  auto picks = sig_.Highlights((int)s_.streamer.highlightCount, 45);
  std::sort(picks.begin(), picks.end(), [](auto& a, auto& b) { return a.second > b.second; });
  std::vector<std::pair<int64_t, std::string>> ev;
  {
    std::lock_guard lk(evMtx_);
    ev.assign(events_.begin(), events_.end());
  }
  const std::wstring outDir = outDir_, game = game_.exe, notifyPos = s_.notify.position;
  const bool keep = s_.streamer.keepRecording;
  const double secOffset = fileBase < 0 ? 0.0 : double(sigBase - fileBase) / 1e7;
  highlightsBusy_ = true;
  std::thread([this, path, picks = std::move(picks), ev = std::move(ev), outDir, game, notifyPos, keep, secOffset, fileBase, lenSec]() {
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
    const int made = picks.empty() ? 0 : CutHighlights(path, secOffset, picks, ev, fileBase, outDir, game, L"Stream_highlight");
    Log("Stream session over (%.0f min): %d highlight(s) saved", lenSec / 60, made);
    // the full session is only kept if asked, or if nothing stood out (so nothing is lost)
    if (!keep && (made > 0 || lenSec < 120)) {
      DeleteFileW(path.c_str());
      DeleteFileW((path.substr(0, path.size() - 4) + L".json").c_str());
    }
    highlightsMade_ += made;
    highlightsBusy_ = false;
    if (made) g_toast.Show(L"Stream highlights ready", std::to_wstring(made) + L" clips in your library", notifyPos);
    CoUninitialize();
  }).detach();
}

VodJobParams Recorder::VodParams(const std::string& vodOrUrl) {
  VodJobParams p;
  std::lock_guard lk(chatCfgMtx_);
  std::lock_guard info(infoMtx_);  // called from the pipe thread
  p.vodOrUrl = vodOrUrl;
  p.channel = Utf8(chatFor_.empty() ? s_.streamer.channel : chatFor_);
  p.count = (int)s_.streamer.highlightCount;
  p.quality = Utf8(s_.streamer.vodQuality);
  p.command = chatCmd_;
  p.hypeWords = chatWords_;
  p.outDir = outDir_;
  return p;
}

// keeps the pool of candidate moments small: past the cap, the weakest one so far is deleted
void Recorder::AddCandidate(const std::wstring& path, int sec) {
  std::wstring drop;
  {
    std::lock_guard lk(streamMtx_);
    if (candDir_.empty()) {  // the session already ended
      drop = path;
    } else {
      cands_.push_back({path, sec});
      const size_t cap = std::max<size_t>(12, size_t(s_.streamer.highlightCount) * 3);
      if (cands_.size() > cap) {
        const auto score = sig_.SmoothedScores();
        auto at = [&](int s) { return s >= 0 && s < (int)score.size() ? score[s] : 0.0; };
        auto worst = std::min_element(cands_.begin(), cands_.end(), [&](const Cand& a, const Cand& b) { return at(a.sec) < at(b.sec); });
        drop = worst->path;
        cands_.erase(worst);
      }
    }
  }
  if (!drop.empty()) {
    const std::wstring stem = drop.substr(0, drop.size() - 4);
    DeleteFileW(drop.c_str());
    DeleteFileW((stem + L".json").c_str());
    DeleteFileW((stem + L"_cam.mp4").c_str());
  }
}

// "Scan a video": find the loud, sudden moments in any video (an OBS recording, a downloaded VOD) and cut them
struct ScanJob {
  std::thread th;
  std::atomic<bool> running{false}, cancel{false};
  std::atomic<float> progress{0};
  std::atomic<int> made{0};
  std::mutex m;
  std::string error;
  std::wstring file;
};
static ScanJob g_scan;

static std::string ScanStart(const std::string& args, const std::wstring& outDir) {
  // args: <path>\t<count>
  const size_t tab = args.find('\t');
  const std::wstring path = Wide(args.substr(0, tab));
  const int count = tab == std::string::npos ? 10 : std::clamp(atoi(args.c_str() + tab + 1), 1, 50);
  if (g_scan.running) return "{\"ok\":false,\"error\":\"A scan is already running\"}";
  if (g_scan.th.joinable()) g_scan.th.join();
  g_scan.cancel = false;
  g_scan.progress = 0;
  g_scan.made = 0;
  {
    std::lock_guard lk(g_scan.m);
    g_scan.error.clear();
    g_scan.file = path;
  }
  g_scan.running = true;
  g_scan.th = std::thread([path, count, outDir] {
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
    std::vector<float> L;
    if (!AudioLoudnessPerSecond(path, L, &g_scan.progress, &g_scan.cancel)) {
      std::lock_guard lk(g_scan.m);
      g_scan.error = g_scan.cancel ? "Cancelled" : "Couldn't read the sound in that video";
    } else {
      // loud compared with this video's normal level, and sudden jumps (a shout, a flash, a kill sound)
      std::vector<float> sorted = L;
      std::sort(sorted.begin(), sorted.end());
      const float med = sorted[sorted.size() / 2];
      std::vector<float> dev(L.size());
      for (size_t i = 0; i < L.size(); ++i) dev[i] = std::fabs(L[i] - med);
      std::sort(dev.begin(), dev.end());
      const double mad = dev[dev.size() / 2] * 1.4826 + 1e-4;
      std::vector<double> score(L.size(), 0);
      for (size_t i = 3; i < L.size(); ++i) {
        const double lvl = std::max(0.0, (L[i] - med) / mad);
        const double jump = std::max(0.0, (L[i] - (L[i - 3] + L[i - 2]) / 2.0) / mad);
        score[i] = lvl + 1.5 * jump;
      }
      auto picks = PickPeaks(score, count, 45, 25.0);
      std::stable_sort(picks.begin(), picks.end(), [](auto& a, auto& b) { return a.second > b.second; });
      std::wstring stem = path.substr(path.find_last_of(L"\\/") + 1);
      stem = stem.substr(0, stem.find_last_of(L'.'));
      g_scan.made = CutHighlights(path, 0, picks, {}, 0, outDir, L"", L"Highlight", &g_scan.progress, 0.85f, 1.0f);
      if (!g_scan.made) {
        std::lock_guard lk(g_scan.m);
        g_scan.error = "No moments stood out in that video";
      }
      Log("Scanned %s: %d highlight(s)", Utf8(stem).c_str(), g_scan.made.load());
    }
    g_scan.progress = 1;
    g_scan.running = false;
    CoUninitialize();
  });
  return "{\"ok\":true}";
}

static std::string ScanStatus() {
  std::lock_guard lk(g_scan.m);
  std::ostringstream o;
  o << "{\"running\":" << (g_scan.running ? "true" : "false") << ",\"progress\":" << g_scan.progress.load()
    << ",\"made\":" << g_scan.made.load() << ",\"error\":\"" << JsonEscape(Wide(g_scan.error)) << "\",\"file\":\""
    << JsonEscape(g_scan.file) << "\"}";
  return o.str();
}

void Recorder::ToggleMute() {
  micMuted_ = !micMuted_;
  if (s_.sounds.mute) PlayCue(micMuted_ ? Cue::Mute : Cue::Unmute, s_.sounds.volume);
  g_toast.Show(micMuted_ ? L"Mic muted in recordings" : L"Mic recording again", L"Discord is not affected",
               s_.notify.position);
}

// ---------------- manual recording (F9) ----------------
void Recorder::ToggleRecord() {
  Log("Record pressed (%s)", recw_.Active() ? "stopping" : running_ ? "starting, replay is running" : "starting, capture is off");
  if (recClosing_) {
    g_toast.Show(L"Still saving your last recording", L"Try again in a moment", s_.notify.position);
    return;
  }
  if (recw_.Active()) {
    FinishManual(false);  // hours of video can take a while to finalize: keep the hotkeys responsive
    if (manualPipeline_) {  // capture was started only for this recording
      manualPipeline_ = false;
      if (s_.recordMode != L"always" && !gameProc_) StopPipeline();
    }
    return;
  }
  if (!running_) {
    if (!StartPipeline(nullptr)) {
      StopPipeline();
      g_toast.Show(L"Couldn't start recording", L"See Logs", s_.notify.position, true);
      return;
    }
    manualPipeline_ = true;
  }
  SYSTEMTIME t;
  GetLocalTime(&t);
  wchar_t name[96];
  swprintf_s(name, L"EZRec_%04d-%02d-%02d_%02d-%02d-%02d", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond);
  std::vector<com_ptr<IMFMediaType>> types(3);
  types[0] = enc_.OutputType();
  if (deskOn_) types[1] = desk_.OutputType();
  if (micOn_ && !micMixed_) types[2] = mic_.OutputType();
  if (!types[0]) Log("Record: the encoder has no output type yet");
  if (!recw_.Open(outDir_ + L"\\" + name + L".mp4", types)) {
    Log("Record: couldn't open the recording file");
    g_toast.Show(L"Couldn't start recording", L"See Logs", s_.notify.position, true);
    if (s_.sounds.recording) PlayCue(Cue::ClipFailed, s_.sounds.volume);
    return;
  }
  manualStart_ = QpcNow();
  if (s_.sounds.recording) PlayCue(Cue::RecStart, s_.sounds.volume);
  g_toast.Show(L"Recording", s_.recordHotkey + L" to stop", s_.notify.position);
}

void Recorder::FinishManual(bool wait) {
  if (!recw_.Active() || recClosing_.exchange(true)) return;
  const int64_t base = recw_.Base() < 0 ? manualStart_ : recw_.Base(), end = QpcNow();
  const std::wstring path = recw_.Path();
  std::ostringstream js;
  js << "{\n  \"type\": \"recording\",\n  \"game\": \"" << JsonEscape(game_.exe) << "\",\n  \"duration\": "
     << double(end - base) / 1e7 << ",\n  \"starred\": false,\n  \"events\": [";
  {
    std::lock_guard lk(evMtx_);
    bool first = true;
    for (auto& [t, type] : events_) {
      if (t < base || t > end) continue;
      js << (first ? "" : ",") << "\n    {\"t\": " << double(t - base) / 1e7 << ", \"type\": \"" << type << "\"}";
      first = false;
    }
  }
  js << "\n  ]";
  // copies: the finisher can outlive a settings reload
  const bool inputs = s_.recordInputs, cue = s_.sounds.recording;
  const uint32_t volume = s_.sounds.volume;
  const std::wstring notifyPos = s_.notify.position;
  finalizing_++;  // StopPipeline / exit wait for it
  auto finish = [this, wait, base, end, path, inputs, cue, volume, notifyPos, side = js.str()]() mutable {
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (!wait) SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
    const bool ok = recw_.Close(), cutShort = ok && recw_.CutShort();
    recClosing_ = false;
    if (ok) {
      if (inputs) side += ",\n  \"inputs\": " + g_inputs.Json(base, end);
      if (cutShort) side += ",\n  \"cutShort\": true";
      side += "\n}\n";
      if (FILE* f = _wfopen((path.substr(0, path.size() - 4) + L".json").c_str(), L"wb")) {
        fwrite(side.data(), 1, side.size(), f);
        fclose(f);
      }
      saved_++;
    }
    if (cue) PlayCue(ok ? Cue::RecStop : Cue::ClipFailed, volume);
    g_toast.Show(!ok ? L"Recording failed" : cutShort ? L"Recording saved (cut short)" : L"Recording saved",
                 !ok ? L"See Logs" : cutShort ? L"The drive couldn't keep up, it ends early" : L"It's in your clip library", notifyPos,
                 !ok || cutShort);
    finalizing_--;
    CoUninitialize();
  };
  if (wait) finish();
  else std::thread(finish).detach();
}

// ---------------- whole-match recording ----------------
void Recorder::OnCs2State(const Cs2State& st) {
  if (!running_ || !s_.cs2.recordMatches) return;
  const bool modeOk = s_.cs2.matchCasual || st.mode == L"competitive" || st.mode == L"scrimcomp2v2" || st.mode == L"premier";
  MatchTracker::Action a;
  {
    std::lock_guard lk(matchMtx_);
    a = mt_.Update(st, QpcNow(), modeOk);
  }
  if (a == MatchTracker::Action::Begin) BeginMatch();
  if (a == MatchTracker::Action::End) EndMatch(false);
}

void Recorder::BeginMatch() {
  std::lock_guard lk(matchMtx_);
  std::unique_lock life(mwLifeMtx_, std::try_to_lock);
  if (mw_.Active() || !life) {  // the last match is still being finalized: start on the next CS2 update instead
    mt_.Reset();
    return;
  }
  std::wstring dir = outDir_ + L"\\Matches";
  CreateDirectoryW(dir.c_str(), nullptr);
  SYSTEMTIME t;
  GetLocalTime(&t);
  wchar_t name[128];
  std::wstring map = mt_.Map();
  if (map.rfind(L"de_", 0) == 0) map = map.substr(3);
  swprintf_s(name, L"CS2_%s_%04d-%02d-%02d_%02d-%02d", map.c_str(), t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute);
  std::vector<com_ptr<IMFMediaType>> types(3);
  types[0] = enc_.OutputType();
  if (deskOn_) types[1] = desk_.OutputType();
  if (micOn_ && !micMixed_) types[2] = mic_.OutputType();
  if (!mw_.Open(dir + L"\\" + name + L".mp4", types)) {
    Log("Match recording couldn't start");
    mt_.Reset();
    return;
  }
  if (s_.notify.recordingStarted) g_toast.Show(L"Recording match", map, s_.notify.position);
}

void Recorder::EndMatch(bool wait) {
  std::wstring path;
  std::string json;
  int64_t from = 0, to = 0;
  {
    std::lock_guard lk(matchMtx_);
    if (!mw_.Active()) { mt_.Reset(); return; }
    const int64_t base = mw_.Base();
    to = QpcNow();
    from = base < 0 ? to : base;
    std::vector<std::pair<int64_t, std::string>> ev;
    {
      std::lock_guard lk2(evMtx_);
      ev.assign(events_.begin(), events_.end());
    }
    json = mt_.Json(from, to, ev);
    path = mw_.Path();
    mt_.Reset();
  }
  // everything the finisher needs, copied: it can outlive a settings reload
  const bool inputs = s_.recordInputs;
  const std::wstring matchDir = outDir_ + L"\\Matches", notifyPos = s_.notify.position;
  const uint32_t limitGB = s_.storage.limitGB, days = s_.storage.deleteAfterDays;
  const bool notify = s_.notify.clipSaved;
  auto finish = [this, wait, path, json, from, to, inputs, matchDir, notifyPos, limitGB, days, notify]() mutable {
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (!wait) SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);  // own thread: stay out of the game's way
    // a whole match of mouse input is megabytes of JSON: build it here, not on the main loop
    if (inputs && json.size() > 3) {
      json.resize(json.rfind('}'));  // reopen the object to add inputs
      while (!json.empty() && (json.back() == '\n' || json.back() == ' ')) json.pop_back();
      json += ",\n  \"inputs\": " + g_inputs.Json(from, to) + "\n}\n";
    }
    bool ok, cutShort;
    {
      std::lock_guard lk(mwLifeMtx_);
      ok = mw_.Close();
      cutShort = ok && mw_.CutShort();
    }
    if (cutShort && json.size() > 3) {  // keep the match listed, but say it ends early
      json.resize(json.rfind('}'));
      while (!json.empty() && (json.back() == '\n' || json.back() == ' ')) json.pop_back();
      json += ",\n  \"cutShort\": true\n}\n";
    }
    if (ok) {
      std::wstring js = path.substr(0, path.size() - 4) + L".json";
      if (FILE* f = _wfopen(js.c_str(), L"wb")) { fwrite(json.data(), 1, json.size(), f); fclose(f); }
      matchesSaved_++;
      EnforceStorage(matchDir, limitGB, days);
      if (notify || cutShort)
        g_toast.Show(cutShort ? L"Match saved (cut short)" : L"Match saved",
                     cutShort ? L"The drive couldn't keep up, it ends early" : L"Open it in Matches", notifyPos, cutShort);
    }
    finalizing_--;
    CoUninitialize();
  };
  finalizing_++;  // StopPipeline / exit wait for it
  if (wait) finish();
  else std::thread(finish).detach();
}

void Recorder::TickDeadlockKills() {
  const auto detection = deadlockBadge_.exchange(0);
  auto kill = detection >> 3;
  const int count = int(detection & 7);
  {
    std::lock_guard lk(killMtx_);
    if (ClipPlayerVisible()) { deadlockKills_ = 0; return; }
    if (kill <= deadlockSuppressBefore_) kill = 0;
    if (deadlockFirst_ <= deadlockSuppressBefore_) deadlockKills_ = 0;
  }
  if (!running_ || (!kill && !deadlockKills_)) return;
  const auto& timing = s_.cs2;
  const int64_t now = QpcNow();
  if (deadlockKills_ && (kill ? kill > deadlockSaveAt_ : now >= deadlockSaveAt_)) {
    const int seconds = int((now - deadlockFirst_ + 9'999'999) / 10'000'000) + int(timing.preRollSec);
    SaveClip(std::min<int>({seconds, (int)timing.maxClipSec, (int)s_.bufferSeconds}),
             L"Deadlock_" + std::to_wstring(deadlockKills_) + L"K");
    deadlockKills_ = 0;
  }
  if (!kill) return;
  Log("Deadlock kill badges detected: %d; queued auto-clip", count);
  {
    std::lock_guard lk(evMtx_);
    for (int i = 0; i < count; ++i) events_.push_back({kill, "kill"});
    while (events_.size() > 2000) events_.pop_front();
  }
  if (streamOn_) for (int i = 0; i < count; ++i) sig_.Event(kill, "kill");
  if (deadlockKills_ == 0) deadlockFirst_ = kill;
  deadlockKills_ += count;
  deadlockSaveAt_ = kill + int64_t(timing.secondsAfterKill) * 10'000'000;
}

void Recorder::Tick() {
  WatchGame();
  // a recording to disk stopped early (drive too slow / full): say so right away, once
  auto warn = [this](MatchWriter& w, bool& warned, const wchar_t* what) {
    if (!w.Active()) { warned = false; return; }
    if (warned || !w.CutShort()) return;
    warned = true;
    g_toast.Show(std::wstring(what) + L" stopped early", L"The drive couldn't keep up. It's saved up to now.", s_.notify.position, true);
  };
  warn(mw_, mwWarned_, L"Match recording");
  warn(recw_, recWarned_, L"Recording");
  warn(sw_, swWarned_, L"Stream recording");
  if (deadlockBadge_ || deadlockKills_) TickDeadlockKills();
  {
    bool due;
    {
      std::lock_guard lk(matchMtx_);
      due = mt_.EndDue(QpcNow());
    }
    if (due) EndMatch(false);
  }
  if (streamOn_ && running_) {
    const int64_t now = QpcNow();
    const auto& st = s_.streamer;
    {
      StreamTuning tu;
      tu.chatSens = (int)st.chatSens;
      tu.micSens = (int)st.micSens;
      const std::string trig = sig_.LiveTrigger(now, tu, st.chatSpikes && chat_.Connected(), st.hypeWords && chat_.Connected(), st.micSpikes && micOn_);
      if (!trig.empty() && st.liveClips) QueueStreamClip(Wide(trig), now);
    }
    // smart highlights: keep a short clip of anything that might be a highlight
    if (!candDir_.empty()) {
      bool saveNow = false;
      int sec = 0;
      {
        std::lock_guard lk(streamMtx_);
        if (!candPending_ && sig_.Candidate(now) && now - lastCand_ >= 20 * 10'000'000LL) {
          candPending_ = true;
          candAt_ = now + 8 * 10'000'000LL;  // reactions come a few seconds later
          candSec_ = sig_.SecondOf(now);
          lastCand_ = now;
        }
        if (candPending_ && now >= candAt_) { candPending_ = false; saveNow = true; sec = candSec_; }
      }
      if (saveNow)
        SaveClip(std::min(28, (int)s_.bufferSeconds), L"Stream_moment", candDir_,
                 [this, sec](const std::wstring& path) { AddCandidate(path, sec); });
    }
    std::wstring tag;
    {
      std::lock_guard lk(streamMtx_);
      if (spPending_ && now >= spAt_) { spPending_ = false; tag = spTag_; }
    }
    if (!tag.empty()) SaveClip((int)std::min(st.clipSec, s_.bufferSeconds), L"Stream_" + tag);
  }
  int seconds = 0;
  std::wstring tag;
  {
    std::lock_guard lk(killMtx_);
    if (!pending_ || QpcNow() < saveAt_) return;
    if (ClipPlayerVisible()) { pending_ = false; return; }
    pending_ = false;
    // "multi-kills only": a lone kill with nothing else going on isn't clip-worthy
    if (s_.cs2.evMultiOnly && !s_.cs2.evKills && kills_ < 2 && others_ == 0) return;
    if (!s_.cs2.evKills && !s_.cs2.evMultiOnly && others_ == 0) return;
    seconds = int((saveAt_ - firstKill_) / 10'000'000) + (int)s_.cs2.preRollSec;
    seconds = std::min<int>({seconds, (int)s_.cs2.maxClipSec, (int)s_.bufferSeconds});
    std::wstring m = map_;
    if (m.rfind(L"de_", 0) == 0) m = m.substr(3);
    tag = L"CS2_" + (m.empty() ? L"" : m + L"_") + (kills_ ? std::to_wstring(kills_) + L"K" : lastTag_);
  }
  SaveClip(seconds, tag);
}

// how heavy the recorder itself is right now (CPU % of the whole PC, private memory), for Settings
static void ProcessLoad(double& cpuPct, double& ramMB) {
  static ULONGLONG lastWall = 0, lastCpu = 0;
  static double lastPct = 0;
  FILETIME c, e, k, u;
  ULONGLONG wall = GetTickCount64();
  if (GetProcessTimes(GetCurrentProcess(), &c, &e, &k, &u)) {
    const ULONGLONG cpu = ((ULONGLONG(k.dwHighDateTime) << 32 | k.dwLowDateTime) + (ULONGLONG(u.dwHighDateTime) << 32 | u.dwLowDateTime)) / 10000;  // ms
    if (lastWall && wall - lastWall >= 500) {
      SYSTEM_INFO si;
      GetSystemInfo(&si);
      lastPct = double(cpu - lastCpu) / double(wall - lastWall) / std::max<DWORD>(1, si.dwNumberOfProcessors) * 100.0;
    }
    if (!lastWall || wall - lastWall >= 500) { lastWall = wall; lastCpu = cpu; }
  }
  cpuPct = lastPct;
  PROCESS_MEMORY_COUNTERS_EX pm{};
  pm.cb = sizeof(pm);
  ramMB = GetProcessMemoryInfo(GetCurrentProcess(), reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&pm), sizeof(pm)) ? pm.PrivateUsage / 1048576.0 : 0;
}

// A small JPEG of the camera's view for the Settings page (asked for several times a second while it's open).
// When the webcam is recording it uses those frames; otherwise it opens the camera just for the preview.
std::string Recorder::CamPreviewJson(const std::wstring& deviceId) {
  std::vector<uint8_t> f;
  UINT w = 0, h = 0;
  std::string name, err;
  bool recording = false, camEnabled;
  {
    std::lock_guard lk(infoMtx_);  // pipe thread
    camEnabled = s_.webcam.enabled;
  }
  if (camEnabled && running_) {
    // the replay owns the camera: show its frames (never open the camera a second time, that could stop it recording)
    recording = true;
    name = cam_.Name();
    if (!(camOn_ && cam_.Running() && cam_.Peek(f, w, h)))
      err = camOn_ ? "" : cam_.Error();  // "" = still starting
  } else TheCamPreview().Get(deviceId, f, w, h, name, err);
  const std::string head = "\"name\":\"" + JsonEscape(Wide(name)) + "\",\"recording\":" + (recording ? "true" : "false");
  if (f.empty()) return "{\"ok\":false,\"error\":\"" + JsonEscape(Wide(err)) + "\"," + head + "}";
  static std::atomic<int> flip{0};  // a few files in turn, so the page never reads one that's being rewritten
  const std::wstring path = AppDataDir() + L"\\campreview-" + std::to_wstring(flip++ % 4) + L".jpg";
  if (!CamJpeg(f, w, h, path)) return "{\"ok\":false,\"error\":\"couldn't make the preview picture\"," + head + "}";
  return "{\"ok\":true,\"file\":\"" + JsonEscape(path) + "\",\"w\":" + std::to_string(w) + ",\"h\":" + std::to_string(h) + "," + head + "}";
}

std::string Recorder::Status() {
  std::wstring last;
  {
    std::lock_guard lk(clipMtx_);
    last = lastClip_;
  }
  std::lock_guard info(infoMtx_);  // pipe thread: settings / game / error strings
  std::ostringstream o;
  o << "{\"running\":" << (running_ ? "true" : "false") << ",\"mode\":\"" << JsonEscape(s_.recordMode)
    << "\",\"game\":\"" << JsonEscape(game_.exe) << "\",\"error\":\"" << JsonEscape(Wide(error_))
    << "\",\"encoder\":\"" << JsonEscape(Wide(enc_.Name())) << "\",\"width\":" << cap_.OutWidth()
    << ",\"height\":" << cap_.OutHeight() << ",\"fps\":" << s_.video.fps
    << ",\"bufferMB\":" << (buf_.Bytes() >> 20) << ",\"bufferSec\":" << int(buf_.Seconds())
    << ",\"dropped\":" << enc_.Dropped() << ",\"clipsSaved\":" << saved_.load() << ",\"outputDir\":\""
    << JsonEscape(outDir_) << "\",\"lastClip\":\"" << JsonEscape(last) << "\",\"hotkey\":\""
    << JsonEscape(s_.hotkey) << "\",\"markHotkey\":\"" << JsonEscape(s_.markHotkey)
    << "\",\"manualRecording\":" << (recw_.Active() ? "true" : "false")
    << ",\"manualSec\":" << (recw_.Active() ? int((QpcNow() - manualStart_) / 10'000'000) : 0)
    << ",\"recordHotkey\":\"" << JsonEscape(s_.recordHotkey) << "\"" << ",\"matchesSaved\":" << matchesSaved_.load() << ",\"matchRecording\":" << (mw_.Active() ? "true" : "false") << ",\"clipSeconds\":" << s_.clipSeconds << ",\"micMuted\":" << (micMuted_ ? "true" : "false") << ",\"bufferOnDisk\":" << (buf_.OnDisk() ? "true" : "false") << ",\"bufferDiskError\":\"" << JsonEscape(buf_.DiskError()) << "\""
    << ",\"cs2Seen\":" << gsi_.SecondsSinceMessage()
    << ",\"chatConnected\":" << (chat_.Connected() ? "true" : "false") << ",\"chatPerMin\":" << chat_.MessagesLastMinute()
    << ",\"chatChannel\":\"" << JsonEscape(Wide(chat_.Channel())) << "\",\"streamSession\":" << (sw_.Active() ? "true" : "false")
    << ",\"twitchLive\":" << (watcher_.Live() ? "true" : "false") << ",\"vodBusy\":" << (g_vod.Running() ? "true" : "false")
    << ",\"highlightsBusy\":" << (highlightsBusy_ ? "true" : "false") << ",\"highlightsMade\":" << highlightsMade_.load()
    << ",\"hevcDecode\":" << (CanDecodeHevc() ? "true" : "false") << ",\"codecAuto\":" << (hevcAuto_ ? "true" : "false")
    << ",\"webcam\":" << (camOn_ && cam_.Running() ? "true" : "false") << ",\"webcamName\":\"" << JsonEscape(Wide(cam_.Name()))
    << "\",\"webcamError\":\"" << JsonEscape(Wide(s_.webcam.enabled ? cam_.Error() : std::string())) << "\"" << [] {
      double cpu = 0, ram = 0;
      ProcessLoad(cpu, ram);
      char b[96];
      snprintf(b, sizeof(b), ",\"cpu\":%.2f,\"ramMB\":%.0f", cpu, ram);
      return std::string(b);
    }() << "}";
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

// If the recorder ever crashes: log where, save crash.dmp next to the log.
// After a crash, start a fresh recorder so clipping keeps working while you play (the app,
// which also restarts it, is usually closed then). Everything is prepared at startup so the
// crash handler only calls CreateProcess. A second crash within 2 minutes of a restart isn't
// restarted again, so a crash on startup can't loop.
static wchar_t g_restartCmd[MAX_PATH + 64];
static wchar_t g_restartStamp[MAX_PATH];
static void PrepareCrashRestart() {
  wchar_t exe[MAX_PATH]{};
  if (!GetModuleFileNameW(nullptr, exe, MAX_PATH)) return;
  swprintf_s(g_restartCmd, L"\"%s\" --after-crash %lu", exe, GetCurrentProcessId());
  wcsncpy_s(g_restartStamp, (AppDataDir() + L"\\crash_restart").c_str(), _TRUNCATE);
}
static void RestartAfterCrash() {
  if (!g_restartCmd[0] || !g_restartStamp[0]) return;
  WIN32_FILE_ATTRIBUTE_DATA fa{};
  FILETIME now;
  GetSystemTimeAsFileTime(&now);
  if (GetFileAttributesExW(g_restartStamp, GetFileExInfoStandard, &fa)) {
    const auto t = [](FILETIME f) { return (uint64_t(f.dwHighDateTime) << 32) | f.dwLowDateTime; };
    if (t(now) - t(fa.ftLastWriteTime) < 2ull * 60 * 10'000'000) {
      Log("Crashed again right after a restart: not restarting automatically");
      return;
    }
  }
  HANDLE f = CreateFileW(g_restartStamp, GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, 0, nullptr);
  if (f != INVALID_HANDLE_VALUE) CloseHandle(f);
  STARTUPINFOW si{sizeof(si)};
  PROCESS_INFORMATION pi{};
  if (CreateProcessW(nullptr, g_restartCmd, nullptr, nullptr, FALSE, DETACHED_PROCESS | CREATE_NO_WINDOW, nullptr, nullptr,
                     &si, &pi)) {
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    Log("Restarting the recorder after the crash");
  }
}

static LONG WINAPI OnCrash(EXCEPTION_POINTERS* ep) {
  HMODULE mod = nullptr;
  GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                     (LPCWSTR)ep->ExceptionRecord->ExceptionAddress, &mod);
  wchar_t modName[MAX_PATH] = L"?";
  if (mod) GetModuleFileNameW(mod, modName, MAX_PATH);
  Log("CRASH: code 0x%08X at %s+0x%llX", (unsigned)ep->ExceptionRecord->ExceptionCode, Utf8(modName).c_str(),
      (unsigned long long)((uintptr_t)ep->ExceptionRecord->ExceptionAddress - (uintptr_t)mod));
  std::wstring dmp = AppDataDir() + L"\\crash.dmp";
  HANDLE f = CreateFileW(dmp.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, 0, nullptr);
  if (f != INVALID_HANDLE_VALUE) {
    MINIDUMP_EXCEPTION_INFORMATION mi{GetCurrentThreadId(), ep, FALSE};
    MiniDumpWriteDump(GetCurrentProcess(), GetCurrentProcessId(), f, MiniDumpNormal, &mi, nullptr, nullptr);
    CloseHandle(f);
  }
  RestartAfterCrash();
  return EXCEPTION_EXECUTE_HANDLER;
}

// last resort: an exception escaped a thread. Log what it was and leave a dump, then exit.
static void OnTerminate() {
  std::string what = "no active exception";
  if (std::current_exception()) what = DescribeException();
  Log("CRASH: unhandled exception: %s", what.c_str());
  std::wstring dmp = AppDataDir() + L"\\crash.dmp";
  HANDLE f = CreateFileW(dmp.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, 0, nullptr);
  if (f != INVALID_HANDLE_VALUE) {
    MiniDumpWriteDump(GetCurrentProcess(), GetCurrentProcessId(), f, MiniDumpNormal, nullptr, nullptr, nullptr);
    CloseHandle(f);
  }
  RestartAfterCrash();
  ExitProcess(3);
}

// Studio launches this mode over private inherited streams. It starts no capture devices,
// tray, hooks, or recorder control pipe.
static int RunStudioExportWorker() {
  winrt::init_apartment(winrt::apartment_type::multi_threaded);
  if (FAILED(MFStartup(MF_VERSION))) return 1;
  {
    Exporter exporter;
    std::string command;
    while (std::getline(std::cin, command)) {
      std::string reply;
      try {
        if (command.rfind("export\t", 0) == 0) reply = exporter.Start(command.substr(7));
        else if (command == "export_status") reply = exporter.Status();
        else if (command == "export_cancel") {
          exporter.Cancel();
          reply = "{\"ok\":true}";
        } else reply = "{\"ok\":false,\"error\":\"Unknown Studio export command\"}";
      } catch (...) {
        reply = "{\"ok\":false,\"error\":\"" + JsonEscape(Wide(DescribeException())) + "\"}";
      }
      if (!(std::cout << reply << std::endl)) break;
    }
  }
  MFShutdown();
  return 0;
}

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR args, int) {
  if (std::wstring_view(args) == L"--studio-export-worker") return RunStudioExportWorker();
  std::set_terminate(OnTerminate);
  // started by a crashed recorder: wait for it to be gone (it still holds the single-instance mutex)
  if (std::wstring_view(args).rfind(L"--after-crash ", 0) == 0) {
    if (HANDLE old = OpenProcess(SYNCHRONIZE, FALSE, wcstoul(args + 14, nullptr, 10))) {
      WaitForSingleObject(old, 20000);
      CloseHandle(old);
    }
  }
  HANDLE single = CreateMutexW(nullptr, TRUE, L"Local\\EZGGGameClipperRecorder");
  if (GetLastError() == ERROR_ALREADY_EXISTS) return 0;

  winrt::init_apartment(winrt::apartment_type::multi_threaded);
  SetUnhandledExceptionFilter(OnCrash);
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  MFStartup(MF_VERSION);
  // keep the previous log (useful after a crash), start a fresh one
  MoveFileExW((AppDataDir() + L"\\recorder.log").c_str(), (AppDataDir() + L"\\recorder.prev.log").c_str(), MOVEFILE_REPLACE_EXISTING);
  DeleteFileW((AppDataDir() + L"\\user_quit").c_str());
  LogInit(AppDataDir() + L"\\recorder.log");
  PrepareCrashRestart();
  StartAudioDeviceWatcher();
  g_toast.Start();
  Log("EZGG Game Clipper recorder starting");

  const DWORD mainThread = GetCurrentThreadId();
  Recorder rec;
  rec.Start();
  // webcam files saved before the header fix: repair them once, quietly, in the background
  std::thread([dir = rec.OutDir()] {
    Sleep(5000);
    try { ClipWriter::RepairOldWebcamFiles(dir); } catch (...) {}
    try { PruneCaches(); } catch (...) {}
  }).detach();

  PipeServer pipe;
  pipe.Start([&](const std::string& cmd) -> std::string {
    if (cmd == "status") return rec.Status();
    if (cmd.rfind("clip_player\t", 0) == 0) {
      const char* start = cmd.c_str() + sizeof("clip_player\t") - 1;
      char* end = nullptr;
      const auto handle = std::strtoull(start, &end, 10);
      if (end == start || *end || handle > UINTPTR_MAX)
        return "{\"ok\":false,\"error\":\"invalid player window\"}";
      rec.SetClipPlayer(reinterpret_cast<HWND>(static_cast<uintptr_t>(handle)));
      return "{\"ok\":true}";
    }
    if (cmd == "devices") return ListAudioDevicesJson();
    if (cmd == "monitors") return ListMonitorsJson();
    if (cmd == "encoders") return ListEncodersJson();
    if (cmd == "cameras") return ListCamerasJson();
    if (cmd.rfind("campreview", 0) == 0) return rec.CamPreviewJson(cmd.size() > 11 ? Wide(cmd.substr(11)) : L"");
    if (cmd == "record") {
      const double stuck = double(QpcNow() - g_loopBeat.load()) / 1e7;
      if (stuck > 3) Log("Record asked for, but the main loop has been busy for %.0f s", stuck);
      PostThreadMessageW(mainThread, WM_APP_RECORD, 0, 0);
      return "{\"ok\":true}";
    }
    if (cmd == "cancel_analysis") { CancelAudioAnalysis(); return "{\"ok\":true}"; }
    if (cmd.rfind("mic_preview\t", 0) == 0) return MicPreviewRequest(Wide(cmd.substr(12)));
    if (cmd.rfind("peaks\t", 0) == 0) return PeaksRequest(Wide(cmd.substr(6)));
    if (cmd.rfind("spectrum\t", 0) == 0) return SpectrumRequest(Wide(cmd.substr(9)));
    if (cmd.rfind("transcribe\t", 0) == 0) return TranscribeRequest(cmd.substr(11));
    if (cmd.rfind("thumb\t", 0) == 0) return ThumbnailRequest(Wide(cmd.substr(6)));
    if (cmd == "storage") return StorageJson(ResolveOutputDir(LoadSettings()));
    if (cmd.rfind("meter", 0) == 0) return g_meter.Poll(cmd.size() > 6 ? Wide(cmd.substr(6)) : L"");
    if (cmd.rfind("export\t", 0) == 0) return g_export.Start(cmd.substr(7));
    if (cmd == "export_status") return g_export.Status();
    if (cmd.rfind("scan\t", 0) == 0) return ScanStart(cmd.substr(5), rec.OutDir());
    if (cmd == "scan_status") return ScanStatus();
    if (cmd.rfind("vod\t", 0) == 0) return g_vod.Start(rec.VodParams(cmd.substr(4)));
    if (cmd == "vod_status") return g_vod.Status();
    if (cmd == "vod_cancel") { g_vod.Cancel(); return "{\"ok\":true}"; }
    if (cmd == "scan_cancel") { g_scan.cancel = true; return "{\"ok\":true}"; }
    if (cmd == "export_cancel") { g_export.Cancel(); return "{\"ok\":true}"; }
    if (cmd == "mark") { PostThreadMessageW(mainThread, WM_APP_MARK, 0, 0); return "{\"ok\":true}"; }
    if (cmd == "save") { PostThreadMessageW(mainThread, WM_APP_SAVE, 0, 0); return "{\"ok\":true}"; }
    if (cmd == "reload") { PostThreadMessageW(mainThread, WM_APP_RELOAD, 0, 0); return "{\"ok\":true}"; }
    if (cmd == "quit") { PostThreadMessageW(mainThread, WM_QUIT, 0, 0); return "{\"ok\":true}"; }
    if (cmd.rfind("trim\t", 0) == 0) return rec.Trim(cmd);
    return "{\"ok\":false,\"error\":\"unknown command\"}";
  });

  // tray icon: double-click opens the app, right-click for the menu
  Tray tray;
  auto openUi = [] {
    wchar_t self[MAX_PATH];
    GetModuleFileNameW(nullptr, self, MAX_PATH);
    std::wstring dir = self;
    dir = dir.substr(0, dir.find_last_of(L"\\") + 1);
    for (const wchar_t* name : {L"EZGG Game Clipper.exe", L"ezgg-clipper.exe"}) {
      std::wstring p = dir + name;
      if (GetFileAttributesW(p.c_str()) != INVALID_FILE_ATTRIBUTES) {
        ShellExecuteW(nullptr, L"open", p.c_str(), nullptr, dir.c_str(), SW_SHOWNORMAL);
        return;
      }
    }
    Log("Tray: app exe not found next to the recorder");
  };
  tray.Create({openUi, [&] { PostThreadMessageW(mainThread, WM_APP_SAVE, 0, 0); },
               [&] { ShellExecuteW(nullptr, L"open", rec.OutDir().c_str(), nullptr, nullptr, SW_SHOWNORMAL); },
               [&] {
                 if (FILE* f = _wfopen((AppDataDir() + L"\\user_quit").c_str(), L"wb")) fclose(f);
                 PostThreadMessageW(mainThread, WM_QUIT, 0, 0);
               }});

  unsigned rmods = 0, rvk = 0;
  auto regRecordKey = [&] {
    UnregisterHotKey(nullptr, kRecordHotkeyId);
    if (ParseHotkey(LoadSettings().recordHotkey, rmods, rvk)) RegisterHotKey(nullptr, kRecordHotkeyId, rmods, rvk);
  };
  regRecordKey();

  bool run = true;
  bool reloadPending = false;  // settings changed during a recording
  while (run) {
    MsgWaitForMultipleObjects(0, nullptr, FALSE, 100, QS_ALLINPUT);
    g_loopBeat = QpcNow();
    MSG m;
    while (PeekMessageW(&m, nullptr, 0, 0, PM_REMOVE)) {
      if (m.hwnd) {  // tray window
        TranslateMessage(&m);
        DispatchMessageW(&m);
        continue;
      }
      if (m.message == WM_QUIT) run = false;
      else if (m.message == WM_HOTKEY && m.wParam == kHotkeyId) rec.SaveClip(rec.ClipSeconds(), L"");
      else if (m.message == WM_HOTKEY && m.wParam == kMarkHotkeyId) rec.Mark();
      else if (m.message == WM_HOTKEY && m.wParam == kMuteHotkeyId) rec.ToggleMute();
      else if (m.message == WM_APP_MARK) rec.Mark();
      else if ((m.message == WM_HOTKEY && m.wParam == kRecordHotkeyId) || m.message == WM_APP_RECORD) rec.ToggleRecord();
      else if (m.message == WM_APP_SAVE) rec.SaveClip(rec.ClipSeconds(), L"");
      else if (m.message == WM_APP_RELOAD) {
        // restarting the capture would end a recording in progress: hold the new settings until it stops
        if (rec.Recording()) {
          if (!reloadPending) Log("Settings saved; they apply when the recording stops");
          reloadPending = true;
        } else {
          reloadPending = false;
          Log("Reloading settings");
          rec.Stop();
          rec.Start();
          regRecordKey();
        }
      }
    }
    if (reloadPending && !rec.Recording()) {  // the recording ended: now apply the settings saved during it
      reloadPending = false;
      PostThreadMessageW(GetCurrentThreadId(), WM_APP_RELOAD, 0, 0);
    }
    rec.Tick();
    {
      std::wstring g = rec.Game();
      if (g.size() > 4) g = g.substr(0, g.size() - 4);
      tray.SetState(rec.IsRecording(), rec.IsRecording() ? L"EZGG Clipper - recording" + (g.empty() ? L"" : L" " + g)
                                       : rec.Mode() == L"off" ? L"EZGG Clipper - recording off"
                                                              : L"EZGG Clipper - waiting for a game");
    }
  }
  tray.Destroy();

  pipe.Stop();
  rec.Stop();
  g_scan.cancel = true;
  if (g_scan.th.joinable()) g_scan.th.join();
  g_vod.Join();
  g_meter.Stop();
  g_toast.Stop();
  MFShutdown();
  if (single) CloseHandle(single);
  return 0;
}
