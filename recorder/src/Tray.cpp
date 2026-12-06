#include "Tray.h"

#include <shellapi.h>

static constexpr UINT WM_TRAY = WM_APP + 20;
enum { ID_OPEN = 1, ID_CLIP, ID_FOLDER, ID_QUIT };

bool Tray::Create(Actions a) {
  a_ = std::move(a);
  HINSTANCE inst = GetModuleHandleW(nullptr);
  WNDCLASSW wc{};
  wc.lpfnWndProc = WndProc;
  wc.hInstance = inst;
  wc.lpszClassName = L"EZGGClipperTray";
  RegisterClassW(&wc);
  // hidden top-level window (not message-only, so it hears TaskbarCreated after Explorer restarts)
  hwnd_ = CreateWindowExW(WS_EX_TOOLWINDOW, wc.lpszClassName, L"EZGG Clipper", WS_POPUP, 0, 0, 0, 0, nullptr, nullptr, inst, nullptr);
  if (!hwnd_) return false;
  SetWindowLongPtrW(hwnd_, GWLP_USERDATA, (LONG_PTR)this);
  taskbarCreated_ = RegisterWindowMessageW(L"TaskbarCreated");
  Add();
  return true;
}

void Tray::Add() {
  NOTIFYICONDATAW n{sizeof(n)};
  n.hWnd = hwnd_;
  n.uID = 1;
  n.uFlags = NIF_ICON | NIF_TIP | NIF_MESSAGE | NIF_SHOWTIP;
  n.uCallbackMessage = WM_TRAY;
  // shared: loaded once per icon and owned by the system, so updating the tip never leaks a handle
  n.hIcon = (HICON)LoadImageW(GetModuleHandleW(nullptr), MAKEINTRESOURCEW(recording_ ? 101 : 102), IMAGE_ICON,
                              GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON), LR_SHARED);
  wcsncpy_s(n.szTip, tip_.c_str(), _TRUNCATE);
  if (!Shell_NotifyIconW(NIM_MODIFY, &n)) Shell_NotifyIconW(NIM_ADD, &n);
  n.uVersion = NOTIFYICON_VERSION_4;
  Shell_NotifyIconW(NIM_SETVERSION, &n);
}

void Tray::SetState(bool recording, const std::wstring& tip) {
  if (!hwnd_ || (recording == recording_ && tip == tip_)) return;
  recording_ = recording;
  tip_ = tip;
  Add();
}

void Tray::Menu() {
  HMENU m = CreatePopupMenu();
  AppendMenuW(m, MF_STRING | MF_GRAYED, 0, tip_.c_str());
  AppendMenuW(m, MF_SEPARATOR, 0, nullptr);
  AppendMenuW(m, MF_STRING, ID_OPEN, L"Open EZGG Clipper");
  AppendMenuW(m, MF_STRING | (recording_ ? 0 : MF_GRAYED), ID_CLIP, L"Save a clip now");
  AppendMenuW(m, MF_STRING, ID_FOLDER, L"Open clips folder");
  AppendMenuW(m, MF_SEPARATOR, 0, nullptr);
  AppendMenuW(m, MF_STRING, ID_QUIT, L"Quit (stops recording)");
  SetMenuDefaultItem(m, ID_OPEN, FALSE);
  POINT p;
  GetCursorPos(&p);
  SetForegroundWindow(hwnd_);  // so the menu closes when you click away
  int cmd = TrackPopupMenu(m, TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_BOTTOMALIGN, p.x, p.y, 0, hwnd_, nullptr);
  DestroyMenu(m);
  if (cmd == ID_OPEN && a_.open) a_.open();
  if (cmd == ID_CLIP && a_.clip) a_.clip();
  if (cmd == ID_FOLDER && a_.folder) a_.folder();
  if (cmd == ID_QUIT && a_.quit) a_.quit();
}

LRESULT CALLBACK Tray::WndProc(HWND h, UINT msg, WPARAM wp, LPARAM lp) {
  auto* self = reinterpret_cast<Tray*>(GetWindowLongPtrW(h, GWLP_USERDATA));
  if (self && msg == self->taskbarCreated_) {
    self->Add();
    return 0;
  }
  if (self && msg == WM_TRAY) {
    switch (LOWORD(lp)) {
      case WM_LBUTTONDBLCLK:
      case NIN_SELECT:
      case NIN_KEYSELECT:
        if (self->a_.open) self->a_.open();
        break;
      case WM_CONTEXTMENU:
      case WM_RBUTTONUP:
        self->Menu();
        break;
    }
    return 0;
  }
  return DefWindowProcW(h, msg, wp, lp);
}

void Tray::Destroy() {
  if (!hwnd_) return;
  NOTIFYICONDATAW n{sizeof(n)};
  n.hWnd = hwnd_;
  n.uID = 1;
  Shell_NotifyIconW(NIM_DELETE, &n);
  DestroyWindow(hwnd_);
  hwnd_ = nullptr;
}
