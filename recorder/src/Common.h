#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <unknwn.h>
#include <winrt/base.h>

#include <mfapi.h>
#include <mfidl.h>
#include <mftransform.h>
#include <mferror.h>
#include <mfreadwrite.h>
#include <d3d11_4.h>
#include <dxgi1_6.h>
#include <codecapi.h>
#include <strmif.h>

#include <atomic>
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "Log.h"

using winrt::com_ptr;

#define HR_CHECK(expr, what)                                              \
  do {                                                                    \
    HRESULT _hr = (expr);                                                 \
    if (FAILED(_hr)) {                                                    \
      Log("%s failed: 0x%08X", what, static_cast<unsigned>(_hr));         \
      return false;                                                       \
    }                                                                     \
  } while (0)

// QueryPerformanceCounter in 100ns units (same clock WGC and WASAPI use).
inline int64_t QpcNow() {
  static const int64_t freq = [] {
    LARGE_INTEGER f;
    QueryPerformanceFrequency(&f);
    return f.QuadPart;
  }();
  LARGE_INTEGER c;
  QueryPerformanceCounter(&c);
  // split to avoid overflow on long uptimes
  return (c.QuadPart / freq) * 10'000'000 + (c.QuadPart % freq) * 10'000'000 / freq;
}

std::string Utf8(const std::wstring& w);
std::wstring Wide(const std::string& s);
std::string JsonEscape(const std::wstring& w);
