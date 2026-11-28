#pragma once
#include <cstdint>
#include <string>

// Mirrors %APPDATA%\EZGGClipper\settings.json (written by the EZGG Game Clipper app).
// Every field has a safe default so the recorder also runs with no file.

struct VideoSettings {
  std::wstring codec = L"hevc";        // h264 | hevc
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
};

struct AudioSettings {
  bool desktop = true;   // track 1: game / system audio
  bool mic = false;      // track 2: microphone (separate track)
  uint32_t bitrateKbps = 160;
};

struct Cs2Settings {
  bool autoClipKills = true;
  uint32_t port = 37123;
  uint32_t secondsAfterKill = 3;  // keep recording this long after the last kill
  uint32_t preRollSec = 8;        // seconds before the first kill
  uint32_t maxClipSec = 60;
};

struct Settings {
  std::wstring hotkey = L"Alt+F10";
  uint32_t bufferSeconds = 60;
  uint32_t clipSeconds = 30;
  uint32_t maxBufferMB = 2048;
  std::wstring outputDir;  // empty = Videos\EZGG Clips
  bool saveSound = true;
  VideoSettings video;
  AudioSettings audio;
  Cs2Settings cs2;
};

std::wstring AppDataDir();
std::wstring SettingsPath();
Settings LoadSettings();
std::wstring ResolveOutputDir(const Settings& s);
bool ParseHotkey(const std::wstring& text, unsigned& mods, unsigned& vk);
