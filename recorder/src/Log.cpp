#include <share.h>
#include "Common.h"
#include <cstdarg>
#include <cstdio>

static FILE* g_log = nullptr;
static std::mutex g_logMtx;
static std::wstring g_logPath;
static long long g_logBytes = 0;
// something stuck logging in a loop must not fill the disk: past this size the log starts over,
// keeping the previous part as recorder.log.1
static constexpr long long kMaxLogBytes = 20ll << 20;

void LogInit(const std::wstring& path) {
  std::lock_guard lk(g_logMtx);
  if (g_log) fclose(g_log);
  g_logPath = path;
  g_logBytes = 0;
  g_log = _wfsopen(path.c_str(), L"w", _SH_DENYWR);  // others (the app's Logs page, Notepad) can read it while we run
}

void Log(const char* fmt, ...) {
  std::lock_guard lk(g_logMtx);
  if (!g_log) return;
  SYSTEMTIME t;
  GetLocalTime(&t);
  if (g_logBytes > kMaxLogBytes && !g_logPath.empty()) {
    fclose(g_log);
    MoveFileExW(g_logPath.c_str(), (g_logPath + L".1").c_str(), MOVEFILE_REPLACE_EXISTING);
    g_log = _wfsopen(g_logPath.c_str(), L"w", _SH_DENYWR);
    g_logBytes = 0;
    if (!g_log) return;
    fputs("(log continued: the earlier part is in recorder.log.1)\n", g_log);
  }
  int n = fprintf(g_log, "[%02d:%02d:%02d.%03d] ", t.wHour, t.wMinute, t.wSecond, t.wMilliseconds);
  va_list ap;
  va_start(ap, fmt);
  const int m = vfprintf(g_log, fmt, ap);
  va_end(ap);
  fputc('\n', g_log);
  fflush(g_log);
  g_logBytes += (n > 0 ? n : 0) + (m > 0 ? m : 0) + 1;
}

std::string Utf8(const std::wstring& w) {
  if (w.empty()) return {};
  int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), nullptr, 0, nullptr, nullptr);
  std::string s(n, '\0');
  WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), s.data(), n, nullptr, nullptr);
  return s;
}

std::wstring Wide(const std::string& s) {
  if (s.empty()) return {};
  int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0);
  std::wstring w(n, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), w.data(), n);
  return w;
}

std::string JsonEscape(const std::wstring& w) {
  std::string in = Utf8(w), out;
  out.reserve(in.size() + 8);
  for (char c : in) {
    switch (c) {
      case '\\': out += "\\\\"; break;
      case '"': out += "\\\""; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if ((unsigned char)c < 0x20) {
          char buf[8];
          snprintf(buf, sizeof(buf), "\\u%04x", c);
          out += buf;
        } else {
          out += c;
        }
    }
  }
  return out;
}
