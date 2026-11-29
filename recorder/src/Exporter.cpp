#include "Exporter.h"

#include <propvarutil.h>
#include <algorithm>
#include <climits>
#include <map>
#include <memory>
#include <tuple>
#include <cmath>
#include <sstream>
#include <winrt/Windows.Data.Json.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Foundation.h>

#include "ClipWriter.h"
#include "Settings.h"

#include <wincodec.h>

using namespace winrt::Windows::Data::Json;

namespace {

struct Segment {
  std::wstring src;
  double start = 0, end = 0, speed = 1;
  // Studio extras (defaults = untouched)
  double vol = 1;
  bool mute = false;
  double fadeIn = 0, fadeOut = 0;  // seconds of dip-to-colour at the start / end
  COLORREF fadeColor = RGB(0, 0, 0);
  double zoom = 1, panX = -1, panY = 0.5;  // panX < 0 = use the global cropX
  double bright = 1, contrast = 1, sat = 1;
  bool Plain() const {
    return vol == 1 && !mute && fadeIn == 0 && fadeOut == 0 && zoom == 1 && panX < 0 && panY == 0.5 && bright == 1 &&
           contrast == 1 && sat == 1;
  }
};

struct Title {
  std::wstring text;
  double start = 0, end = 0;  // output seconds
  std::string pos = "bottom";
  double size = 7;
  COLORREF color = RGB(255, 255, 255);
  bool box = false;
};

struct AudioItem {  // music / extra audio, placed on the output timeline
  std::wstring src;
  double at = 0, from = 0, dur = 0, vol = 1, fadeIn = 0, fadeOut = 0;
};

struct Spec {
  std::wstring out;
  std::vector<Segment> segs;
  std::string aspect = "original";
  double cropX = 0.5;
  std::wstring text;
  std::string textPos = "bottom";
  double textSize = 7;  // % of output height
  double gameVol = 1, micVol = 1;
  int size = 0, maxFps = 0;
  double targetMB = 0;
  uint32_t bitrateKbps = 0;
  bool exact = false;  // frame-exact cuts: re-encode instead of snapping to keyframes
  bool inputs = false; // burn the input overlay (keys + mouse) into the video
  int width = 0, height = 0;   // exact canvas (Studio); 0 = derive from aspect + size
  std::string fill = "crop";   // crop | fit | blur  (how the source fills the canvas)
  std::vector<Title> titles;
  std::vector<AudioItem> audio;
};

// key/mouse timeline from a clip's sidecar json (same data the app's overlay uses)
struct InputData {
  std::map<std::string, std::vector<std::pair<double, bool>>> keys;
  std::vector<std::tuple<double, int, int>> mouse;
  bool Held(const char* k, double t) const {
    auto it = keys.find(k);
    if (it == keys.end()) return false;
    const auto& v = it->second;
    auto p = std::upper_bound(v.begin(), v.end(), std::make_pair(t, true),
                              [](const auto& a, const auto& b) { return a.first < b.first; });
    return p != v.begin() && std::prev(p)->second;
  }
  bool Empty() const { return keys.empty() && mouse.empty(); }
};

InputData LoadInputs(const std::wstring& clip) {
  InputData d;
  std::wstring js = clip.substr(0, clip.find_last_of(L'.')) + L".json";
  FILE* f = _wfopen(js.c_str(), L"rb");
  if (!f) return d;
  std::string text;
  char buf[65536];
  size_t n;
  while ((n = fread(buf, 1, sizeof(buf), f)) > 0) text.append(buf, n);
  fclose(f);
  JsonObject root{nullptr};
  if (!JsonObject::TryParse(winrt::to_hstring(text), root) || !root.HasKey(L"inputs") ||
      root.GetNamedValue(L"inputs").ValueType() != JsonValueType::Object)
    return d;
  auto in = root.GetNamedValue(L"inputs").as<JsonObject>();
  if (in.HasKey(L"keys"))
    for (auto v : in.GetNamedArray(L"keys")) {
      auto a = v.as<JsonArray>();
      if (a.Size() < 3) continue;
      d.keys[Utf8(std::wstring(a.GetStringAt(1)))].push_back({a.GetNumberAt(0), a.GetNumberAt(2) != 0});
    }
  if (in.HasKey(L"mouse"))
    for (auto v : in.GetNamedArray(L"mouse")) {
      auto a = v.as<JsonArray>();
      if (a.Size() >= 3) d.mouse.push_back({a.GetNumberAt(0), (int)a.GetNumberAt(1), (int)a.GetNumberAt(2)});
    }
  for (auto& [k, v] : d.keys) std::stable_sort(v.begin(), v.end(), [](auto& x, auto& y) { return x.first < y.first; });
  return d;
}

double Num(JsonObject const& o, const wchar_t* k, double d) {
  if (o.HasKey(k) && o.GetNamedValue(k).ValueType() == JsonValueType::Number) return o.GetNamedNumber(k);
  return d;
}
std::wstring Str(JsonObject const& o, const wchar_t* k) {
  if (o.HasKey(k) && o.GetNamedValue(k).ValueType() == JsonValueType::String) return std::wstring(o.GetNamedString(k));
  return {};
}

bool Parse(const std::string& json, Spec& s, std::string& err) {
  JsonObject o{nullptr};
  if (!JsonObject::TryParse(winrt::to_hstring(json), o)) { err = "bad spec"; return false; }
  s.out = Str(o, L"out");
  if (o.HasKey(L"segments") && o.GetNamedValue(L"segments").ValueType() == JsonValueType::Array) {
    for (auto v : o.GetNamedArray(L"segments")) {
      if (v.ValueType() != JsonValueType::Object) continue;
      auto so = v.as<JsonObject>();  // (GetObject clashes with a windows.h macro)
      Segment g;
      g.src = Str(so, L"src");
      g.start = std::max(0.0, Num(so, L"start", 0));
      g.end = Num(so, L"end", 0);
      g.speed = std::clamp(Num(so, L"speed", 1), 0.25, 4.0);
      g.vol = std::clamp(Num(so, L"volume", 100), 0.0, 300.0) / 100;
      g.mute = so.HasKey(L"mute") && so.GetNamedValue(L"mute").ValueType() == JsonValueType::Boolean && so.GetNamedBoolean(L"mute");
      g.fadeIn = std::clamp(Num(so, L"fadeIn", 0), 0.0, 10.0);
      g.fadeOut = std::clamp(Num(so, L"fadeOut", 0), 0.0, 10.0);
      g.fadeColor = Str(so, L"fadeColor") == L"white" ? RGB(255, 255, 255) : RGB(0, 0, 0);
      g.zoom = std::clamp(Num(so, L"zoom", 1), 1.0, 4.0);
      g.panX = so.HasKey(L"panX") ? std::clamp(Num(so, L"panX", 0.5), 0.0, 1.0) : -1;
      g.panY = std::clamp(Num(so, L"panY", 0.5), 0.0, 1.0);
      g.bright = std::clamp(Num(so, L"brightness", 1), 0.0, 3.0);
      g.contrast = std::clamp(Num(so, L"contrast", 1), 0.0, 3.0);
      g.sat = std::clamp(Num(so, L"saturation", 1), 0.0, 3.0);
      if (!g.src.empty() && g.end > g.start + 0.05) s.segs.push_back(g);
    }
  }
  s.aspect = Utf8(Str(o, L"aspect"));
  if (s.aspect.empty()) s.aspect = "original";
  s.cropX = std::clamp(Num(o, L"cropX", 0.5), 0.0, 1.0);
  s.text = Str(o, L"text");
  s.textPos = Utf8(Str(o, L"textPos"));
  s.textSize = std::clamp(Num(o, L"textSize", 7), 2.0, 20.0);
  s.gameVol = std::clamp(Num(o, L"gameVolume", 100), 0.0, 300.0) / 100;
  s.micVol = std::clamp(Num(o, L"micVolume", 100), 0.0, 300.0) / 100;
  s.size = (int)Num(o, L"size", 0);
  s.maxFps = (int)Num(o, L"maxFps", 0);
  s.targetMB = Num(o, L"targetMB", 0);
  s.bitrateKbps = (uint32_t)Num(o, L"bitrateKbps", 0);
  s.width = std::clamp((int)Num(o, L"width", 0), 0, 7680) & ~1;
  s.height = std::clamp((int)Num(o, L"height", 0), 0, 7680) & ~1;
  if (s.width < 64 || s.height < 64) s.width = s.height = 0;
  s.fill = Utf8(Str(o, L"fill"));
  if (s.fill != "fit" && s.fill != "blur") s.fill = "crop";
  auto hexColor = [](const std::wstring& h) -> COLORREF {
    if (h.size() != 7 || h[0] != L'#') return RGB(255, 255, 255);
    const unsigned v = std::wcstoul(h.c_str() + 1, nullptr, 16);
    return RGB((v >> 16) & 255, (v >> 8) & 255, v & 255);
  };
  if (o.HasKey(L"titles") && o.GetNamedValue(L"titles").ValueType() == JsonValueType::Array)
    for (auto v : o.GetNamedArray(L"titles")) {
      if (v.ValueType() != JsonValueType::Object) continue;
      auto to = v.as<JsonObject>();
      Title t;
      t.text = Str(to, L"text");
      t.start = Num(to, L"start", 0);
      t.end = Num(to, L"end", 0);
      t.pos = Utf8(Str(to, L"pos"));
      t.size = std::clamp(Num(to, L"size", 7), 2.0, 25.0);
      t.color = hexColor(Str(to, L"color"));
      t.box = Str(to, L"style") == L"box";
      if (!t.text.empty() && t.end > t.start) s.titles.push_back(t);
    }
  if (o.HasKey(L"audio") && o.GetNamedValue(L"audio").ValueType() == JsonValueType::Array)
    for (auto v : o.GetNamedArray(L"audio")) {
      if (v.ValueType() != JsonValueType::Object) continue;
      auto ao = v.as<JsonObject>();
      AudioItem a;
      a.src = Str(ao, L"src");
      a.at = std::max(0.0, Num(ao, L"at", 0));
      a.from = std::max(0.0, Num(ao, L"from", 0));
      a.dur = Num(ao, L"dur", 0);
      a.vol = std::clamp(Num(ao, L"volume", 100), 0.0, 300.0) / 100;
      a.fadeIn = std::clamp(Num(ao, L"fadeIn", 0), 0.0, 30.0);
      a.fadeOut = std::clamp(Num(ao, L"fadeOut", 0), 0.0, 30.0);
      if (!a.src.empty() && a.dur > 0.05) s.audio.push_back(a);
    }
  s.inputs = o.HasKey(L"inputs") && o.GetNamedValue(L"inputs").ValueType() == JsonValueType::Boolean && o.GetNamedBoolean(L"inputs");
  s.exact = o.HasKey(L"exact") && o.GetNamedValue(L"exact").ValueType() == JsonValueType::Boolean && o.GetNamedBoolean(L"exact");
  if (s.out.empty() || s.segs.empty()) { err = "nothing to export"; return false; }
  return true;
}

bool CanCopy(const Spec& s) {
  for (auto& g : s.segs)
    if (g.src != s.segs[0].src || g.speed != 1 || !g.Plain()) return false;
  if (s.width || s.fill != "crop" || !s.titles.empty() || !s.audio.empty()) return false;
  return !s.exact && !s.inputs && s.aspect == "original" && s.text.empty() && s.gameVol == 1 && s.micVol == 1 && s.size == 0 &&
         s.maxFps == 0 && s.targetMB == 0 && s.bitrateKbps == 0;
}

// ---------------- re-encode ----------------
constexpr UINT32 kRate = 48000;

com_ptr<IMFMediaType> PcmType() {
  com_ptr<IMFMediaType> t;
  MFCreateMediaType(t.put());
  t->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
  t->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_PCM);
  t->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
  t->SetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, kRate);
  t->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS, 2);
  t->SetUINT32(MF_MT_AUDIO_BLOCK_ALIGNMENT, 4);
  t->SetUINT32(MF_MT_AUDIO_AVG_BYTES_PER_SECOND, kRate * 4);
  return t;
}

