#pragma once
#include "Common.h"

// Small always-on-top notice ("Clip saved") drawn by the recorder itself.
// It's a normal click-through window, not an injected overlay, so it is
// anti-cheat safe. Visible over windowed games; over fullscreen games only if asked (it can cause a hitch).
class Toast {
 public:
  void Start();
  void Stop();
  // important: shown even over a fullscreen game (failures and warnings you must not miss)
  void Show(const std::wstring& title, const std::wstring& sub, const std::wstring& position, bool important = false);
  // false (default): ordinary notices stay hidden while a fullscreen game is in front. Putting any window over
  // a fullscreen game makes Windows switch it out of its direct-to-screen mode, a visible hitch (twice: on show, on hide)
  void SetOverFullscreen(bool on) { overFullscreen_ = on; }

 private:
  static LRESULT CALLBACK WndProc(HWND, UINT, WPARAM, LPARAM);
  void Loop();
  std::thread th_;
  HWND hwnd_ = nullptr;
  std::mutex m_;
  std::wstring title_, sub_, pos_;
  std::atomic<bool> ready_{false}, overFullscreen_{false};
};

// Live microphone level for the settings page ("is my mic working?").
// Opens the mic only while the UI is polling; closes itself 3 s after the last poll.
class MicMeter {
 public:
  std::string Poll(const std::wstring& deviceId);  // {"level":0..1,"device":"name"}
  void Stop();

 private:
  void Loop(std::wstring deviceId);
  std::mutex m_;
  std::thread th_;
  std::wstring device_;
  std::atomic<bool> running_{false};
  std::atomic<int64_t> lastPoll_{0};
  std::atomic<float> level_{0.f};
  std::mutex nameM_;  // own lock: Poll() holds m_ while it joins the meter thread
  std::wstring name_;
};

// [{"index":0,"name":"PG27AQDP","width":2560,"height":1440,"hz":480,"primary":true},...]
// Same order as VideoSettings::monitor (primary first).
std::string ListMonitorsJson();

// Delete oldest clips over the size limit / older than N days. Starred clips
// (sidecar json with "starred": true) are never deleted.
void EnforceStorage(const std::wstring& dir, uint32_t limitGB, uint32_t days);
// Trims the regenerable caches in %APPDATA% (thumbnails, waveforms, spectrums, mic previews):
// old entries and anything over a per-folder size cap, oldest first. Run once in the background.
void PruneCaches();
// {"usedBytes":..,"freeBytes":..,"clips":..}
std::string StorageJson(const std::wstring& dir);
