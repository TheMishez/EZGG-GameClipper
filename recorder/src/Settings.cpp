#include "Common.h"
#include "Settings.h"

#include <shlobj.h>
#include <algorithm>
#include <cwctype>
#include <fstream>
#include <sstream>
#include <winrt/Windows.Data.Json.h>
#include "JsonUtil.h"
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Collections.h>

using namespace winrt::Windows::Data::Json;

static std::wstring KnownFolder(REFKNOWNFOLDERID id) {
  PWSTR p = nullptr;
  std::wstring out;
  if (SUCCEEDED(SHGetKnownFolderPath(id, KF_FLAG_CREATE, nullptr, &p))) out = p;
  CoTaskMemFree(p);
  return out;
}

std::wstring AppDataDir() {
  std::wstring dir = KnownFolder(FOLDERID_RoamingAppData) + L"\\EZGGClipper";
  CreateDirectoryW(dir.c_str(), nullptr);
  return dir;
}

std::wstring SettingsPath() { return AppDataDir() + L"\\settings.json"; }

std::wstring ResolveOutputDir(const Settings& s) {
  std::wstring dir = s.outputDir.empty() ? KnownFolder(FOLDERID_Videos) + L"\\EZGG Clips" : s.outputDir;
  SHCreateDirectoryExW(nullptr, dir.c_str(), nullptr);
  return dir;
}

static JsonObject Obj(JsonObject const& o, const wchar_t* k) {
  if (o && o.HasKey(k) && o.GetNamedValue(k).ValueType() == JsonValueType::Object) return o.GetNamedObject(k);
  return nullptr;
}
static uint32_t Num(JsonObject const& o, const wchar_t* k, uint32_t d, uint32_t lo, uint32_t hi) {
  if (o && o.HasKey(k)) {
    auto v = o.GetNamedValue(k);
    if (v.ValueType() == JsonValueType::Number) {
      double x = v.GetNumber();
      if (x < lo) x = lo;
      if (x > hi) x = hi;
      return static_cast<uint32_t>(x);
    }
  }
  return d;
}
static bool Bool(JsonObject const& o, const wchar_t* k, bool d) {
  if (o && o.HasKey(k)) {
    auto v = o.GetNamedValue(k);
    if (v.ValueType() == JsonValueType::Boolean) return v.GetBoolean();
  }
  return d;
}
static std::wstring Str(JsonObject const& o, const wchar_t* k, const std::wstring& d) {
  if (o && o.HasKey(k)) {
    auto v = o.GetNamedValue(k);
    if (v.ValueType() == JsonValueType::String) return std::wstring(v.GetString());
  }
  return d;
}