com_ptr<IMFSourceReader> OpenDecoder(const std::wstring& path, std::vector<DWORD>& audioStreams) {
  com_ptr<IMFAttributes> a;
  MFCreateAttributes(a.put(), 2);
  a->SetUINT32(MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING, TRUE);  // decode -> RGB32
  a->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE);           // GPU decode
  com_ptr<IMFSourceReader> r;
  if (FAILED(MFCreateSourceReaderFromURL(path.c_str(), a.get(), r.put()))) return nullptr;
  r->SetStreamSelection((DWORD)MF_SOURCE_READER_ALL_STREAMS, FALSE);
  com_ptr<IMFMediaType> vt;
  MFCreateMediaType(vt.put());
  vt->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
  vt->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_RGB32);
  r->SetStreamSelection((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, TRUE);
  if (FAILED(r->SetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, nullptr, vt.get()))) {
    Log("Export: can't decode video in %s (HEVC needs the free 'HEVC Video Extensions' from the Microsoft Store)",
        Utf8(path).c_str());
    return nullptr;
  }
  audioStreams.clear();
  for (DWORD s = 0;; ++s) {
    com_ptr<IMFMediaType> nt;
    HRESULT hr = r->GetNativeMediaType(s, 0, nt.put());
    if (hr == MF_E_INVALIDSTREAMNUMBER) break;
    if (FAILED(hr)) continue;
    GUID major{};
    nt->GetGUID(MF_MT_MAJOR_TYPE, &major);
    if (major != MFMediaType_Audio) continue;
    auto pcm = PcmType();
    if (SUCCEEDED(r->SetCurrentMediaType(s, nullptr, pcm.get()))) {
      r->SetStreamSelection(s, TRUE);
      audioStreams.push_back(s);
    }
  }
  return r;
}

// decodes any audio (mp3 / m4a / wav / the audio of a video) at its native rate, read forward only
struct AudioIn {
  com_ptr<IMFSourceReader> r;
  UINT32 rate = 48000, ch = 2;
  bool eof = false;
  std::vector<float> buf;  // stereo, native rate
  int64_t base = -1;       // native frame index of buf[0]

