#include "Extras.h"
#include "Settings.h"

#include <audioclient.h>
#include <functiondiscoverykeys_devpkey.h>
#include <mmdeviceapi.h>
#include <algorithm>
#include <cmath>
#include <filesystem>
#include <fstream>
#include <sstream>

namespace fs = std::filesystem;

// ======================= Toast =======================
static constexpr wchar_t kToastClass[] = L"EZGGClipperToast";
static constexpr UINT WM_TOAST_SHOW = WM_APP + 10;
static constexpr int kW = 300, kH = 64;

void Toast::Start() {
  if (th_.joinable()) return;
  th_ = std::thread([this] { Loop(); });
  for (int i = 0; i < 100 && !ready_; ++i) Sleep(10);
}

void Toast::Stop() {
  if (hwnd_) PostMessageW(hwnd_, WM_CLOSE, 0, 0);
  if (th_.joinable()) th_.join();
  hwnd_ = nullptr;
  ready_ = false;
}

// a game (or any app) covering its whole monitor is in front: borderless "fullscreen windowed" counts too
static bool FullscreenInFront() {
  HWND fg = GetForegroundWindow();
  if (!fg || fg == GetShellWindow() || fg == GetDesktopWindow()) return false;
  wchar_t cls[64] = {};
  GetClassNameW(fg, cls, 64);
  if (!wcscmp(cls, L"WorkerW") || !wcscmp(cls, L"Progman")) return false;  // the desktop itself
  RECT wr;
  if (!GetWindowRect(fg, &wr)) return false;
  MONITORINFO mi{sizeof(mi)};
  if (!GetMonitorInfoW(MonitorFromWindow(fg, MONITOR_DEFAULTTONEAREST), &mi)) return false;
  const RECT& m = mi.rcMonitor;
  return wr.left <= m.left && wr.top <= m.top && wr.right >= m.right && wr.bottom >= m.bottom;
}

void Toast::Show(const std::wstring& title, const std::wstring& sub, const std::wstring& position, bool important) {
  if (!ready_ || !hwnd_) return;
  if (!important && !overFullscreen_ && FullscreenInFront()) return;  // no hitch for a notice: the sound still plays
  {
    std::lock_guard lk(m_);
    title_ = title;
    sub_ = sub;
    pos_ = position;
  }
  PostMessageW(hwnd_, WM_TOAST_SHOW, 0, 0);
}

void Toast::Loop() {
  HINSTANCE inst = GetModuleHandleW(nullptr);
  WNDCLASSW wc{};
  wc.lpfnWndProc = WndProc;
  wc.hInstance = inst;
  wc.lpszClassName = kToastClass;
  wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
  RegisterClassW(&wc);
  hwnd_ = CreateWindowExW(WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE,
                          kToastClass, L"", WS_POPUP, 0, 0, kW, kH, nullptr, nullptr, inst, this);
  SetWindowLongPtrW(hwnd_, GWLP_USERDATA, (LONG_PTR)this);
  SetLayeredWindowAttributes(hwnd_, 0, 235, LWA_ALPHA);
  ready_ = true;
  MSG m;
  while (GetMessageW(&m, nullptr, 0, 0) > 0) {
    TranslateMessage(&m);
    DispatchMessageW(&m);
  }
  ready_ = false;
}