Settings LoadSettings() {
  Settings s;
  std::ifstream f(SettingsPath(), std::ios::binary);
  if (!f) return s;
  std::stringstream ss;
  ss << f.rdbuf();
  std::string text = ss.str();
  if (text.size() >= 3 && (unsigned char)text[0] == 0xEF) text = text.substr(3);  // BOM

  JsonObject root{nullptr};
  if (!JsonObject::TryParse(winrt::to_hstring(text), root)) {
    Log("settings.json is invalid, using defaults");
    return s;
  }

  s.hotkey = Str(root, L"hotkey", s.hotkey);
  s.markHotkey = Str(root, L"markHotkey", s.markHotkey);
  s.recordHotkey = Str(root, L"recordHotkey", s.recordHotkey);
  s.muteHotkey = Str(root, L"muteHotkey", s.muteHotkey);
  s.pttKey = Str(root, L"pttKey", s.pttKey);
  s.bufferSeconds = Num(root, L"bufferSeconds", s.bufferSeconds, 5, 600);
  s.clipSeconds = Num(root, L"clipSeconds", s.clipSeconds, 5, 600);
  s.clipSeconds = std::min(s.clipSeconds, s.bufferSeconds);
  s.maxBufferMB = Num(root, L"maxBufferMB", s.maxBufferMB, 128, 16384);
  s.replayStorage = Str(root, L"replayStorage", s.replayStorage) == L"disk" ? L"disk" : L"ram";
  s.replayDiskDir = Str(root, L"replayDiskDir", s.replayDiskDir);
  s.outputDir = Str(root, L"outputDir", s.outputDir);
  s.saveSound = Bool(root, L"saveSound", s.saveSound);
  s.recordInputs = Bool(root, L"recordInputs", s.recordInputs);
  s.recordMode = Str(root, L"recordMode", s.recordMode);
  s.captureTarget = Str(root, L"captureTarget", s.captureTarget);
  s.extraGames = Str(root, L"extraGames", s.extraGames);
  s.detectFullscreen = Bool(root, L"detectFullscreen", s.detectFullscreen);
  s.notGames = Str(root, L"notGames", s.notGames);

  if (auto v = Obj(root, L"video")) {
    auto& o = s.video;
    o.codec = Str(v, L"codec", o.codec);
    o.codecChosen = Bool(v, L"codecChosen", o.codecChosen);
    o.encoder = Str(v, L"encoder", o.encoder);
    o.rateControl = Str(v, L"rateControl", o.rateControl);
    o.bitrateKbps = Num(v, L"bitrateKbps", o.bitrateKbps, 1000, 300000);
    o.maxBitrateKbps = Num(v, L"maxBitrateKbps", o.maxBitrateKbps, 1000, 400000);
    o.maxBitrateKbps = std::max(o.maxBitrateKbps, o.bitrateKbps);
    o.quality = Num(v, L"quality", o.quality, 0, 100);
    o.speedQuality = Num(v, L"speedQuality", o.speedQuality, 0, 100);
    o.fps = Num(v, L"fps", o.fps, 10, 240);
    o.outputHeight = Num(v, L"outputHeight", o.outputHeight, 0, 4320);
    o.keyframeSec = Num(v, L"keyframeSec", o.keyframeSec, 1, 10);
    o.monitor = Num(v, L"monitor", o.monitor, 0, 16);
    o.captureCursor = Bool(v, L"captureCursor", o.captureCursor);
    o.gpuPriority = Num(v, L"gpuPriority", o.gpuPriority, 0, 7);
  }
  if (auto a = Obj(root, L"audio")) {
    s.audio.desktop = Bool(a, L"desktop", s.audio.desktop);
    s.audio.mic = Bool(a, L"mic", s.audio.mic);
    s.audio.outputDevice = Str(a, L"outputDevice", s.audio.outputDevice);
    s.audio.inputDevice = Str(a, L"inputDevice", s.audio.inputDevice);
    s.audio.micMode = Str(a, L"micMode", s.audio.micMode);
    s.audio.desktopVolume = Num(a, L"desktopVolume", s.audio.desktopVolume, 0, 200);
    s.audio.micVolume = Num(a, L"micVolume", s.audio.micVolume, 0, 200);
    s.audio.micMono = Bool(a, L"micMono", s.audio.micMono);
    s.audio.pushToTalk = Bool(a, L"pushToTalk", s.audio.pushToTalk);
    s.audio.gameAudioSource = Str(a, L"gameAudioSource", s.audio.gameAudioSource);
    s.audio.excludeApp = Str(a, L"excludeApp", s.audio.excludeApp);
    s.audio.discord = Bool(a, L"discord", s.audio.discord);
    s.audio.discordVolume = Num(a, L"discordVolume", s.audio.discordVolume, 0, 200);
    if (a.HasKey(L"extraOutputs") && a.GetNamedValue(L"extraOutputs").ValueType() == JsonValueType::Array) {
      for (auto v : a.GetNamedArray(L"extraOutputs")) {
        if (v.ValueType() != JsonValueType::Object || s.audio.extraOutputs.size() >= 4) continue;
        auto o = JsonAsObject(v);  // (GetObject clashes with a windows.h macro)
        ExtraOutput e;
        e.id = Str(o, L"id", L"");
        e.volume = Num(o, L"volume", 100, 0, 200);
        if (!e.id.empty()) s.audio.extraOutputs.push_back(e);
      }
    }
    uint32_t k = Num(a, L"bitrateKbps", s.audio.bitrateKbps, 96, 192);
    // Windows AAC encoder only accepts these
    s.audio.bitrateKbps = k >= 176 ? 192 : k >= 144 ? 160 : k >= 112 ? 128 : 96;
  }
  s.deadlockAutoClip = Bool(root, L"deadlockAutoClip", s.deadlockAutoClip);
  if (auto c = Obj(root, L"cs2")) {
    s.cs2.autoClipKills = Bool(c, L"autoClipKills", s.cs2.autoClipKills);
    s.cs2.port = Num(c, L"port", s.cs2.port, 1024, 65535);
    s.cs2.secondsAfterKill = Num(c, L"secondsAfterKill", s.cs2.secondsAfterKill, 1, 15);
    s.cs2.preRollSec = Num(c, L"preRollSec", s.cs2.preRollSec, 2, 60);
    s.cs2.maxClipSec = Num(c, L"maxClipSec", s.cs2.maxClipSec, 10, 600);
    s.cs2.recordMatches = Bool(c, L"recordMatches", s.cs2.recordMatches);
    s.cs2.matchCasual = Bool(c, L"matchCasual", s.cs2.matchCasual);
    if (auto e = Obj(c, L"events")) {
      s.cs2.evKills = Bool(e, L"kills", s.cs2.evKills);
      s.cs2.evMultiOnly = Bool(e, L"multiOnly", s.cs2.evMultiOnly);
      s.cs2.evDeaths = Bool(e, L"deaths", s.cs2.evDeaths);
      s.cs2.evMvps = Bool(e, L"mvps", s.cs2.evMvps);
      s.cs2.evPlants = Bool(e, L"plants", s.cs2.evPlants);
      s.cs2.evDefuses = Bool(e, L"defuses", s.cs2.evDefuses);
      s.cs2.evRoundWins = Bool(e, L"roundWins", s.cs2.evRoundWins);
    }
  }
  if (auto n = Obj(root, L"notify")) {
    s.notify.clipSaved = Bool(n, L"clipSaved", s.notify.clipSaved);
    s.notify.recordingStarted = Bool(n, L"recordingStarted", s.notify.recordingStarted);
    s.notify.marks = Bool(n, L"marks", s.notify.marks);
    s.notify.overFullscreen = Bool(n, L"overFullscreen", s.notify.overFullscreen);
    s.notify.position = Str(n, L"position", s.notify.position);
  }
  if (auto so = Obj(root, L"sounds")) {
    s.sounds.volume = Num(so, L"volume", s.sounds.volume, 0, 100);
    s.sounds.clipSaved = Bool(so, L"clipSaved", s.saveSound);
    s.sounds.recording = Bool(so, L"recording", s.sounds.recording);
    s.sounds.marks = Bool(so, L"marks", s.sounds.marks);
    s.sounds.mute = Bool(so, L"mute", s.sounds.mute);
  } else {
    s.sounds.clipSaved = s.saveSound;  // older settings files
  }
  if (auto w = Obj(root, L"webcam")) {
    s.webcam.enabled = Bool(w, L"enabled", s.webcam.enabled);
    s.webcam.device = Str(w, L"device", s.webcam.device);
    s.webcam.height = Num(w, L"height", s.webcam.height, 240, 1080);
    s.webcam.fps = Num(w, L"fps", s.webcam.fps, 15, 60);
  }
  if (auto st = Obj(root, L"streamer")) {
    auto& t = s.streamer;
    t.enabled = Bool(st, L"enabled", t.enabled);
    // Existing streamer-mode users were previously connected before capture started.
    // Preserve that behaviour when upgrading a settings file that has no explicit value.
    t.keepConnectedWhenIdle = Bool(st, L"keepConnectedWhenIdle", t.enabled);
    t.channel = Str(st, L"channel", t.channel);
    t.liveClips = Bool(st, L"liveClips", t.liveClips);
    t.command = Str(st, L"command", t.command);
    t.commandWho = Str(st, L"commandWho", t.commandWho);
    t.chatSpikes = Bool(st, L"chatSpikes", t.chatSpikes);
    t.hypeWords = Bool(st, L"hypeWords", t.hypeWords);
    t.words = Str(st, L"words", t.words);
    t.chatSens = Num(st, L"chatSens", t.chatSens, 1, 3);
    t.micSpikes = Bool(st, L"micSpikes", t.micSpikes);
    t.micSens = Num(st, L"micSens", t.micSens, 1, 3);
    t.cooldownSec = Num(st, L"cooldownSec", t.cooldownSec, 5, 600);
    t.delaySec = Num(st, L"delaySec", t.delaySec, 0, 20);
    t.clipSec = Num(st, L"clipSec", t.clipSec, 10, 120);
    t.highlights = Bool(st, L"highlights", t.highlights);
    t.highlightMode = Str(st, L"highlightMode", t.highlightMode);
    if (t.highlightMode != L"full" && t.highlightMode != L"vod") t.highlightMode = L"smart";
    t.vodQuality = Str(st, L"vodQuality", t.vodQuality) == L"720p" ? L"720p" : L"source";
    t.highlightCount = Num(st, L"highlightCount", t.highlightCount, 1, 50);
    t.keepRecording = Bool(st, L"keepRecording", t.keepRecording);
  }
  if (auto st = Obj(root, L"storage")) {
    s.storage.limitGB = Num(st, L"limitGB", s.storage.limitGB, 0, 100000);
    s.storage.deleteAfterDays = Num(st, L"deleteAfterDays", s.storage.deleteAfterDays, 0, 3650);
  }
  return s;
}