  bool Open(const std::wstring& path, double from) {
    com_ptr<IMFAttributes> a;
    MFCreateAttributes(a.put(), 1);
    a->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE);
    if (FAILED(MFCreateSourceReaderFromURL(path.c_str(), a.get(), r.put()))) return false;
    r->SetStreamSelection((DWORD)MF_SOURCE_READER_ALL_STREAMS, FALSE);
    r->SetStreamSelection((DWORD)MF_SOURCE_READER_FIRST_AUDIO_STREAM, TRUE);
    com_ptr<IMFMediaType> t;
    MFCreateMediaType(t.put());
    t->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
    t->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_PCM);
    t->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
    if (FAILED(r->SetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_AUDIO_STREAM, nullptr, t.get()))) return false;
    com_ptr<IMFMediaType> cur;
    r->GetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_AUDIO_STREAM, cur.put());
    rate = MFGetAttributeUINT32(cur.get(), MF_MT_AUDIO_SAMPLES_PER_SECOND, 48000);
    ch = std::max<UINT32>(1, MFGetAttributeUINT32(cur.get(), MF_MT_AUDIO_NUM_CHANNELS, 2));
    PROPVARIANT pv;
    InitPropVariantFromInt64(int64_t(from * 1e7), &pv);
    r->SetCurrentPosition(GUID_NULL, pv);
    PropVariantClear(&pv);
    return true;
  }
  // make sure native frames [.., upTo) are buffered
  void Ensure(int64_t upTo) {
    while (!eof && (base < 0 || base + int64_t(buf.size() / 2) < upTo)) {
      DWORD si = 0, flags = 0;
      LONGLONG ts = 0;
      com_ptr<IMFSample> smp;
      if (FAILED(r->ReadSample((DWORD)MF_SOURCE_READER_FIRST_AUDIO_STREAM, 0, &si, &flags, &ts, smp.put())) ||
          (flags & MF_SOURCE_READERF_ENDOFSTREAM)) { eof = true; break; }
      if (!smp) continue;
      com_ptr<IMFMediaBuffer> b;
      if (FAILED(smp->ConvertToContiguousBuffer(b.put()))) continue;
      BYTE* p = nullptr;
      DWORD len = 0;
      if (FAILED(b->Lock(&p, nullptr, &len))) continue;
      if (base < 0) base = ts * rate / 10'000'000;
      const auto* pcm = reinterpret_cast<const int16_t*>(p);
      const size_t frames = len / 2 / ch;
      for (size_t i = 0; i < frames; ++i) {
        const float l = pcm[i * ch], rr = ch > 1 ? pcm[i * ch + 1] : l;
        buf.push_back(l);
        buf.push_back(rr);
      }
      b->Unlock();
    }
  }
  void Drop(int64_t before) {
    if (base < 0 || before <= base + 4096) return;
    const size_t n = std::min(buf.size() / 2, size_t(before - base - 2));
    buf.erase(buf.begin(), buf.begin() + n * 2);
    base += int64_t(n);
  }
  // sample at a source time (seconds), linear interpolation
  void At(double sec, float& l, float& rr) {
    const double f = sec * rate;
    const int64_t i = int64_t(std::floor(f));
    Ensure(i + 2);
    l = rr = 0;
    if (base < 0 || i < base) return;
    const size_t k = size_t(i - base);
    if (k + 1 >= buf.size() / 2) return;
    const float w = float(f - double(i));
    l = buf[k * 2] * (1 - w) + buf[k * 2 + 2] * w;
    rr = buf[k * 2 + 1] * (1 - w) + buf[k * 2 + 3] * w;
  }
};

struct Painter {
  int ow = 0, oh = 0;
  HDC dc = nullptr;
  HBITMAP bmp = nullptr;
  HGDIOBJ oldBmp = nullptr;
  uint8_t* bits = nullptr;
  HFONT font = nullptr;
  std::vector<uint8_t> tmp;

  bool Init(int w, int h, const std::wstring& text, double textSize) {
    ow = w;
    oh = h;
    dc = CreateCompatibleDC(nullptr);
    BITMAPINFO bi{};
    bi.bmiHeader.biSize = sizeof(bi.bmiHeader);
    bi.bmiHeader.biWidth = w;
    bi.bmiHeader.biHeight = -h;  // top-down
    bi.bmiHeader.biPlanes = 1;
    bi.bmiHeader.biBitCount = 32;
    bmp = CreateDIBSection(dc, &bi, DIB_RGB_COLORS, (void**)&bits, nullptr, 0);
    if (!bmp) return false;
    oldBmp = SelectObject(dc, bmp);
    SetStretchBltMode(dc, HALFTONE);
    SetBrushOrgEx(dc, 0, 0, nullptr);
    if (!text.empty())
      font = CreateFontW(-int(h * textSize / 100), 0, 0, 0, FW_HEAVY, 0, 0, 0, DEFAULT_CHARSET, 0, 0,
                         ANTIALIASED_QUALITY, 0, L"Segoe UI");
    return true;
  }
  ~Painter() {
    for (auto& [k, f] : fonts) if (f) DeleteObject(f);
    if (font) DeleteObject(font);
    if (dc && oldBmp) SelectObject(dc, oldBmp);
    if (bmp) DeleteObject(bmp);
    if (dc) DeleteDC(dc);
  }

  std::map<int, HFONT> fonts;
  std::vector<uint8_t> bgSmall;  // blurred background (fill = blur)

  // copy the crop rect out of a decoded frame and scale it into dst (whole canvas when dst is empty)
  void Draw(const BYTE* scan0, LONG pitch, RECT crop, RECT dst = {}, bool blurBg = false) {
    const int cw = crop.right - crop.left, ch = crop.bottom - crop.top;
    if (dst.right <= dst.left) dst = {0, 0, ow, oh};
    const bool full = dst.left == 0 && dst.top == 0 && dst.right == ow && dst.bottom == oh;
    if (!full) {
      GdiFlush();
      tmp.resize(size_t(cw) * ch * 4);
      for (int y = 0; y < ch; ++y)
        memcpy(tmp.data() + size_t(y) * cw * 4, scan0 + (crop.top + y) * pitch + crop.left * 4, size_t(cw) * 4);
      if (blurBg) Background(cw, ch);
      else memset(bits, 0, size_t(ow) * oh * 4);
      BITMAPINFO bi{};
      bi.bmiHeader.biSize = sizeof(bi.bmiHeader);
      bi.bmiHeader.biWidth = cw;
      bi.bmiHeader.biHeight = -ch;
      bi.bmiHeader.biPlanes = 1;
      bi.bmiHeader.biBitCount = 32;
      GdiFlush();
      StretchDIBits(dc, dst.left, dst.top, dst.right - dst.left, dst.bottom - dst.top, 0, 0, cw, ch, tmp.data(), &bi,
                    DIB_RGB_COLORS, SRCCOPY);
      GdiFlush();
      return;
    }
    if (cw == ow && ch == oh) {
      for (int y = 0; y < oh; ++y) memcpy(bits + size_t(y) * ow * 4, scan0 + (crop.top + y) * pitch + crop.left * 4, size_t(ow) * 4);
      return;
    }
    tmp.resize(size_t(cw) * ch * 4);
    for (int y = 0; y < ch; ++y)
      memcpy(tmp.data() + size_t(y) * cw * 4, scan0 + (crop.top + y) * pitch + crop.left * 4, size_t(cw) * 4);
    BITMAPINFO bi{};
    bi.bmiHeader.biSize = sizeof(bi.bmiHeader);
    bi.bmiHeader.biWidth = cw;
    bi.bmiHeader.biHeight = -ch;
    bi.bmiHeader.biPlanes = 1;
    bi.bmiHeader.biBitCount = 32;
    StretchDIBits(dc, 0, 0, ow, oh, 0, 0, cw, ch, tmp.data(), &bi, DIB_RGB_COLORS, SRCCOPY);
  }