LRESULT CALLBACK Toast::WndProc(HWND h, UINT msg, WPARAM wp, LPARAM lp) {
  auto* self = reinterpret_cast<Toast*>(GetWindowLongPtrW(h, GWLP_USERDATA));
  switch (msg) {
    case WM_TOAST_SHOW: {
      // place on the monitor the user is looking at (foreground window)
      HMONITOR mon = MonitorFromWindow(GetForegroundWindow(), MONITOR_DEFAULTTOPRIMARY);
      MONITORINFO mi{sizeof(mi)};
      GetMonitorInfoW(mon, &mi);
      std::wstring pos;
      {
        std::lock_guard lk(self->m_);
        pos = self->pos_;
      }
      const RECT r = mi.rcMonitor;
      const int pad = 24;
      int x = pos.find(L"left") != std::wstring::npos ? r.left + pad : r.right - kW - pad;
      int y = pos.find(L"bottom") != std::wstring::npos ? r.bottom - kH - pad - 40 : r.top + pad;
      SetWindowPos(h, HWND_TOPMOST, x, y, kW, kH, SWP_NOACTIVATE | SWP_SHOWWINDOW);
      InvalidateRect(h, nullptr, TRUE);
      SetTimer(h, 1, 2200, nullptr);
      return 0;
    }
    case WM_TIMER:
      KillTimer(h, 1);
      ShowWindow(h, SW_HIDE);
      return 0;
    case WM_PAINT: {
      PAINTSTRUCT ps;
      HDC dc = BeginPaint(h, &ps);
      RECT rc;
      GetClientRect(h, &rc);
      HBRUSH bg = CreateSolidBrush(RGB(21, 23, 29));
      FillRect(dc, &rc, bg);
      DeleteObject(bg);
      RECT bar{0, 0, 5, rc.bottom};
      HBRUSH acc = CreateSolidBrush(RGB(254, 206, 18));  // EZGG yellow
      FillRect(dc, &bar, acc);
      DeleteObject(acc);
      SetBkMode(dc, TRANSPARENT);
      std::wstring t, s;
      {
        std::lock_guard lk(self->m_);
        t = self->title_;
        s = self->sub_;
      }
      HFONT big = CreateFontW(20, 0, 0, 0, FW_SEMIBOLD, 0, 0, 0, DEFAULT_CHARSET, 0, 0, CLEARTYPE_QUALITY, 0, L"Segoe UI");
      HFONT smallF = CreateFontW(15, 0, 0, 0, FW_NORMAL, 0, 0, 0, DEFAULT_CHARSET, 0, 0, CLEARTYPE_QUALITY, 0, L"Segoe UI");
      HGDIOBJ old = SelectObject(dc, big);
      SetTextColor(dc, RGB(233, 235, 240));
      RECT tr{18, 10, rc.right - 10, 34};
      DrawTextW(dc, t.c_str(), -1, &tr, DT_LEFT | DT_SINGLELINE | DT_END_ELLIPSIS);
      SelectObject(dc, smallF);
      SetTextColor(dc, RGB(140, 147, 163));
      RECT sr{18, 36, rc.right - 10, 56};
      DrawTextW(dc, s.c_str(), -1, &sr, DT_LEFT | DT_SINGLELINE | DT_END_ELLIPSIS);
      SelectObject(dc, old);
      DeleteObject(big);
      DeleteObject(smallF);
      EndPaint(h, &ps);
      return 0;
    }
    case WM_CLOSE:
      DestroyWindow(h);
      return 0;
    case WM_DESTROY:
      PostQuitMessage(0);
      return 0;
  }
  return DefWindowProcW(h, msg, wp, lp);
}

// ======================= MicMeter =======================
std::string MicMeter::Poll(const std::wstring& deviceId) {
  lastPoll_ = QpcNow();
  std::lock_guard lk(m_);
  if (!running_ || deviceId != device_) {
    running_ = false;
    if (th_.joinable()) th_.join();
    device_ = deviceId;
    level_ = 0;
    running_ = true;
    th_ = std::thread([this, deviceId] { Loop(deviceId); });
  }
  char buf[64];
  snprintf(buf, sizeof(buf), "%.3f", level_.load());
  std::wstring name;
  {
    std::lock_guard nl(nameM_);  // the meter thread sets it
    name = name_;
  }
  return std::string("{\"level\":") + buf + ",\"device\":\"" + JsonEscape(name) + "\"}";
}

void MicMeter::Stop() {
  std::lock_guard lk(m_);
  running_ = false;
  if (th_.joinable()) th_.join();
}