bool ParseHotkey(const std::wstring& text, unsigned& mods, unsigned& vk) {
  mods = MOD_NOREPEAT;
  vk = 0;
  std::wstringstream ss(text);
  std::wstring part;
  while (std::getline(ss, part, L'+')) {
    part.erase(0, part.find_first_not_of(L' '));
    part.erase(part.find_last_not_of(L' ') + 1);
    std::transform(part.begin(), part.end(), part.begin(), ::towupper);
    if (part == L"CTRL" || part == L"CONTROL") mods |= MOD_CONTROL;
    else if (part == L"ALT") mods |= MOD_ALT;
    else if (part == L"SHIFT") mods |= MOD_SHIFT;
    else if (part == L"WIN" || part == L"META") mods |= MOD_WIN;
    else if (part.size() >= 2 && part[0] == L'F' && iswdigit(part[1])) {
      int n = _wtoi(part.c_str() + 1);
      if (n >= 1 && n <= 24) vk = VK_F1 + n - 1;
    } else if (part.size() == 1 && (iswalnum(part[0]))) vk = part[0];
    else if (part == L"PRINTSCREEN" || part == L"PRTSC") vk = VK_SNAPSHOT;
    else if (part == L"INSERT") vk = VK_INSERT;
    else if (part == L"HOME") vk = VK_HOME;
    else if (part == L"END") vk = VK_END;
    else if (part == L"PAGEUP") vk = VK_PRIOR;
    else if (part == L"PAGEDOWN") vk = VK_NEXT;
    else if (part == L"PAUSE") vk = VK_PAUSE;
    else if (part == L"SCROLLLOCK") vk = VK_SCROLL;
    else if (part == L"MOUSE4") vk = VK_XBUTTON1;  // push-to-talk only (hotkeys can't use mouse)
    else if (part == L"MOUSE5") vk = VK_XBUTTON2;
    else if (part == L"SPACE") vk = VK_SPACE;
    else if (part == L"TAB") vk = VK_TAB;
    else if (part == L"CAPSLOCK") vk = VK_CAPITAL;
    else if (part == L"BACKQUOTE") vk = VK_OEM_3;
    else if (part == L"DELETE") vk = VK_DELETE;
    else if (part == L"ARROWLEFT" || part == L"LEFT") vk = VK_LEFT;
    else if (part == L"ARROWRIGHT" || part == L"RIGHT") vk = VK_RIGHT;
    else if (part == L"ARROWUP" || part == L"UP") vk = VK_UP;
    else if (part == L"ARROWDOWN" || part == L"DOWN") vk = VK_DOWN;
    else if (part == L"ENTER") vk = VK_RETURN;
    else if (part == L"MINUS") vk = VK_OEM_MINUS;
    else if (part == L"EQUAL") vk = VK_OEM_PLUS;
    else if (part == L"BRACKETLEFT") vk = VK_OEM_4;
    else if (part == L"BRACKETRIGHT") vk = VK_OEM_6;
    else if (part == L"BACKSLASH") vk = VK_OEM_5;
    else if (part == L"SEMICOLON") vk = VK_OEM_1;
    else if (part == L"QUOTE") vk = VK_OEM_7;
    else if (part == L"COMMA") vk = VK_OEM_COMMA;
    else if (part == L"PERIOD") vk = VK_OEM_PERIOD;
    else if (part == L"SLASH") vk = VK_OEM_2;
    else if (part.rfind(L"NUM", 0) == 0 && part.size() == 4 && iswdigit(part[3])) vk = VK_NUMPAD0 + (part[3] - L'0');
  }
  return vk != 0;
}