  // blurred, darkened "cover" copy of tmp (cw x ch) behind a fitted video (Shorts / TikTok look)
  void Background(int cw, int ch) {
    const int sw = std::max(8, ow / 14), sh = std::max(8, oh / 14);
    bgSmall.assign(size_t(sw) * sh * 3, 0);
    // cover-crop the source to the canvas aspect, box-average into the bgSmall buffer
    double ar = double(ow) / oh;
    int scw = cw, sch = ch;
    if (double(cw) / ch > ar) scw = int(ch * ar); else sch = int(cw / ar);
    const int sx0 = (cw - scw) / 2, sy0 = (ch - sch) / 2;
    std::vector<uint32_t> acc(size_t(sw) * sh * 4, 0);
    const int step = std::max(1, std::min(scw / sw, sch / sh) / 3);
    for (int y = 0; y < sch; y += step) {
      const int by = std::min(sh - 1, y * sh / sch);
      const uint8_t* row = tmp.data() + size_t(sy0 + y) * cw * 4;
      for (int x = 0; x < scw; x += step) {
        const int bx = std::min(sw - 1, x * sw / scw);
        const uint8_t* p = row + size_t(sx0 + x) * 4;
        uint32_t* a = &acc[(size_t(by) * sw + bx) * 4];
        a[0] += p[0]; a[1] += p[1]; a[2] += p[2]; a[3]++;
      }
    }
    for (size_t i = 0; i < size_t(sw) * sh; ++i)
      for (int c = 0; c < 3; ++c) bgSmall[i * 3 + c] = uint8_t(acc[i * 4 + 3] ? acc[i * 4 + c] / acc[i * 4 + 3] : 0);
    // two box-blur passes on the tiny image
    std::vector<uint8_t> t2(bgSmall.size());
    for (int pass = 0; pass < 2; ++pass) {
      for (int y = 0; y < sh; ++y)
        for (int x = 0; x < sw; ++x)
          for (int c = 0; c < 3; ++c) {
            int s = 0, n = 0;
            for (int dy = -1; dy <= 1; ++dy)
              for (int dx = -1; dx <= 1; ++dx) {
                const int xx = std::clamp(x + dx, 0, sw - 1), yy = std::clamp(y + dy, 0, sh - 1);
                s += bgSmall[(size_t(yy) * sw + xx) * 3 + c];
                ++n;
              }
            t2[(size_t(y) * sw + x) * 3 + c] = uint8_t(s / n);
          }
      bgSmall.swap(t2);
    }
    // bilinear upscale into the canvas, darkened
    for (int y = 0; y < oh; ++y) {
      const float fy = std::clamp((y + 0.5f) * sh / oh - 0.5f, 0.f, float(sh - 1));
      const int y0 = int(fy), y1 = std::min(sh - 1, y0 + 1);
      const float wy = fy - y0;
      uint8_t* out = bits + size_t(y) * ow * 4;
      for (int x = 0; x < ow; ++x) {
        const float fx = std::clamp((x + 0.5f) * sw / ow - 0.5f, 0.f, float(sw - 1));
        const int x0 = int(fx), x1 = std::min(sw - 1, x0 + 1);
        const float wx = fx - x0;
        for (int c = 0; c < 3; ++c) {
          const float a = bgSmall[(size_t(y0) * sw + x0) * 3 + c] * (1 - wx) + bgSmall[(size_t(y0) * sw + x1) * 3 + c] * wx;
          const float b = bgSmall[(size_t(y1) * sw + x0) * 3 + c] * (1 - wx) + bgSmall[(size_t(y1) * sw + x1) * 3 + c] * wx;
          out[x * 4 + c] = uint8_t((a * (1 - wy) + b * wy) * 0.55f);
        }
        out[x * 4 + 3] = 255;
      }
    }
  }

  // colour grade + dip-to-colour fade (CSS-like: brightness multiplies, contrast around mid-grey)
  void Grade(double bright, double contrast, double sat, double fadeA, COLORREF fc) {
    if (bright == 1 && contrast == 1 && sat == 1 && fadeA <= 0) return;
    GdiFlush();
    uint8_t lut[256];
    for (int v = 0; v < 256; ++v) lut[v] = uint8_t(std::clamp((v * bright - 128) * contrast + 128, 0.0, 255.0));
    const int s256 = int(sat * 256), a256 = int(std::clamp(fadeA, 0.0, 1.0) * 256);
    const int fr = GetRValue(fc), fg = GetGValue(fc), fb = GetBValue(fc);
    uint8_t* p = bits;
    for (size_t i = 0, n = size_t(ow) * oh; i < n; ++i, p += 4) {
      int b = lut[p[0]], g = lut[p[1]], r = lut[p[2]];
      if (s256 != 256) {
        const int y = (r * 77 + g * 150 + b * 29) >> 8;
        r = std::clamp(y + (((r - y) * s256) >> 8), 0, 255);
        g = std::clamp(y + (((g - y) * s256) >> 8), 0, 255);
        b = std::clamp(y + (((b - y) * s256) >> 8), 0, 255);
      }
      if (a256) {
        r += ((fr - r) * a256) >> 8;
        g += ((fg - g) * a256) >> 8;
        b += ((fb - b) * a256) >> 8;
      }
      p[0] = uint8_t(b); p[1] = uint8_t(g); p[2] = uint8_t(r);
    }
  }

  // timed title (Studio)
  void DrawTitle(const Title& t) {
    const int px = std::max(8, int(oh * t.size / 100));
    HFONT& f = fonts[px];
    if (!f) f = CreateFontW(-px, 0, 0, 0, FW_HEAVY, 0, 0, 0, DEFAULT_CHARSET, 0, 0, ANTIALIASED_QUALITY, 0, L"Segoe UI");
    GdiFlush();
    HGDIOBJ old = SelectObject(dc, f);
    SetBkMode(dc, TRANSPARENT);
    RECT r{int(ow * 0.05), 0, int(ow * 0.95), oh};
    RECT m = r;
    DrawTextW(dc, t.text.c_str(), -1, &m, DT_CENTER | DT_WORDBREAK | DT_CALCRECT);
    const int th = m.bottom - m.top, tw = m.right - m.left;
    r.top = t.pos == "top" ? int(oh * 0.07) : t.pos == "center" ? (oh - th) / 2 : oh - th - int(oh * 0.1);
    r.bottom = r.top + th;
    if (t.box) {
      const int pad = px / 3;
      const int x0 = std::max(0, (ow - tw) / 2 - pad), x1 = std::min(ow, (ow + tw) / 2 + pad);
      const int y0 = std::max(0, int(r.top) - pad / 2), y1 = std::min(oh, int(r.bottom) + pad / 2);
      for (int y = y0; y < y1; ++y) {
        uint8_t* p = bits + (size_t(y) * ow + x0) * 4;
        for (int x = x0; x < x1; ++x, p += 4) { p[0] = p[0] * 2 / 5; p[1] = p[1] * 2 / 5; p[2] = p[2] * 2 / 5; }
      }
    } else {
      const int o = std::max(2, px / 14);
      SetTextColor(dc, RGB(0, 0, 0));
      for (int dx = -o; dx <= o; dx += o)
        for (int dy = -o; dy <= o; dy += o) {
          RECT rr = r;
          OffsetRect(&rr, dx, dy);
          DrawTextW(dc, t.text.c_str(), -1, &rr, DT_CENTER | DT_WORDBREAK);
        }
    }
    SetTextColor(dc, t.color);
    DrawTextW(dc, t.text.c_str(), -1, &r, DT_CENTER | DT_WORDBREAK);
    SelectObject(dc, old);
    GdiFlush();
  }