void MicMeter::Loop(std::wstring deviceId) {
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  com_ptr<IMMDeviceEnumerator> en;
  com_ptr<IMMDevice> dev;
  com_ptr<IAudioClient> client;
  com_ptr<IAudioCaptureClient> cap;
  auto fail = [&] {
    running_ = false;
    CoUninitialize();
  };
  if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(en.put())))) return fail();
  if (deviceId.empty() || FAILED(en->GetDevice(deviceId.c_str(), dev.put())))
    if (FAILED(en->GetDefaultAudioEndpoint(eCapture, eConsole, dev.put()))) return fail();
  {
    com_ptr<IPropertyStore> ps;
    if (SUCCEEDED(dev->OpenPropertyStore(STGM_READ, ps.put()))) {
      PROPVARIANT pv;
      PropVariantInit(&pv);
      if (SUCCEEDED(ps->GetValue(PKEY_Device_FriendlyName, &pv)) && pv.vt == VT_LPWSTR) {
        std::lock_guard nl(nameM_);
        name_ = pv.pwszVal;
      }
      PropVariantClear(&pv);
    }
  }
  WAVEFORMATEX wf{WAVE_FORMAT_PCM, 2, 48000, 48000 * 4, 4, 16, 0};
  if (FAILED(dev->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, client.put_void())) ||
      FAILED(client->Initialize(AUDCLNT_SHAREMODE_SHARED,
                                AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
                                1'000'000, 0, &wf, nullptr)) ||
      FAILED(client->GetService(IID_PPV_ARGS(cap.put()))) || FAILED(client->Start()))
    return fail();

  float shown = 0;
  while (running_ && QpcNow() - lastPoll_ < 30'000'000) {
    Sleep(20);
    float peak = 0;
    UINT32 next = 0;
    while (SUCCEEDED(cap->GetNextPacketSize(&next)) && next > 0) {
      BYTE* d;
      UINT32 frames;
      DWORD flags;
      if (FAILED(cap->GetBuffer(&d, &frames, &flags, nullptr, nullptr))) break;
      if (!(flags & AUDCLNT_BUFFERFLAGS_SILENT)) {
        auto s = reinterpret_cast<const int16_t*>(d);
        for (UINT32 i = 0; i < frames * 2; ++i) peak = std::max(peak, std::abs(s[i]) / 32768.f);
      }
      cap->ReleaseBuffer(frames);
    }
    // dB-ish scale so normal speech fills the meter; fast attack, slow release
    float lvl = peak > 0 ? std::clamp((20.f * std::log10(peak) + 60.f) / 60.f, 0.f, 1.f) : 0.f;
    shown = lvl > shown ? lvl : shown * 0.85f;
    level_ = shown;
  }
  client->Stop();
  running_ = false;
  level_ = 0;
  CoUninitialize();
}

// ======================= Monitors =======================
static std::wstring FriendlyMonitorName(const wchar_t* gdiName) {
  UINT32 np = 0, nm = 0;
  if (GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &np, &nm) != ERROR_SUCCESS) return {};
  std::vector<DISPLAYCONFIG_PATH_INFO> paths(np);
  std::vector<DISPLAYCONFIG_MODE_INFO> modes(nm);
  if (QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &np, paths.data(), &nm, modes.data(), nullptr) != ERROR_SUCCESS)
    return {};
  for (UINT32 i = 0; i < np; ++i) {
    DISPLAYCONFIG_SOURCE_DEVICE_NAME src{};
    src.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
    src.header.size = sizeof(src);
    src.header.adapterId = paths[i].sourceInfo.adapterId;
    src.header.id = paths[i].sourceInfo.id;
    if (DisplayConfigGetDeviceInfo(&src.header) != ERROR_SUCCESS || wcscmp(src.viewGdiDeviceName, gdiName)) continue;
    DISPLAYCONFIG_TARGET_DEVICE_NAME tgt{};
    tgt.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME;
    tgt.header.size = sizeof(tgt);
    tgt.header.adapterId = paths[i].targetInfo.adapterId;
    tgt.header.id = paths[i].targetInfo.id;
    if (DisplayConfigGetDeviceInfo(&tgt.header) == ERROR_SUCCESS) return tgt.monitorFriendlyDeviceName;
  }
  return {};
}

