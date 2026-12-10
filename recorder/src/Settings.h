#pragma once
#include <cstdint>
#include <string>
#include <vector>

// Mirrors %APPDATA%\EZGGClipper\settings.json (written by the EZGG Game Clipper app).
// Every field has a safe default so the recorder also runs with no file.

struct VideoSettings {
  std::wstring codec = L"hevc";        // h264 | hevc
  bool codecChosen = false;            // the user picked the codec themselves (else HEVC only if this PC can play it)
  std::wstring encoder = L"auto";      // auto | nvidia | amd | intel
  std::wstring rateControl = L"vbr";   // cbr | vbr | quality
  uint32_t bitrateKbps = 45000;        // target (cbr/vbr)
  uint32_t maxBitrateKbps = 60000;     // peak (vbr)
  uint32_t quality = 70;               // 0-100 (quality mode)
  uint32_t speedQuality = 50;          // 0 = fastest, 100 = best (encoder preset)
  uint32_t fps = 60;
  uint32_t outputHeight = 0;           // 0 = native resolution
  uint32_t keyframeSec = 1;
  uint32_t monitor = 0;                // 0 = primary
  bool captureCursor = false;
  uint32_t gpuPriority = 7;            // 0 = the game's GPU work goes first, 7 = capture goes first (smoothest recording)
};

struct ExtraOutput {
  std::wstring id;        // output device endpoint id (recorded via loopback)
  uint32_t volume = 100;  // percent, 0-200
};

struct AudioSettings {
  bool desktop = true;   // track 1: game / system audio
  bool mic = true;       // track 2: microphone (separate track)
  uint32_t bitrateKbps = 160;
  std::wstring outputDevice;  // endpoint id to record from; empty = Windows default
  std::wstring inputDevice;   // mic endpoint id; empty = Windows default
  std::wstring micMode = L"mix";  // mix = mic mixed into game audio (plays everywhere) | separate = own track
  uint32_t desktopVolume = 100;   // percent, 0-200
  uint32_t micVolume = 100;
  bool micMono = false;      // average L+R (fixes mics that only fill one side)
  bool pushToTalk = false;   // mic only records while pttKey is held
  // per-app audio (Windows 10 2004+)
  std::wstring gameAudioSource = L"all";     // all = whole output device | game = only the game | exclude = all but one app
  std::wstring excludeApp = L"spotify.exe";  // used by "exclude"
  bool discord = true;                       // with "game": mix Discord voice in too
  uint32_t discordVolume = 100;
  std::vector<ExtraOutput> extraOutputs;     // more output devices mixed in (e.g. GoXLR Chat / Music), max 4
};

struct Cs2Settings {
  bool autoClipKills = true;      // master switch for CS2 auto-clips
  uint32_t port = 37123;
  uint32_t secondsAfterKill = 3;  // keep recording this long after the last event
  uint32_t preRollSec = 8;        // seconds before the first event
  uint32_t maxClipSec = 60;
  bool recordMatches = false;     // whole competitive/premier/wingman matches to disk (opt-in)
  bool matchCasual = false;       // also record casual / deathmatch / other modes
  // which events start a clip
  bool evKills = true, evMultiOnly = false, evDeaths = false, evMvps = false, evPlants = false,
       evDefuses = true, evRoundWins = false;
};

struct NotifySettings {
  bool clipSaved = true;         // small in-game notice (borderless/windowed games)
  bool recordingStarted = true;
  bool marks = true;
  bool overFullscreen = false;  // also show notices over fullscreen games (can make them hitch for a moment)
  std::wstring position = L"top-right";  // top-left | top-right | bottom-left | bottom-right
};

struct SoundSettings {
  uint32_t volume = 60;  // percent
  bool clipSaved = true, recording = true, marks = true, mute = true;
};

struct StorageSettings {
  uint32_t limitGB = 0;          // 0 = no limit; oldest unstarred clips go first
  uint32_t deleteAfterDays = 0;  // 0 = never
};

struct WebcamSettings {
  bool enabled = false;      // record the webcam next to every clip (off by default: privacy + camera light)
  std::wstring device;       // symbolic link; empty = first camera
  uint32_t height = 720;     // 480 | 720 | 1080
  uint32_t fps = 30;
};

// Streaming: clips from Twitch chat and your voice while you stream, and the best moments of the whole stream after
struct StreamerSettings {
  bool enabled = false;
  bool keepConnectedWhenIdle = false;   // keep Twitch chat/VOD watcher connected while capture is inactive
  std::wstring channel;                 // Twitch channel name (chat is read anonymously, no login)
  bool liveClips = true;                // clip while streaming
  std::wstring command = L"!clip";      // chat command
  std::wstring commandWho = L"everyone";  // everyone | subs | vips | mods
  bool chatSpikes = true;               // chat suddenly gets busy
  bool hypeWords = true;                // lots of hype words in a few seconds
  std::wstring words = L"W,LUL,LOL,LMAO,KEKW,OMEGALUL,POG,POGGERS,POGCHAMP,CLIP,CLIP IT,HOLY,WTF,NO WAY,INSANE";
  uint32_t chatSens = 2;                // 1 low .. 3 high
  bool micSpikes = false;               // you shout or laugh
  uint32_t micSens = 2;
  uint32_t cooldownSec = 30;
  uint32_t delaySec = 6;                // keep recording this long after the trigger (reactions)
  uint32_t clipSec = 30;
  bool highlights = true;               // best moments of the stream, saved when you stop
  std::wstring highlightMode = L"smart";  // smart = save candidate moments as they happen (little disk) | full = record the whole session | vod = from the Twitch VOD after the stream
  std::wstring vodQuality = L"source";   // vod mode: source | 720p
  uint32_t highlightCount = 10;
  bool keepRecording = false;           // keep the full session file after highlights are made
};

struct Settings {
  std::wstring hotkey = L"Alt+F10";   // save clip
  std::wstring markHotkey = L"F7";    // drop a mark on the timeline
  std::wstring recordHotkey = L"F9";  // start/stop a full recording of anything
  std::wstring muteHotkey;            // toggle mic in recordings (not in Discord)
  std::wstring pttKey;                // push-to-talk key for the recording (keyboard or Mouse4/Mouse5)
  uint32_t bufferSeconds = 60;
  uint32_t clipSeconds = 30;
  uint32_t maxBufferMB = 2048;
  std::wstring replayStorage = L"ram";  // "ram" (default) or "disk": keep the replay buffer on an SSD instead
  std::wstring replayDiskDir;           // folder for the disk buffer (empty = a hidden folder next to your clips)
  std::wstring outputDir;  // empty = Videos\EZGG Clips
  bool saveSound = true;
  bool recordInputs = true;  // keys + mouse for the input overlay (game keys only)
  std::wstring recordMode = L"games";      // games = only while a game runs | always | off
  std::wstring captureTarget = L"monitor"; // monitor | game (game window only)
  std::wstring extraGames;                 // comma-separated exe names, e.g. "mygame.exe, other.exe"
  bool detectFullscreen = true;            // treat any fullscreen app as a game
  std::wstring notGames;                   // comma-separated exe names the user said are never games
  VideoSettings video;
  AudioSettings audio;
  Cs2Settings cs2;
  bool deadlockAutoClip = false;
  NotifySettings notify;
  StorageSettings storage;
  SoundSettings sounds;
  WebcamSettings webcam;
  StreamerSettings streamer;
};

std::wstring AppDataDir();
std::wstring SettingsPath();
Settings LoadSettings();
std::wstring ResolveOutputDir(const Settings& s);
bool ParseHotkey(const std::wstring& text, unsigned& mods, unsigned& vk);