  // input overlay: same layout as the app (overlay.js). t = seconds in the clip.
  void Inputs(const InputData& d, double t) {
    if (d.Empty()) return;
    GdiFlush();
    const double em = std::max(8.0, ow / 80.0), unit = 2.2 * em;
    const int x0 = int(1.2 * em), bottom = oh - int(1.2 * em);
    const int kbH = int(8.6 * em), y0 = bottom - kbH;
    HFONT f = CreateFontW(-int(0.85 * em), 0, 0, 0, FW_BOLD, 0, 0, 0, DEFAULT_CHARSET, 0, 0, ANTIALIASED_QUALITY, 0, L"Segoe UI");
    HGDIOBJ oldF = SelectObject(dc, f);
    SetBkMode(dc, TRANSPARENT);
    HBRUSH off = CreateSolidBrush(RGB(22, 23, 28)), on = CreateSolidBrush(RGB(254, 206, 18)), red = CreateSolidBrush(RGB(255, 59, 59));
    HPEN edge = CreatePen(PS_SOLID, std::max(1, int(em / 10)), RGB(70, 72, 80));
    HGDIOBJ oldP = SelectObject(dc, edge);
    struct K { const char* k; double x, y, w; };
    static const K layout[] = {{"Tab", 0, 0, 1.5}, {"Q", 1.6, 0, 1}, {"W", 2.6, 0, 1}, {"E", 3.6, 0, 1}, {"R", 4.6, 0, 1},
                               {"A", 1.85, 1, 1}, {"S", 2.85, 1, 1}, {"D", 3.85, 1, 1}, {"F", 4.85, 1, 1}, {"G", 5.85, 1, 1},
                               {"Shift", 0, 2, 1.75}, {"C", 3.35, 2, 1}, {"1", 4.35, 2, 1}, {"2", 5.35, 2, 1}, {"3", 6.35, 2, 1},
                               {"Ctrl", 0, 3, 1.5}, {"Space", 1.6, 3, 4.2}};
    const int r = int(0.35 * em);
    for (auto& k : layout) {
      const bool down = d.Held(k.k, t);
      RECT rc{x0 + int(k.x * unit), y0 + int(k.y * unit), x0 + int(k.x * unit + k.w * unit - 0.25 * em), y0 + int(k.y * unit + 1.95 * em)};
      SelectObject(dc, down ? on : off);
      RoundRect(dc, rc.left, rc.top, rc.right, rc.bottom, r * 2, r * 2);
      SetTextColor(dc, down ? RGB(22, 23, 28) : RGB(200, 200, 205));
      std::wstring w(k.k, k.k + strlen(k.k));
      DrawTextW(dc, w.c_str(), -1, &rc, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    }
    // mouse
    const int mx = x0 + int(16 * em + em), mw = int(3.6 * em), mh = int(5.6 * em), my = bottom - mh;
    SelectObject(dc, off);
    RoundRect(dc, mx, my, mx + mw, my + mh, int(3.4 * em), int(3.4 * em));
    const int split = my + int(mh * 0.45);
    if (d.Held("LMB", t)) { RECT a{mx + int(em * .3), my + int(em * .3), mx + mw / 2 - 1, split}; FillRect(dc, &a, on); }
    if (d.Held("RMB", t)) { RECT a{mx + mw / 2 + 1, my + int(em * .3), mx + mw - int(em * .3), split}; FillRect(dc, &a, on); }
    MoveToEx(dc, mx, split, nullptr); LineTo(dc, mx + mw, split);
    MoveToEx(dc, mx + mw / 2, my, nullptr); LineTo(dc, mx + mw / 2, split);
    // spray trail: last 0.6 s of movement, newest point centered
    const int tx = mx + mw + int(em), ts = int(5.6 * em), ty = bottom - ts;
    SelectObject(dc, off);
    RoundRect(dc, tx, ty, tx + ts, ty + ts, int(em * 1.2), int(em * 1.2));
    std::vector<POINT> pts{{0, 0}};
    int ax = 0, ay = 0;
    auto it = std::upper_bound(d.mouse.begin(), d.mouse.end(), std::make_tuple(t, INT_MAX, INT_MAX));
    std::vector<std::tuple<double, int, int>> seg;
    for (auto p = it; p != d.mouse.begin();) {
      --p;
      if (std::get<0>(*p) < t - 0.6) break;
      seg.push_back(*p);
    }
    std::reverse(seg.begin(), seg.end());
    int ext = 160;
    for (auto& [tt, dx, dy] : seg) { ax += dx; ay += dy; pts.push_back({ax, ay}); }
    for (auto& p : pts) ext = std::max({ext, (int)std::abs(p.x - ax), (int)std::abs(p.y - ay)});
    const double sc = (ts * 0.44) / ext;
    const int cx = tx + ts / 2, cy = ty + ts / 2;
    for (auto& p : pts) p = {cx + LONG((p.x - ax) * sc), cy + LONG((p.y - ay) * sc)};
    HPEN yel = CreatePen(PS_SOLID, std::max(2, int(em / 4)), RGB(254, 206, 18));
    SelectObject(dc, yel);
    if (pts.size() > 1) Polyline(dc, pts.data(), (int)pts.size());
    SelectObject(dc, red);
    SelectObject(dc, GetStockObject(NULL_PEN));
    const int dr = std::max(2, int(em / 3));
    Ellipse(dc, cx - dr, cy - dr, cx + dr, cy + dr);
    SelectObject(dc, oldP);
    SelectObject(dc, oldF);
    DeleteObject(yel); DeleteObject(edge); DeleteObject(off); DeleteObject(on); DeleteObject(red); DeleteObject(f);
    GdiFlush();
  }

  void Text(const std::wstring& text, const std::string& pos) {
    if (text.empty() || !font) return;
    GdiFlush();
    HGDIOBJ old = SelectObject(dc, font);
    SetBkMode(dc, TRANSPARENT);
    RECT r{int(ow * 0.04), 0, int(ow * 0.96), oh};
    RECT measure = r;
    DrawTextW(dc, text.c_str(), -1, &measure, DT_CENTER | DT_WORDBREAK | DT_CALCRECT);
    const int th = measure.bottom - measure.top;
    r.top = pos == "top" ? int(oh * 0.06) : pos == "center" ? (oh - th) / 2 : oh - th - int(oh * 0.08);
    r.bottom = r.top + th;
    const int o = std::max(2, oh / 270);  // outline thickness
    SetTextColor(dc, RGB(0, 0, 0));
    for (int dx = -o; dx <= o; dx += o)
      for (int dy = -o; dy <= o; dy += o) {
        RECT rr = r;
        OffsetRect(&rr, dx, dy);
        DrawTextW(dc, text.c_str(), -1, &rr, DT_CENTER | DT_WORDBREAK);
      }
    SetTextColor(dc, RGB(255, 255, 255));
    DrawTextW(dc, text.c_str(), -1, &r, DT_CENTER | DT_WORDBREAK);
    SelectObject(dc, old);
    GdiFlush();
  }
};

bool ReEncode(const Spec& s, std::atomic<float>& progress, const std::atomic<bool>& cancel, std::string& err) {
  // ---- probe first source for size / fps ----
  std::vector<DWORD> aStreams;
  auto probe = OpenDecoder(s.segs[0].src, aStreams);
  if (!probe) { err = "Can't decode this clip. If it's HEVC, install 'HEVC Video Extensions' from the Microsoft Store."; return false; }
  com_ptr<IMFMediaType> cur;
  probe->GetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, cur.put());
  UINT32 W = 0, H = 0, fn = 60, fd = 1;
  MFGetAttributeSize(cur.get(), MF_MT_FRAME_SIZE, &W, &H);
  MFGetAttributeRatio(cur.get(), MF_MT_FRAME_RATE, &fn, &fd);
  probe = nullptr;
  if (!W || !H) { err = "unknown video size"; return false; }
  double fps = fd ? double(fn) / fd : 60;
  if (fps < 1 || fps > 480) fps = 60;
  const double srcFps = fps;
  if (s.maxFps > 0) fps = std::min(fps, double(s.maxFps));
  const UINT32 ofps = UINT32(std::lround(fps));