static BOOL CALLBACK EnumMonCb(HMONITOR m, HDC, LPRECT, LPARAM p) {
  reinterpret_cast<std::vector<HMONITOR>*>(p)->push_back(m);
  return TRUE;
}

std::string ListMonitorsJson() {
  std::vector<HMONITOR> all, mons;
  HMONITOR primary = MonitorFromPoint({0, 0}, MONITOR_DEFAULTTOPRIMARY);
  mons.push_back(primary);
  EnumDisplayMonitors(nullptr, nullptr, EnumMonCb, reinterpret_cast<LPARAM>(&all));
  for (auto m : all)
    if (m != primary) mons.push_back(m);
  std::ostringstream o;
  o << "[";
  for (size_t i = 0; i < mons.size(); ++i) {
    MONITORINFOEXW mi{};
    mi.cbSize = sizeof(mi);
    GetMonitorInfoW(mons[i], &mi);
    DEVMODEW dm{};
    dm.dmSize = sizeof(dm);
    EnumDisplaySettingsW(mi.szDevice, ENUM_CURRENT_SETTINGS, &dm);
    std::wstring name = FriendlyMonitorName(mi.szDevice);
    if (name.empty()) name = L"Display " + std::to_wstring(i + 1);
    o << (i ? "," : "") << "{\"index\":" << i << ",\"name\":\"" << JsonEscape(name) << "\",\"width\":" << dm.dmPelsWidth
      << ",\"height\":" << dm.dmPelsHeight << ",\"hz\":" << dm.dmDisplayFrequency
      << ",\"x\":" << mi.rcMonitor.left << ",\"y\":" << mi.rcMonitor.top
      << ",\"primary\":" << (i == 0 ? "true" : "false") << "}";
  }
  o << "]";
  return o.str();
}

// ======================= Storage =======================
static bool IsStarred(const fs::path& mp4) {
  fs::path js = mp4;
  js.replace_extension(L".json");
  std::ifstream f(js);
  if (!f) return false;
  std::stringstream ss;
  ss << f.rdbuf();
  std::string t = ss.str();
  auto p = t.find("\"starred\"");
  return p != std::string::npos && t.find("true", p) < t.find_first_of(",}", p);
}

// <clip>_cam.mp4 = the webcam recorded with <clip>.mp4
static bool IsCamFile(const fs::path& p) {
  const std::wstring st = p.stem().wstring();
  return st.size() > 4 && !_wcsicmp(st.c_str() + st.size() - 4, L"_cam");
}
static fs::path CamPath(const fs::path& clip) {
  fs::path c = clip;
  c.replace_filename(clip.stem().wstring() + L"_cam.mp4");
  return c;
}
static uintmax_t CamSize(const fs::path& clip) {
  std::error_code ec;
  auto n = fs::file_size(CamPath(clip), ec);
  return ec ? 0 : n;
}

