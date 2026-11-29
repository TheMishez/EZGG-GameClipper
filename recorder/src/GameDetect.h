#pragma once
#include "Common.h"

struct GameInfo {
  DWORD pid = 0;
  HWND hwnd = nullptr;
  std::wstring exe;  // lowercase file name, e.g. "cs2.exe"
};

// Looks at the foreground window: is it a known game, one of the user's extra
// games, or (optionally) any fullscreen app that isn't a browser/player/shell?
// Cheap: one window lookup + one process name query, run once a second.
bool DetectGame(const std::wstring& extraGames, const std::wstring& notGames, bool detectFullscreen, GameInfo& out);
// true if the user put this exe on their "never a game" list
bool IsUserNotGame(const std::wstring& notGames, const std::wstring& exe);

// Root process of a running app ("discord.exe" -> the top Discord process whose
// children make the sound). 0 if not running.
DWORD FindAppRoot(const std::wstring& exe);