  // ---- canvas aspect: exact Studio canvas, or the simple editor's aspect choice ----
  const double targetAr = s.width ? double(s.width) / s.height
                          : s.aspect == "16:9" ? 16.0 / 9
                          : s.aspect == "9:16" ? 9.0 / 16
                          : s.aspect == "1:1"  ? 1.0
                                               : double(W) / H;
  // ---- crop rect per segment (zoom / pan); montage clips are scaled to the canvas ----
  const bool cropFill = s.fill == "crop";
  auto cropFor = [&](UINT32 w, UINT32 h, const Segment* g = nullptr) {
    int cw = int(w), ch = int(h);
    if (cropFill) {
      if (double(w) / h > targetAr) cw = int(std::lround(h * targetAr)) & ~1;
      else ch = int(std::lround(w / targetAr)) & ~1;
    }
    const double z = g ? g->zoom : 1;
    if (z > 1) { cw = std::max(16, int(cw / z) & ~1); ch = std::max(16, int(ch / z) & ~1); }
    const double px = g && g->panX >= 0 ? g->panX : s.cropX, py = g ? g->panY : 0.5;
    RECT r;
    r.left = LONG((w - cw) * px) & ~1;
    r.top = LONG((h - ch) * py) & ~1;
    r.right = r.left + cw;
    r.bottom = r.top + ch;
    return r;
  };
  RECT crop0 = cropFor(W, H);
  int cw = crop0.right - crop0.left, ch = crop0.bottom - crop0.top;
  double scale = 1;
  if (s.size > 0) scale = std::min(1.0, double(s.size) / std::min(cw, ch));
  int ow = int(cw * scale) & ~1, oh = int(ch * scale) & ~1;
  if (s.width) { ow = s.width; oh = s.height; }
  else if (!cropFill) {  // fit / blur without an exact canvas: keep the source size at the chosen aspect
    oh = int(std::min(cw, ch) * scale);
    if (targetAr >= 1) { oh = int(H * scale) & ~1; ow = int(oh * targetAr) & ~1; }
    else { ow = int(W * scale * (double(H) / W)) & ~1; oh = int(ow / targetAr) & ~1; }
  }
  // where the source lands on the canvas (fit / blur letterbox, crop fills everything)
  auto dstFor = [&](const RECT& c) -> RECT {
    if (cropFill) return {0, 0, ow, oh};
    const double sa = double(c.right - c.left) / (c.bottom - c.top);
    int dw = ow, dh = oh;
    if (sa > double(ow) / oh) dh = int(ow / sa) & ~1; else dw = int(oh * sa) & ~1;
    const int dx = (ow - dw) / 2, dy = (oh - dh) / 2;
    return {dx, dy, dx + dw, dy + dh};
  };

  double outDur = 0;
  for (auto& g : s.segs) outDur += (g.end - g.start) / g.speed;
  uint32_t kbps = s.bitrateKbps;
  if (s.targetMB > 0) {
    // leave ~7% for container + audio
    kbps = uint32_t(s.targetMB * 8.0 * 1048.576 * 0.93 / std::max(1.0, outDur)) - 128;
    kbps = std::max<uint32_t>(kbps, 400);
  }
  if (!kbps) kbps = std::clamp<uint32_t>(uint32_t(double(ow) * oh * fps * 0.11 / 1000), 4000, 80000);
  Log("Export: %dx%d @ %u fps, %u kbps, %.1fs, %zu segment(s)", ow, oh, ofps, kbps, outDur, s.segs.size());

