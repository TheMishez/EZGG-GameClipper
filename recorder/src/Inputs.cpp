#include "Inputs.h"

#include <cstdio>
#include <set>

static constexpr int64_t kKeep = 3LL * 3600 * 10'000'000;  // 3 h (whole matches / long recordings)
static constexpr int64_t kBin = 83'333;                    // mouse movement summed per 1/120 s

// game keys only: never log typing
static const char* KeyName(USHORT vk) {
  switch (vk) {
    case 'W': return "W"; case 'A': return "A"; case 'S': return "S"; case 'D': return "D";
    case 'Q': return "Q"; case 'E': return "E"; case 'R': return "R"; case 'F': return "F";
    case 'G': return "G"; case 'C': return "C"; case 'V': return "V"; case 'B': return "B";
    case 'Z': return "Z"; case 'X': return "X";
    case '1': return "1"; case '2': return "2"; case '3': return "3"; case '4': return "4"; case '5': return "5";
    case VK_SPACE: return "Space"; case VK_SHIFT: return "Shift"; case VK_CONTROL: return "Ctrl";
    case VK_TAB: return "Tab";
  }
  return nullptr;
}

void InputRecorder::Start() {
  if (th_.joinable()) return;
  th_ = std::thread([this] { Loop(); });
  for (int i = 0; i < 100 && !ready_; ++i) Sleep(10);
}

void InputRecorder::Stop() {
  if (hwnd_) PostMessageW(hwnd_, WM_CLOSE, 0, 0);
  if (th_.joinable()) th_.join();
  hwnd_ = nullptr;
  ready_ = false;
}

void InputRecorder::Loop() {
  HINSTANCE inst = GetModuleHandleW(nullptr);
  WNDCLASSW wc{};
  wc.lpfnWndProc = WndProc;
  wc.hInstance = inst;
  wc.lpszClassName = L"EZGGClipperInputs";
  RegisterClassW(&wc);
  hwnd_ = CreateWindowExW(0, wc.lpszClassName, L"", 0, 0, 0, 0, 0, HWND_MESSAGE, nullptr, inst, nullptr);
  SetWindowLongPtrW(hwnd_, GWLP_USERDATA, (LONG_PTR)this);
  RAWINPUTDEVICE dev[2] = {
      {0x01, 0x06, RIDEV_INPUTSINK, hwnd_},  // keyboard, even when we're in the background
      {0x01, 0x02, RIDEV_INPUTSINK, hwnd_},  // mouse
  };
  if (!RegisterRawInputDevices(dev, 2, sizeof(RAWINPUTDEVICE))) Log("Input overlay: raw input unavailable");
  ready_ = true;
  MSG m;
  while (GetMessageW(&m, nullptr, 0, 0) > 0) DispatchMessageW(&m);
  ready_ = false;
}

LRESULT CALLBACK InputRecorder::WndProc(HWND h, UINT msg, WPARAM wp, LPARAM lp) {
  auto* self = reinterpret_cast<InputRecorder*>(GetWindowLongPtrW(h, GWLP_USERDATA));
  if (msg == WM_INPUT && self) {
    self->OnInput(reinterpret_cast<HRAWINPUT>(lp));
    return DefWindowProcW(h, msg, wp, lp);
  }
  if (msg == WM_CLOSE) { DestroyWindow(h); return 0; }
  if (msg == WM_DESTROY) { PostQuitMessage(0); return 0; }
  return DefWindowProcW(h, msg, wp, lp);
}

