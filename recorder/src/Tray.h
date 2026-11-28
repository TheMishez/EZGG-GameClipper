#pragma once
#include "Common.h"

// Notification-area (tray) icon for the background recorder.
// Red dot = recording, gray dot = waiting for a game / off.
class Tray {
 public:
  struct Actions {
    std::function<void()> open, clip, folder, quit;
  };
  bool Create(Actions a);
  void SetState(bool recording, const std::wstring& tip);
  void Destroy();

 private:
  static LRESULT CALLBACK WndProc(HWND, UINT, WPARAM, LPARAM);
  void Add();
  void Menu();
  HWND hwnd_ = nullptr;
  Actions a_;
  bool recording_ = false;
  std::wstring tip_ = L"EZGG Game Clipper";
  UINT taskbarCreated_ = 0;
};