  // ---- writer: H.264 + AAC (plays everywhere, Discord embeds it) ----
  com_ptr<IMFAttributes> wa;
  MFCreateAttributes(wa.put(), 2);
  wa->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE);
  wa->SetUINT32(MF_SINK_WRITER_DISABLE_THROTTLING, TRUE);
  com_ptr<IMFSinkWriter> w;
  if (FAILED(MFCreateSinkWriterFromURL(s.out.c_str(), nullptr, wa.get(), w.put()))) { err = "can't create output file"; return false; }

  com_ptr<IMFMediaType> vo, vi, ao;
  MFCreateMediaType(vo.put());
  vo->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
  vo->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264);
  vo->SetUINT32(MF_MT_AVG_BITRATE, kbps * 1000);
  vo->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
  vo->SetUINT32(MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_High);
  MFSetAttributeSize(vo.get(), MF_MT_FRAME_SIZE, ow, oh);
  MFSetAttributeRatio(vo.get(), MF_MT_FRAME_RATE, ofps, 1);
  MFSetAttributeRatio(vo.get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
  DWORD vIdx = 0, aIdx = 0;
  if (FAILED(w->AddStream(vo.get(), &vIdx))) { err = "H.264 encoder unavailable"; return false; }
  MFCreateMediaType(vi.put());
  vi->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
  vi->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_RGB32);
  vi->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
  vi->SetUINT32(MF_MT_DEFAULT_STRIDE, UINT32(ow * 4));  // top-down
  MFSetAttributeSize(vi.get(), MF_MT_FRAME_SIZE, ow, oh);
  MFSetAttributeRatio(vi.get(), MF_MT_FRAME_RATE, ofps, 1);
  MFSetAttributeRatio(vi.get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
  if (FAILED(w->SetInputMediaType(vIdx, vi.get(), nullptr))) { err = "encoder rejected the frame format"; return false; }
  MFCreateMediaType(ao.put());
  ao->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
  ao->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_AAC);
  ao->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
  ao->SetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, kRate);
  ao->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS, 2);
  ao->SetUINT32(MF_MT_AUDIO_AVG_BYTES_PER_SECOND, 16000);
  bool haveAudio = SUCCEEDED(w->AddStream(ao.get(), &aIdx));
  if (haveAudio) haveAudio = SUCCEEDED(w->SetInputMediaType(aIdx, PcmType().get(), nullptr));
  if (FAILED(w->BeginWriting())) { err = "BeginWriting failed"; return false; }

  Painter painter;
  if (!painter.Init(ow, oh, s.text, s.textSize)) { err = "out of memory"; return false; }
  const int64_t frameDur = 10'000'000 / ofps;
  std::vector<std::unique_ptr<AudioIn>> audioIn;
  for (auto& a : s.audio) {
    auto in = std::make_unique<AudioIn>();
    if (in->Open(a.src, a.from)) audioIn.push_back(std::move(in));
    else { Log("Export: can't read audio from %s", Utf8(a.src).c_str()); audioIn.push_back(nullptr); }
  }
  int64_t cursor = 0;  // output time at the start of the current segment
  double doneOut = 0;

  auto writeAudio = [&](const std::vector<int16_t>& pcm, int64_t t0) {
    const size_t frames = pcm.size() / 2;
    for (size_t off = 0; off < frames; off += 4800) {
      const size_t n = std::min<size_t>(4800, frames - off);
      com_ptr<IMFMediaBuffer> b;
      com_ptr<IMFSample> smp;
      MFCreateMemoryBuffer(DWORD(n * 4), b.put());
      BYTE* d = nullptr;
      b->Lock(&d, nullptr, nullptr);
      memcpy(d, pcm.data() + off * 2, n * 4);
      b->Unlock();
      b->SetCurrentLength(DWORD(n * 4));
      MFCreateSample(smp.put());
      smp->AddBuffer(b.get());
      smp->SetSampleTime(t0 + int64_t(off) * 10'000'000 / kRate);
      smp->SetSampleDuration(int64_t(n) * 10'000'000 / kRate);
      w->WriteSample(aIdx, smp.get());
    }
  };

  for (auto& g : s.segs) {
    if (cancel) break;
    auto r = OpenDecoder(g.src, aStreams);
    if (!r) { err = "can't decode " + Utf8(g.src); w->Finalize(); return false; }
    com_ptr<IMFMediaType> ct;
    r->GetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, ct.put());
    UINT32 sw = W, sh = H;
    MFGetAttributeSize(ct.get(), MF_MT_FRAME_SIZE, &sw, &sh);
    const RECT crop = cropFor(sw, sh, &g);
    const RECT dst = dstFor(crop);
    const InputData segInputs = s.inputs ? LoadInputs(g.src) : InputData{};

    PROPVARIANT pv;
    InitPropVariantFromInt64(int64_t(g.start * 1e7), &pv);
    r->SetCurrentPosition(GUID_NULL, pv);
    PropVariantClear(&pv);

    const int64_t segStart = int64_t(g.start * 1e7), segEnd = int64_t(g.end * 1e7);
    const size_t segFrames = size_t((g.end - g.start) * kRate);
    std::vector<float> mix(haveAudio && g.speed == 1 ? segFrames * 2 : 0, 0.f);
    int64_t nextOut = cursor;
    bool videoDone = false;
    std::vector<bool> audioDone(aStreams.size(), false);

    while (!cancel) {
      bool allAudio = std::all_of(audioDone.begin(), audioDone.end(), [](bool b) { return b; });
      if (videoDone && (allAudio || mix.empty())) break;
      DWORD si = 0, flags = 0;
      LONGLONG ts = 0;
      com_ptr<IMFSample> smp;
      if (FAILED(r->ReadSample((DWORD)MF_SOURCE_READER_ANY_STREAM, 0, &si, &flags, &ts, smp.put()))) break;
      auto ait = std::find(aStreams.begin(), aStreams.end(), si);
      const bool isAudio = ait != aStreams.end();
      const size_t ai = isAudio ? size_t(ait - aStreams.begin()) : 0;
      if ((flags & MF_SOURCE_READERF_ENDOFSTREAM) || (smp && ts > segEnd)) {
        if (isAudio) audioDone[ai] = true;
        else videoDone = true;
        continue;
      }
      if (!smp || ts < segStart - 200'000) continue;  // pre-roll from the keyframe seek

      if (!isAudio) {
        if (videoDone || ts < segStart) continue;
        const int64_t outTs = cursor + int64_t(double(ts - segStart) / g.speed);
        if (outTs < nextOut - frameDur / 2) continue;  // speed-up / fps cap: drop extra frames
        com_ptr<IMFMediaBuffer> buf;
        if (FAILED(smp->ConvertToContiguousBuffer(buf.put()))) continue;
        BYTE* scan0 = nullptr;
        LONG pitch = 0;
        auto b2 = buf.try_as<IMF2DBuffer>();
        BYTE* raw = nullptr;
        if (b2 && SUCCEEDED(b2->Lock2D(&scan0, &pitch))) {
        } else if (SUCCEEDED(buf->Lock(&raw, nullptr, nullptr))) {
          scan0 = raw;
          pitch = LONG(sw * 4);
        } else continue;
        painter.Draw(scan0, pitch, crop, dst, s.fill == "blur");
        if (b2 && !raw) b2->Unlock2D(); else buf->Unlock();
        {
          const double tIn = double(std::max(outTs, nextOut) - cursor) / 1e7;  // seconds into this part (output)
          const double segLen = (g.end - g.start) / g.speed;
          double fa = 0;
          if (g.fadeIn > 0 && tIn < g.fadeIn) fa = std::max(fa, 1 - tIn / g.fadeIn);
          if (g.fadeOut > 0 && tIn > segLen - g.fadeOut) fa = std::max(fa, (tIn - (segLen - g.fadeOut)) / g.fadeOut);
          painter.Grade(g.bright, g.contrast, g.sat, fa, g.fadeColor);
        }
        painter.Text(s.text, s.textPos);
        {
          const double tOut = double(std::max(outTs, nextOut)) / 1e7;
          for (auto& tt : s.titles)
            if (tOut >= tt.start && tOut < tt.end) painter.DrawTitle(tt);
        }
        if (s.inputs) painter.Inputs(segInputs, double(ts) / 1e7);

        com_ptr<IMFMediaBuffer> ob;
        com_ptr<IMFSample> os;
        const DWORD bytes = DWORD(ow) * oh * 4;
        MFCreateMemoryBuffer(bytes, ob.put());
        BYTE* d = nullptr;
        ob->Lock(&d, nullptr, nullptr);
        memcpy(d, painter.bits, bytes);
        ob->Unlock();
        ob->SetCurrentLength(bytes);
        MFCreateSample(os.put());
        os->AddBuffer(ob.get());
        // slow-mo: each source frame lasts longer; keep timestamps on the output grid
        const int64_t t = std::max(outTs, nextOut);
        os->SetSampleTime(t);
        os->SetSampleDuration(frameDur);
        w->WriteSample(vIdx, os.get());
        nextOut = t + frameDur;
        // slow-mo: repeat the frame to fill the gap until the next source frame
        const int64_t srcFrameOut = int64_t(10'000'000.0 / srcFps / g.speed);
        for (int64_t fill = t + frameDur; fill + frameDur / 2 < outTs + srcFrameOut && g.speed < 1; fill += frameDur) {
          os->SetSampleTime(fill);
          w->WriteSample(vIdx, os.get());
          nextOut = fill + frameDur;
        }
        progress = float((doneOut + double(ts - segStart) / 1e7 / g.speed) / std::max(0.1, outDur));
      } else if (!mix.empty() && !audioDone[ai]) {
        com_ptr<IMFMediaBuffer> buf;
        if (FAILED(smp->ConvertToContiguousBuffer(buf.put()))) continue;
        BYTE* p = nullptr;
        DWORD len = 0;
        if (FAILED(buf->Lock(&p, nullptr, &len))) continue;
        const float vol = ai == 0 ? float(s.gameVol) : float(s.micVol);
        const auto* pcm = reinterpret_cast<const int16_t*>(p);
        const int64_t first = (ts - segStart) * kRate / 10'000'000;
        for (size_t i = 0; i < len / 4; ++i) {
          const int64_t f = first + int64_t(i);
          if (f < 0 || f >= int64_t(segFrames)) continue;
          mix[size_t(f) * 2] += pcm[i * 2] * vol;
          mix[size_t(f) * 2 + 1] += pcm[i * 2 + 1] * vol;
        }
        buf->Unlock();
      }
    }

    const double segOut = (g.end - g.start) / g.speed;
    if (haveAudio) {
      // speed-changed parts are silent (pitch-shifted audio sounds bad)
      const size_t frames = mix.empty() ? size_t(segOut * kRate) : mix.size() / 2;
      std::vector<float> out(frames * 2, 0.f);
      if (!mix.empty() && !g.mute) {
        const double fi = g.fadeIn * kRate, fo = g.fadeOut * kRate;
        for (size_t i = 0; i < frames; ++i) {
          double gain = g.vol;
          if (fi > 0 && i < fi) gain *= i / fi;
          if (fo > 0 && double(frames - i) < fo) gain *= double(frames - i) / fo;
          out[i * 2] = float(mix[i * 2] * gain);
          out[i * 2 + 1] = float(mix[i * 2 + 1] * gain);
        }
      }
      // music / extra audio tracks laid over this stretch of the output
      const double w0 = double(cursor) / 1e7;
      for (size_t k = 0; k < s.audio.size(); ++k) {
        auto& a = s.audio[k];
        auto& in = audioIn[k];
        if (!in) continue;
        const double ov0 = std::max(w0, a.at), ov1 = std::min(w0 + double(frames) / kRate, a.at + a.dur);
        if (ov1 <= ov0) continue;
        const size_t i0 = size_t((ov0 - w0) * kRate), i1 = std::min(frames, size_t((ov1 - w0) * kRate));
        for (size_t i = i0; i < i1; ++i) {
          const double tl = w0 + double(i) / kRate - a.at;  // seconds into the item
          double gain = a.vol;
          if (a.fadeIn > 0 && tl < a.fadeIn) gain *= tl / a.fadeIn;
          if (a.fadeOut > 0 && a.dur - tl < a.fadeOut) gain *= std::max(0.0, (a.dur - tl) / a.fadeOut);
          float l, r2;
          in->At(a.from + tl, l, r2);
          out[i * 2] += float(l * gain);
          out[i * 2 + 1] += float(r2 * gain);
        }
        in->Drop(int64_t((a.from + (ov1 - a.at)) * in->rate) - 8);
      }
      std::vector<int16_t> pcm(out.size());
      for (size_t i = 0; i < out.size(); ++i) pcm[i] = int16_t(std::clamp(out[i], -32768.f, 32767.f));
      writeAudio(pcm, cursor);
    }
    cursor += int64_t(segOut * 1e7);
    nextOut = std::max(nextOut, cursor);
    doneOut += segOut;
  }

  if (FAILED(w->Finalize())) { err = "finalize failed"; return false; }
  if (cancel) { DeleteFileW(s.out.c_str()); err = "cancelled"; return false; }
  return true;
}

}  // namespace