void InputRecorder::OnInput(HRAWINPUT h) {
  RAWINPUT ri;
  UINT size = sizeof(ri);
  if (GetRawInputData(h, RID_INPUT, &ri, &size, sizeof(RAWINPUTHEADER)) == (UINT)-1) return;
  const int64_t now = QpcNow();
  std::lock_guard lk(m_);
  if (ri.header.dwType == RIM_TYPEKEYBOARD) {
    USHORT vk = ri.data.keyboard.VKey;
    const char* name = KeyName(vk);
    if (!name) return;
    const bool down = !(ri.data.keyboard.Flags & RI_KEY_BREAK);
    if (held_[vk & 0xFF] == down) return;  // ignore key repeat
    held_[vk & 0xFF] = down;
    keys_.push_back({now, name, down});
  } else if (ri.header.dwType == RIM_TYPEMOUSE) {
    const auto& mo = ri.data.mouse;
    struct { USHORT dn, up; const char* name; } btn[] = {
        {RI_MOUSE_LEFT_BUTTON_DOWN, RI_MOUSE_LEFT_BUTTON_UP, "LMB"},
        {RI_MOUSE_RIGHT_BUTTON_DOWN, RI_MOUSE_RIGHT_BUTTON_UP, "RMB"},
        {RI_MOUSE_MIDDLE_BUTTON_DOWN, RI_MOUSE_MIDDLE_BUTTON_UP, "MMB"},
        {RI_MOUSE_BUTTON_4_DOWN, RI_MOUSE_BUTTON_4_UP, "M4"},
        {RI_MOUSE_BUTTON_5_DOWN, RI_MOUSE_BUTTON_5_UP, "M5"},
    };
    for (auto& b : btn) {
      if (mo.usButtonFlags & b.dn) keys_.push_back({now, b.name, true});
      if (mo.usButtonFlags & b.up) keys_.push_back({now, b.name, false});
    }
    if (mo.usButtonFlags & RI_MOUSE_WHEEL) keys_.push_back({now, (SHORT)mo.usButtonData > 0 ? "WheelUp" : "WheelDown", true});
    if (!(mo.usFlags & MOUSE_MOVE_ABSOLUTE) && (mo.lLastX || mo.lLastY)) {
      if (binT_ && now - binT_ >= kBin) {
        moves_.push_back({binT_, binX_, binY_});
        binT_ = 0;
      }
      if (!binT_) { binT_ = now; binX_ = binY_ = 0; }
      binX_ += mo.lLastX;
      binY_ += mo.lLastY;
    }
  }
  Trim(now);
}

void InputRecorder::Trim(int64_t now) {
  while (!keys_.empty() && now - keys_.front().t > kKeep) keys_.pop_front();
  while (!moves_.empty() && now - moves_.front().t > kKeep) moves_.pop_front();
}

std::string InputRecorder::Json(int64_t start, int64_t end) {
  std::lock_guard lk(m_);
  if (binT_ && binT_ < end) { moves_.push_back({binT_, binX_, binY_}); binT_ = 0; }
  std::string o = "{\"v\":1,\"keys\":[";
  char buf[96];
  bool first = true;
  // keys already held when the clip starts
  std::set<std::string> heldAtStart;
  for (auto& k : keys_) {
    if (k.t >= start) break;
    if (!strncmp(k.name, "Wheel", 5)) continue;
    if (k.down) heldAtStart.insert(k.name); else heldAtStart.erase(k.name);
  }
  for (auto& n : heldAtStart) {
    snprintf(buf, sizeof(buf), "%s[0,\"%s\",1]", first ? "" : ",", n.c_str());
    o += buf;
    first = false;
  }
  for (auto& k : keys_) {
    if (k.t < start || k.t > end) continue;
    snprintf(buf, sizeof(buf), "%s[%.3f,\"%s\",%d]", first ? "" : ",", double(k.t - start) / 1e7, k.name, k.down ? 1 : 0);
    o += buf;
    first = false;
  }
  o += "],\"mouse\":[";
  first = true;
  for (auto& mv : moves_) {
    if (mv.t < start || mv.t > end) continue;
    snprintf(buf, sizeof(buf), "%s[%.3f,%d,%d]", first ? "" : ",", double(mv.t - start) / 1e7, mv.dx, mv.dy);
    o += buf;
    first = false;
  }
  return o + "]}";
}