void EnforceStorage(const std::wstring& dir, uint32_t limitGB, uint32_t days) {
  if (!limitGB && !days) return;
  struct Item { fs::path p; uintmax_t size; uintmax_t mp4Size; fs::file_time_type t; };
  std::vector<Item> clips;
  uintmax_t total = 0;
  std::error_code ec;
  for (auto& e : fs::directory_iterator(dir, ec)) {
    if (!e.is_regular_file() || _wcsicmp(e.path().extension().c_str(), L".mp4")) continue;
    if (IsCamFile(e.path())) continue;  // a clip's webcam file goes with its clip
    const uintmax_t sz = e.file_size(ec);
    Item it{e.path(), sz, sz, e.last_write_time(ec)};
    it.size += CamSize(it.p);
    total += it.size;
    clips.push_back(it);
  }
  std::sort(clips.begin(), clips.end(), [](auto& a, auto& b) { return a.t < b.t; });  // oldest first
  const auto now = fs::file_time_type::clock::now();
  const uintmax_t limit = uintmax_t(limitGB) << 30;
  const std::wstring thumbs = AppDataDir() + L"\\thumbs\\";
  for (size_t i = 0; i < clips.size(); ++i) {
    auto& c = clips[i];
    bool tooOld = days && (now - c.t) > std::chrono::hours(24) * days;
    // never size-evict the newest clip: it's the one that was just saved, and deleting it
    // right after the "Clip saved" toast is worse than running a little over the limit
    bool overSize = limitGB && total > limit && i + 1 < clips.size();
    if (!tooOld && !overSize) continue;
    if (IsStarred(c.p)) continue;
    fs::path js = c.p;
    js.replace_extension(L".json");
    if (fs::remove(c.p, ec)) {
      total -= c.size;
      fs::remove(js, ec);
      fs::remove(CamPath(c.p), ec);
      fs::remove(thumbs + c.p.stem().wstring() + L"_" + std::to_wstring(c.mp4Size) + L".jpg", ec);
      Log("Storage cleanup: deleted %s", Utf8(c.p.filename().wstring()).c_str());
    }
  }
}

void PruneCaches() {
  struct Cache { const wchar_t* sub; int maxDays; uintmax_t capMB; };
  // Everything here is rebuilt on demand; transcripts (subs) are expensive to redo and stay.
  // Thumbnails, waveforms and spectrums have no age limit, only a generous size cap (tens of
  // thousands of clips), so big libraries keep them. Cache hits refresh a file's date, so the
  // cap removes what hasn't been used the longest. Mic previews are throwaway renders.
  static const Cache kCaches[] = {
      {L"thumbs", 0, 1024}, {L"peaks", 0, 512}, {L"spectrum", 0, 1024}, {L"mic-preview", 14, 1024}};
  const auto now = fs::file_time_type::clock::now();
  for (const auto& c : kCaches) {
    struct Item { fs::path p; uintmax_t size; fs::file_time_type t; };
    std::vector<Item> items;
    uintmax_t total = 0;
    std::error_code ec;
    for (auto& e : fs::directory_iterator(AppDataDir() + L"\\" + c.sub, ec)) {
      std::error_code ec2;
      if (!e.is_regular_file(ec2)) continue;
      Item it{e.path(), e.file_size(ec2), e.last_write_time(ec2)};
      if (ec2) continue;
      total += it.size;
      items.push_back(std::move(it));
    }
    std::sort(items.begin(), items.end(), [](auto& a, auto& b) { return a.t < b.t; });  // oldest first
    const uintmax_t cap = c.capMB << 20;
    int removed = 0;
    for (auto& it : items) {
      const auto age = now - it.t;
      // never touch a file written in the last hour: it may be in use or being built right now
      if (age < std::chrono::hours(1)) continue;
      const bool tooOld = c.maxDays > 0 && age > std::chrono::hours(24) * c.maxDays;
      if (!tooOld && total <= cap) continue;
      if (fs::remove(it.p, ec)) {
        total -= it.size;
        removed++;
      }
    }
    if (removed) Log("Cache cleanup: removed %d old file(s) from %s", removed, Utf8(c.sub).c_str());
  }
}

std::string StorageJson(const std::wstring& dir) {
  uintmax_t used = 0, count = 0;
  std::error_code ec;
  for (auto& e : fs::directory_iterator(dir, ec))
    if (e.is_regular_file() && !_wcsicmp(e.path().extension().c_str(), L".mp4")) {
      used += e.file_size(ec);
      if (!IsCamFile(e.path())) count++;
    }
  ULARGE_INTEGER freeBytes{};
  GetDiskFreeSpaceExW(dir.c_str(), &freeBytes, nullptr, nullptr);
  std::ostringstream o;
  o << "{\"usedBytes\":" << used << ",\"freeBytes\":" << freeBytes.QuadPart << ",\"clips\":" << count << "}";
  return o.str();
}