// ---------------- thumbnails ----------------
std::wstring ThumbPath(const std::wstring& mp4) {
  WIN32_FILE_ATTRIBUTE_DATA fa{};
  if (!GetFileAttributesExW(mp4.c_str(), GetFileExInfoStandard, &fa)) return {};
  const uint64_t size = (uint64_t(fa.nFileSizeHigh) << 32) | fa.nFileSizeLow;
  std::wstring stem = mp4.substr(mp4.find_last_of(L"\\/") + 1);
  stem = stem.substr(0, stem.find_last_of(L'.'));
  std::wstring dir = AppDataDir() + L"\\thumbs";
  CreateDirectoryW(dir.c_str(), nullptr);
  return dir + L"\\" + stem + L"_" + std::to_wstring(size) + L".jpg";
}

bool MakeThumbnail(const std::wstring& mp4, const std::wstring& jpg) {
  std::vector<DWORD> aud;
  auto r = OpenDecoder(mp4, aud);
  if (!r) return false;
  r->SetStreamSelection((DWORD)MF_SOURCE_READER_ALL_STREAMS, FALSE);
  r->SetStreamSelection((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, TRUE);
  com_ptr<IMFMediaType> ct;
  r->GetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, ct.put());
  UINT32 w = 0, hgt = 0;
  MFGetAttributeSize(ct.get(), MF_MT_FRAME_SIZE, &w, &hgt);
  if (!w || !hgt) return false;
  PROPVARIANT pv;
  InitPropVariantFromInt64(10'000'000, &pv);  // 1 s in: past any black first frame
  r->SetCurrentPosition(GUID_NULL, pv);
  PropVariantClear(&pv);
  com_ptr<IMFSample> smp;
  for (int tries = 0; tries < 120 && !smp; ++tries) {
    DWORD si, flags;
    LONGLONG ts;
    if (FAILED(r->ReadSample((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, &si, &flags, &ts, smp.put())) ||
        (flags & MF_SOURCE_READERF_ENDOFSTREAM))
      break;
  }
  if (!smp) return false;
  com_ptr<IMFMediaBuffer> buf;
  smp->ConvertToContiguousBuffer(buf.put());
  BYTE* scan0 = nullptr;
  LONG pitch = 0;
  auto b2 = buf.try_as<IMF2DBuffer>();
  BYTE* raw = nullptr;
  if (!(b2 && SUCCEEDED(b2->Lock2D(&scan0, &pitch)))) {
    if (FAILED(buf->Lock(&raw, nullptr, nullptr))) return false;
    scan0 = raw;
    pitch = LONG(w * 4);
  }
  const int tw = 384, th = int(int64_t(tw) * hgt / w) & ~1;
  Painter p;
  bool ok = p.Init(tw, th, L"", 0);
  if (ok) p.Draw(scan0, pitch, RECT{0, 0, LONG(w), LONG(hgt)});
  if (raw) buf->Unlock(); else b2->Unlock2D();
  if (!ok) return false;
  GdiFlush();

  com_ptr<IWICImagingFactory> f;
  com_ptr<IWICBitmap> bmp;
  com_ptr<IWICStream> st;
  com_ptr<IWICBitmapEncoder> enc;
  com_ptr<IWICBitmapFrameEncode> fr;
  com_ptr<IPropertyBag2> props;
  if (FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(f.put())))) return false;
  if (FAILED(f->CreateBitmapFromMemory(tw, th, GUID_WICPixelFormat32bppBGR, tw * 4, tw * th * 4, p.bits, bmp.put()))) return false;
  const std::wstring tmp = jpg + L".tmp";
  if (FAILED(f->CreateStream(st.put())) || FAILED(st->InitializeFromFilename(tmp.c_str(), GENERIC_WRITE))) return false;
  ok = SUCCEEDED(f->CreateEncoder(GUID_ContainerFormatJpeg, nullptr, enc.put())) &&
       SUCCEEDED(enc->Initialize(st.get(), WICBitmapEncoderNoCache)) &&
       SUCCEEDED(enc->CreateNewFrame(fr.put(), props.put())) && SUCCEEDED(fr->Initialize(props.get())) &&
       SUCCEEDED(fr->SetSize(tw, th)) && SUCCEEDED(fr->WriteSource(bmp.get(), nullptr)) && SUCCEEDED(fr->Commit()) &&
       SUCCEEDED(enc->Commit());
  fr = nullptr;
  enc = nullptr;
  st = nullptr;
  if (ok) ok = MoveFileExW(tmp.c_str(), jpg.c_str(), MOVEFILE_REPLACE_EXISTING) != FALSE;
  else DeleteFileW(tmp.c_str());
  return ok;
}

std::string Exporter::Start(const std::string& json) {
  if (running_) return "{\"ok\":false,\"error\":\"an export is already running\"}";
  if (th_.joinable()) th_.join();
  Spec spec;
  std::string err;
  if (!Parse(json, spec, err)) return "{\"ok\":false,\"error\":\"" + err + "\"}";
  {
    std::lock_guard lk(m_);
    error_.clear();
    out_ = spec.out;
    lossless_ = CanCopy(spec);
  }
  running_ = true;
  cancel_ = false;
  progress_ = 0;
  const bool lossless = lossless_;
  th_ = std::thread([this, spec, lossless] {
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);  // never steal from a game
    std::string err;
    bool ok;
    if (lossless) {
      std::vector<std::pair<double, double>> ranges;
      for (auto& g : spec.segs) ranges.push_back({g.start, g.end});
      ok = ClipWriter::Concat(spec.segs[0].src, spec.out, ranges, &progress_, &cancel_);
      if (!ok) err = cancel_ ? "cancelled" : "lossless export failed";
    } else {
      ok = ReEncode(spec, progress_, cancel_, err);
    }
    Log("Export %s: %s %s", ok ? "done" : "FAILED", Utf8(spec.out).c_str(), err.c_str());
    {
      std::lock_guard lk(m_);
      error_ = ok ? "" : err;
    }
    progress_ = ok ? 1.f : progress_.load();
    running_ = false;
    CoUninitialize();
  });
  return std::string("{\"ok\":true,\"lossless\":") + (lossless ? "true" : "false") + "}";
}

std::string Exporter::Status() {
  std::lock_guard lk(m_);
  std::ostringstream o;
  o << "{\"running\":" << (running_ ? "true" : "false") << ",\"progress\":" << progress_.load()
    << ",\"lossless\":" << (lossless_ ? "true" : "false") << ",\"error\":\"" << JsonEscape(Wide(error_))
    << "\",\"out\":\"" << JsonEscape(out_) << "\"}";
  return o.str();
}

void Exporter::Cancel() { cancel_ = true; }

Exporter::~Exporter() {
  cancel_ = true;
  if (th_.joinable()) th_.join();
}
