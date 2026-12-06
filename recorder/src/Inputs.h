#pragma once
#include "Common.h"

// Records gaming keys + mouse (buttons and movement) with QPC timestamps, for
// the input overlay. Uses Raw Input on a hidden window: no hooks, nothing
// touches the game. Only a whitelist of game keys is logged (no chat/typing).
class InputRecorder {
 public:
  void Start();
  void Stop();
  // JSON object {"v":1,"keys":[[t,"W",1],...],"mouse":[[t,dx,dy],...]} with t in
  // seconds relative to `start`. Keys already held at `start` appear at t=0.
  std::string Json(int64_t start, int64_t end);

 private:
  static LRESULT CALLBACK WndProc(HWND, UINT, WPARAM, LPARAM);
  void Loop();
  void OnInput(HRAWINPUT h);
  void Drain();                                  // reads every queued report at once (GetRawInputBuffer)
  void Record(const RAWINPUT& ri, int64_t now);  // m_ held
  void Trim(int64_t now);

  struct Key { int64_t t; const char* name; bool down; };
  struct Move { int64_t t; int dx, dy; };
  std::thread th_;
  HWND hwnd_ = nullptr;
  std::atomic<bool> ready_{false};
  std::mutex m_;
  std::deque<Key> keys_;
  std::deque<Move> moves_;
  int64_t binT_ = 0;
  int binX_ = 0, binY_ = 0;
  bool held_[256] = {};
  std::vector<uint64_t> rawBuf_ = std::vector<uint64_t>(4096);  // 32 KB, 8-byte aligned for RAWINPUT blocks
};
