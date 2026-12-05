#include <shlobj.h>
#include "Motion.h"
#include "Denoise.h"
#include "Exporter.h"
#include "Mp4Timing.h"
#include "StudioTiming.h"
#include "StudioLimiter.h"

#include <propvarutil.h>
#include <algorithm>
#include <climits>
#include <cstring>
#include <deque>
#include <map>
#include <mutex>
#include <set>
#include <thread>
#include <memory>
#include <tuple>
#include <cmath>
#include <sstream>
#include <stdexcept>
#include <winrt/Windows.Data.Json.h>
#include "JsonUtil.h"
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Foundation.h>

#include "ClipWriter.h"
#include "Settings.h"

#include <wincodec.h>
#include <ppl.h>
#include <complex>
#include <chrono>
#include <functional>
#include <condition_variable>
#include "GpuFx.h"
#include <atomic>

// ---- multi-core helper: run f(from, to) over [0, n) in bands, one per CPU core ----
static std::atomic<bool> g_multicore{true};
static std::mutex g_rendM;
static std::string g_renderer;  // what drew the last export, shown in the app
static std::string g_stats = "{}";  // speed of the last export (JSON)
template <class F> static void ParRows(int n, F&& f) {
  static const int cores = std::max(1u, std::thread::hardware_concurrency());
  if (!g_multicore || n < 64 || cores == 1) { f(0, n); return; }
  const int parts = std::min(cores * 2, n / 16);
  concurrency::parallel_for(0, parts, [&](int i) { f(int(int64_t(n) * i / parts), int(int64_t(n) * (i + 1) / parts)); });
}

using namespace winrt::Windows::Data::Json;

// readable text for whatever was thrown (so the app can show it instead of the recorder dying)
std::string DescribeException() {
  try {
    throw;
  } catch (const winrt::hresult_error& e) {
    char b[64];
    snprintf(b, sizeof(b), " (0x%08X)", (unsigned)e.code().value);
    return Utf8(std::wstring(e.message())) + b;
  } catch (const std::exception& e) {
    return std::string(e.what());
  } catch (...) {
    return "unknown error";
  }
}

namespace {

using studio::Kf;

Kf ParseKf(const winrt::Windows::Data::Json::JsonObject& o) {
  using namespace winrt::Windows::Data::Json;
  Kf f;
  if (!o.HasKey(L"kf") || o.GetNamedValue(L"kf").ValueType() != JsonValueType::Object) return f;
  for (auto kv : o.GetNamedObject(L"kf")) {
    if (kv.Value().ValueType() != JsonValueType::Array) continue;
    std::vector<std::pair<double, double>> v;
    for (auto e : kv.Value().GetArray())
      if (e.ValueType() == JsonValueType::Array && e.GetArray().Size() >= 2)
        v.push_back({e.GetArray().GetNumberAt(0), e.GetArray().GetNumberAt(1)});
    std::sort(v.begin(), v.end());
    if (!v.empty()) f.k[winrt::to_string(kv.Key())] = std::move(v);
  }
  if (o.HasKey(L"kfEase")) {
    const auto ease = o.GetNamedValue(L"kfEase");
    if (ease.ValueType() == JsonValueType::String) f.linear = ease.GetString() == L"linear";
    else if (ease.ValueType() == JsonValueType::Array && ease.GetArray().Size() == 4) {
      const auto points = ease.GetArray();
      std::array<double, 4> curve{};
      for (uint32_t i = 0; i < curve.size(); ++i) {
        const auto point = points.GetAt(i);
        if (point.ValueType() != JsonValueType::Number) return f;
        curve[i] = point.GetNumber();
        if (!std::isfinite(curve[i]) || curve[i] < 0 || curve[i] > 1) return f;
      }
      f.bezier = curve;
    }
  }
  return f;
}

struct Segment {
  std::wstring src;
  double start = 0, end = 0, speed = 1;
  // Studio extras (defaults = untouched)
  double vol = 1;
  bool mute = false;
  double fadeIn = 0, fadeOut = 0;  // seconds of dip-to-colour at the start / end
  COLORREF fadeColor = RGB(0, 0, 0);
  double opacity = 1;  // gameplay visibility against black
  double zoom = 1, panX = -1, panY = 0.5;  // panX < 0 = use the global cropX
  Kf kf;  // zoom / panX / panY over the clip's source time
  double bright = 1, contrast = 1, sat = 1;
  // colour page
  double exposure = 0, temp = 0, tint = 0, hi = 0, sh = 0, vib = 0, splitAmt = 0;
  double splitSh[3] = {0, 0, 0}, splitHi[3] = {0, 0, 0};  // tint offsets per channel (B, G, R order)
  // effects
  double blur = 0, sharpen = 0, vignette = 0, shake = 0, glow = 0, chroma = 0;
  double grain = 0, letterbox = 0, pixelate = 0, posterize = 0;
  double mblur = 0, glitch = 0, zblur = 0, vhs = 0, pop = 0, popHue = 0;
  int mirror = 0;          // 0 off, 1 flip left-right, 2 flip upside-down, 3 symmetric
  double freeze = 0;       // > 0: hold the first frame for this many seconds
  bool reverse = false;    // play backwards
  bool smooth = false;     // smooth slow-mo: make in-between frames where the clip is slowed down
  double shutter = 0;      // real motion blur along the movement (0 off, 0.5 = film camera, 1 = heavy)
  bool flash = false, punch = false;
  std::vector<double> kills;  // source seconds of kills (for flash / punch)
  bool FxPlain() const {
    return exposure == 0 && temp == 0 && tint == 0 && hi == 0 && sh == 0 && vib == 0 && splitAmt == 0 && blur == 0 &&
           sharpen == 0 && vignette == 0 && shake == 0 && glow == 0 && chroma == 0 && grain == 0 && letterbox == 0 &&
           pixelate == 0 && posterize == 0 && mblur == 0 && glitch == 0 && zblur == 0 && vhs == 0 && pop == 0 &&
           mirror == 0 && freeze == 0 && !reverse && !flash && !punch && shutter == 0;
  }
  std::vector<std::pair<double, double>> ramp;  // speed keyframes: (source seconds, speed)
  std::string slowAudio = "tape";  // sound where speed != 1: tape (slowed, deeper) | stretch (keeps pitch) | mute
  std::string trType;                           // transition into the NEXT segment ("" = cut)
  double trDur = 0;
  std::string trEase = "inout";
  std::string trAudio;  // sound across the transition: cross | dip | cut ("" = by type)
  bool Plain() const {
    return FxPlain() && ramp.empty() && trType.empty() && vol == 1 && !mute && fadeIn == 0 && fadeOut == 0 && opacity == 1 && zoom == 1 && panX < 0 && panY == 0.5 && kf.Empty() && bright == 1 &&
           contrast == 1 && sat == 1;
  }
};

struct Title {
  std::wstring text;
  double start = 0, end = 0;  // output seconds
  std::string pos = "bottom";  // top | center | bottom | custom (x, y)
  double size = 7;
  COLORREF color = RGB(255, 255, 255);
  bool box = false;
  std::string style = "outline";  // outline | box | shadow | plain | killfeed | card
  std::wstring font = L"Segoe UI";
  bool bold = true;
  double x = 0.5, y = 0.5;
  COLORREF outline = RGB(0, 0, 0), boxColor = RGB(0, 0, 0);
  double outlineW = 1, boxAlpha = 0.6;
  std::string animIn = "none", animOut = "none";
  Kf kf;  // x / y / size
  int hlStart = 0, hlLen = 0;  // subtitles: the word being spoken, in another colour (one line)
  COLORREF hlColor = RGB(254, 206, 18);
  bool hlBox = false;                    // TikTok style: a filled box behind the spoken word
  COLORREF hlBoxColor = RGB(254, 206, 18);
  double hlPop = 0;                      // the spoken word pops bigger (0 = off, 0.25 = 25%)
};

struct FxRegion {  // effects on a stretch of the timeline (A -> B), eased in and out
  std::wstring targetOverlay;
  double start = 0, end = 0, duration = 0, rampIn = 0.2, rampOut = 0.2;
  double strength = 1, lightFlash = 0;
  bool mix = false;
  Kf kf;
  double blur = 0, sharpen = 0, glow = 0, vignette = 0, shake = 0, chroma = 0, zoom = 1, panX = 0, panY = 0;
  double grain = 0, letterbox = 0, pixelate = 0, posterize = 0;
  double mblur = 0, glitch = 0, zblur = 0, vhs = 0, pop = 0, popHue = 0;
  double exposure = 0, temp = 0, tint = 0, hi = 0, sh = 0, vib = 0, contrast = 1, sat = 1, splitAmt = 0;
  double splitSh[3] = {0, 0, 0}, splitHi[3] = {0, 0, 0};
};

struct AudioItem {  // music / sound effects, placed on the output timeline
  std::wstring src;
  double at = 0, from = 0, dur = 0, vol = 1, fadeIn = 0, fadeOut = 0;
  bool sfx = false;  // SFX bus (never ducked) instead of the music bus
  bool voice = false;  // a recorded voiceover: mic bus level, never ducked, lowers game + music
};

struct OverlayLook {
  double blur, bright, contrast, sat, glow, shake;
  bool Active() const { return blur > 0 || bright != 1 || contrast != 1 || sat != 1 || glow > 0; }
};

struct Overlay {  // V2 / V3: picture-in-picture video, facecam, image or logo
  std::wstring id, src;
  bool image = false, webcam = false;
  double at = 0, from = 0, dur = 0, duration = 0;  // visible length and original fade envelope
  double x = 0.8, y = 0.2, w = 0.3;  // centre (fraction of canvas) and width (fraction of canvas width)
  double opacity = 1, radius = 0, borderW = 0;  // radius / border as fraction of the overlay's short side
  COLORREF border = RGB(255, 255, 255);
  double vol = 1, fadeIn = 0, fadeOut = 0;
  bool mute = false;
  int layer = 2;
  // effects (all off by default): rotation in degrees (+ spin per second), flips, colour, blur, glow, drop shadow
  double rot = 0, spin = 0, blur = 0, bright = 1, contrast = 1, sat = 1;
  bool flipH = false, flipV = false;
  double glow = 0, shake = 0, shadowOpacity = 0, shadowBlur = 0, shadowX = 0, shadowY = 0;  // px at 1080p
  COLORREF glowColor = RGB(255, 255, 255), shadowColor = RGB(0, 0, 0);
  std::string anim = "none";  // entrance: none | pop | slide | spin
  double animDur = 0.4;
  Kf kf;  // overlay-local seconds
  double FadeAt(double lt) const {
    return studio::OverlayFade(lt, duration, fadeIn, fadeOut);
  }
  double OpacityAt(double lt) const {
    return studio::OverlayOpacity(kf, lt, opacity, FadeAt(lt));
  }
  OverlayLook LookAt(double lt) const {
    return { std::clamp(kf.At("blur", lt, blur), 0.0, 100.0),
             std::clamp(kf.At("bright", lt, bright), 0.0, 3.0),
             std::clamp(kf.At("contrast", lt, contrast), 0.0, 3.0),
             std::clamp(kf.At("sat", lt, sat), 0.0, 3.0),
             std::clamp(kf.At("glow", lt, glow), 0.0, 150.0),
             std::clamp(kf.At("shake", lt, shake), 0.0, 1.0) };
  }
  bool Fancy(const OverlayLook& look) const {
    return rot != 0 || spin != 0 || look.Active() || flipH || flipV || shadowOpacity > 0 || anim != "none";
  }
};

struct Spec {
  std::wstring out;
  bool selectedRange = false;
  double rangeStart = 0, rangeEnd = 0;
  std::vector<Segment> segs;
  std::string aspect = "original";
  double cropX = 0.5;
  std::wstring text;
  std::string textPos = "bottom";
  double textSize = 7;  // % of output height
  double gameVol = 1, micVol = 1, masterVol = 1;
  std::array<std::vector<std::pair<double, double>>, 4> audioAutomation;
  double limiterCeiling = 0;  // linear gain, zero disables it
  double micClean = 0;  // mic noise removal strength (0 off)
  int size = 0, maxFps = 0;
  double targetMB = 0;
  uint32_t bitrateKbps = 0;
  bool exact = false;  // frame-exact cuts: re-encode instead of snapping to keyframes
  bool inputs = false; // burn the input overlay (keys + mouse) into the video
  double inputsX = 0.015, inputsY = 0.027, inputsScale = 1;  // its bottom-left corner (share of the frame) and size
  int width = 0, height = 0;   // exact canvas (Studio); 0 = derive from aspect + size
  std::string fill = "crop";   // crop | fit | blur | split | camtop  (how the source fills the canvas)
  double camBand = 0.32;       // camtop: share of the height kept for the face cam at the top
  std::vector<Title> titles;
  std::vector<AudioItem> audio;
  double fadeStart = 0, fadeEnd = 0;  // whole-video fade from / to black (video + all audio)
  bool fadeMusic = true;
  std::vector<Overlay> overlays;
  std::vector<studio::CameraCut> cameraCuts;
  std::vector<studio::AudioCensor> audioCensors;
  double musicVol = 1, sfxVol = 1;  // bus levels (game / mic use gameVol / micVol)
  double micDuckStep = 0;
  std::vector<uint8_t> micDuckGains;
  double voiceDuckStep = 0;
  std::vector<uint8_t> voiceDuckGains;  // game + music level under the voiceover (255 = full)
  bool duck = false;
  double duckLevel = 0.3;  // music level while game sound / voice is playing
  double cutFade = 0;      // tiny audio fade at plain cuts (no pops)
  std::vector<FxRegion> fxRegions;
  struct Censor {  // blur / pixelate / black box (normalized to its target surface)
    std::wstring targetOverlay;
    double start = 0, end = 0, x = 0, y = 0, w = 0, h = 0, amount = 0.6;
    std::string mode = "blur";
    bool round = false;
    Kf kf;  // x / y / w / h
  };
  std::vector<Censor> censors;
  struct Viz {  // sound visualizer: bar heights worked out by the app (fps frames x bars, 0..255)
    double start = 0, end = 0, x = 0, y = 0, w = 0, h = 0, fps = 30;
    std::string style = "mirror";  // bars | mirror | vertical | circle | wave
    int bars = 48;
    std::vector<uint8_t> data;
    Kf kf;  // x / y / w / h
    double thick = 0.6, opacity = 1;  // bar width as a share of its slot
    bool round = true;
    uint32_t color = 0xE0234E, outlineColor = 0xFFFFFF, glowColor = 0xE0234E, shadowColor = 0;
    double outline = 0, glow = 0, shadowX = 0, shadowY = 0, shadowBlur = 0, shadowOpacity = 0;  // px at 1080p
  };
  std::vector<Viz> vizzes;
  std::string render = "auto";  // effects on: "auto" (GPU, CPU if it fails), "gpu", "cpu"
  std::vector<double> pulses;  // output seconds of music beats (zoom bump)
  double pulseAmt = 0, pulseFlash = 0, pulseShake = 0;  // what each beat does: zoom bump, white flash, camera kick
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
  auto in = JsonAsObject(root.GetNamedValue(L"inputs"));
  if (in.HasKey(L"keys"))
    for (auto v : in.GetNamedArray(L"keys")) {
      auto a = JsonAsArray(v);
      if (a.Size() < 3) continue;
      d.keys[Utf8(std::wstring(a.GetStringAt(1)))].push_back({a.GetNumberAt(0), a.GetNumberAt(2) != 0});
    }
  if (in.HasKey(L"mouse"))
    for (auto v : in.GetNamedArray(L"mouse")) {
      auto a = JsonAsArray(v);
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
  if (o.HasKey(L"rangeStart") || o.HasKey(L"rangeEnd")) {
    s.selectedRange = true;
    s.rangeStart = Num(o, L"rangeStart", -1);
    s.rangeEnd = Num(o, L"rangeEnd", -1);
    if (!std::isfinite(s.rangeStart) || !std::isfinite(s.rangeEnd) || s.rangeStart < 0 || s.rangeEnd <= s.rangeStart) {
      err = "Invalid selected export range";
      return false;
    }
  }
  if (o.HasKey(L"segments") && o.GetNamedValue(L"segments").ValueType() == JsonValueType::Array) {
    for (auto v : o.GetNamedArray(L"segments")) {
      if (v.ValueType() != JsonValueType::Object) continue;
      auto so = JsonAsObject(v);  // (GetObject clashes with a windows.h macro)
      Segment g;
      g.src = Str(so, L"src");
      g.start = std::max(0.0, Num(so, L"start", 0));
      g.end = Num(so, L"end", 0);
      g.speed = std::clamp(Num(so, L"speed", 1), 0.25, 4.0);
      g.freeze = std::clamp(Num(so, L"freeze", 0), 0.0, 30.0);
      g.reverse = so.HasKey(L"reverse") && so.GetNamedValue(L"reverse").ValueType() == JsonValueType::Boolean && so.GetNamedBoolean(L"reverse");
      g.smooth = so.HasKey(L"smooth") && so.GetNamedValue(L"smooth").ValueType() == JsonValueType::Boolean && so.GetNamedBoolean(L"smooth");
      g.shutter = std::clamp(Num(so, L"shutter", 0), 0.0, 1.0);
      {
        const std::string sa = Utf8(Str(so, L"slowAudio"));
        if (sa == "mute" || sa == "stretch" || sa == "tape") g.slowAudio = sa;
      }
      g.vol = std::clamp(Num(so, L"volume", 100), 0.0, 300.0) / 100;
      g.mute = so.HasKey(L"mute") && so.GetNamedValue(L"mute").ValueType() == JsonValueType::Boolean && so.GetNamedBoolean(L"mute");
      g.fadeIn = std::clamp(Num(so, L"fadeIn", 0), 0.0, 10.0);
      g.fadeOut = std::clamp(Num(so, L"fadeOut", 0), 0.0, 10.0);
      g.fadeColor = Str(so, L"fadeColor") == L"white" ? RGB(255, 255, 255) : RGB(0, 0, 0);
      g.opacity = std::clamp(Num(so, L"opacity", 1), 0.0, 1.0);
      g.zoom = std::clamp(Num(so, L"zoom", 1), 1.0, 4.0);
      g.panX = so.HasKey(L"panX") ? std::clamp(Num(so, L"panX", 0.5), 0.0, 1.0) : -1;
      g.panY = std::clamp(Num(so, L"panY", 0.5), 0.0, 1.0);
      g.kf = ParseKf(so);
      g.bright = std::clamp(Num(so, L"brightness", 1), 0.0, 3.0);
      g.contrast = std::clamp(Num(so, L"contrast", 1), 0.0, 3.0);
      g.sat = std::clamp(Num(so, L"saturation", 1), 0.0, 3.0);
      if (so.HasKey(L"ramp") && so.GetNamedValue(L"ramp").ValueType() == JsonValueType::Array)
        for (auto kv : so.GetNamedArray(L"ramp")) {
          if (kv.ValueType() != JsonValueType::Array) continue;
          auto a = JsonAsArray(kv);
          if (a.Size() >= 2) g.ramp.push_back({a.GetNumberAt(0), std::clamp(a.GetNumberAt(1), 0.1, 8.0)});
        }
      std::sort(g.ramp.begin(), g.ramp.end());
      if (so.HasKey(L"color") && so.GetNamedValue(L"color").ValueType() == JsonValueType::Object) {
        auto c = so.GetNamedObject(L"color");
        g.exposure = std::clamp(Num(c, L"exposure", 0), -3.0, 3.0);
        g.temp = std::clamp(Num(c, L"temp", 0), -1.0, 1.0);
        g.tint = std::clamp(Num(c, L"tint", 0), -1.0, 1.0);
        g.hi = std::clamp(Num(c, L"highlights", 0), -1.0, 1.0);
        g.sh = std::clamp(Num(c, L"shadows", 0), -1.0, 1.0);
        g.vib = std::clamp(Num(c, L"vibrance", 0), -1.0, 1.0);
        g.splitAmt = std::clamp(Num(c, L"splitAmount", 0), 0.0, 1.0);
        auto offs = [&](const wchar_t* k, double* o) {  // colour -> offset from its own grey
          const std::wstring hx = Str(c, k);
          if (hx.size() != 7) return;
          const unsigned v = std::wcstoul(hx.c_str() + 1, nullptr, 16);
          const double r = ((v >> 16) & 255) / 255.0, gg = ((v >> 8) & 255) / 255.0, b = (v & 255) / 255.0, m = (r + gg + b) / 3;
          o[0] = b - m; o[1] = gg - m; o[2] = r - m;
        };
        offs(L"splitShadows", g.splitSh);
        offs(L"splitHighlights", g.splitHi);
      }
      if (so.HasKey(L"fx") && so.GetNamedValue(L"fx").ValueType() == JsonValueType::Object) {
        auto f = so.GetNamedObject(L"fx");
        g.blur = std::clamp(Num(f, L"blur", 0), 0.0, 1.0);
        g.sharpen = std::clamp(Num(f, L"sharpen", 0), 0.0, 1.0);
        g.vignette = std::clamp(Num(f, L"vignette", 0), 0.0, 1.0);
        g.shake = std::clamp(Num(f, L"shake", 0), 0.0, 1.0);
        g.glow = std::clamp(Num(f, L"glow", 0), 0.0, 1.0);
        g.chroma = std::clamp(Num(f, L"chroma", 0), 0.0, 1.0);
        g.grain = std::clamp(Num(f, L"grain", 0), 0.0, 1.0);
        g.letterbox = std::clamp(Num(f, L"letterbox", 0), 0.0, 1.0);
        g.pixelate = std::clamp(Num(f, L"pixelate", 0), 0.0, 1.0);
        g.posterize = std::clamp(Num(f, L"posterize", 0), 0.0, 1.0);
        g.mblur = std::clamp(Num(f, L"motionBlur", 0), 0.0, 1.0);
        g.glitch = std::clamp(Num(f, L"glitch", 0), 0.0, 1.0);
        g.zblur = std::clamp(Num(f, L"zoomBlur", 0), 0.0, 1.0);
        g.vhs = std::clamp(Num(f, L"vhs", 0), 0.0, 1.0);
        g.pop = std::clamp(Num(f, L"colorPop", 0), 0.0, 1.0);
        g.popHue = std::fmod(std::fmod(Num(f, L"popHue", 0), 360.0) + 360.0, 360.0);
        const std::wstring mr = Str(f, L"mirror");
        g.mirror = mr == L"h" ? 1 : mr == L"v" ? 2 : mr == L"sym" ? 3 : 0;
        g.flash = f.HasKey(L"flash") && f.GetNamedValue(L"flash").ValueType() == JsonValueType::Boolean && f.GetNamedBoolean(L"flash");
        g.punch = f.HasKey(L"punch") && f.GetNamedValue(L"punch").ValueType() == JsonValueType::Boolean && f.GetNamedBoolean(L"punch");
      }
      if (so.HasKey(L"kills") && so.GetNamedValue(L"kills").ValueType() == JsonValueType::Array)
        for (auto kv : so.GetNamedArray(L"kills"))
          if (kv.ValueType() == JsonValueType::Number) g.kills.push_back(kv.GetNumber());
      if (so.HasKey(L"transition") && so.GetNamedValue(L"transition").ValueType() == JsonValueType::Object) {
        auto t = so.GetNamedObject(L"transition");
        g.trType = Utf8(Str(t, L"type"));
        g.trDur = std::clamp(Num(t, L"dur", 0.5), 0.0, 5.0);
        g.trEase = Utf8(Str(t, L"ease"));
        g.trAudio = Utf8(Str(t, L"audio"));
        if (g.trDur < 0.04) g.trType.clear();
      }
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
  s.micClean = std::clamp(Num(o, L"micClean", 0), 0.0, 1.0);
  s.size = (int)Num(o, L"size", 0);
  s.maxFps = (int)Num(o, L"maxFps", 0);
  s.targetMB = Num(o, L"targetMB", 0);
  s.bitrateKbps = (uint32_t)Num(o, L"bitrateKbps", 0);
  s.width = std::clamp((int)Num(o, L"width", 0), 0, 7680) & ~1;
  s.height = std::clamp((int)Num(o, L"height", 0), 0, 7680) & ~1;
  if (s.width < 64 || s.height < 64) s.width = s.height = 0;
  s.fill = Utf8(Str(o, L"fill"));
  if (s.fill != "fit" && s.fill != "blur" && s.fill != "split" && s.fill != "camtop") s.fill = "crop";
  s.camBand = std::clamp(Num(o, L"camBand", 0.32), 0.1, 0.7);
  auto hexColor = [](const std::wstring& h) -> COLORREF {
    if (h.size() != 7 || h[0] != L'#') return RGB(255, 255, 255);
    const unsigned v = std::wcstoul(h.c_str() + 1, nullptr, 16);
    return RGB((v >> 16) & 255, (v >> 8) & 255, v & 255);
  };
  if (o.HasKey(L"titles") && o.GetNamedValue(L"titles").ValueType() == JsonValueType::Array)
    for (auto v : o.GetNamedArray(L"titles")) {
      if (v.ValueType() != JsonValueType::Object) continue;
      auto to = JsonAsObject(v);
      Title t;
      t.text = Str(to, L"text");
      t.start = Num(to, L"start", 0);
      t.end = Num(to, L"end", 0);
      t.pos = Utf8(Str(to, L"pos"));
      t.size = std::clamp(Num(to, L"size", 7), 2.0, 25.0);
      t.color = hexColor(Str(to, L"color"));
      t.style = Utf8(Str(to, L"style"));
      if (t.style.empty()) t.style = "outline";
      t.box = t.style == "box";
      if (!Str(to, L"font").empty()) t.font = Str(to, L"font");
      t.bold = !(to.HasKey(L"bold") && to.GetNamedValue(L"bold").ValueType() == JsonValueType::Boolean && !to.GetNamedBoolean(L"bold"));
      t.x = std::clamp(Num(to, L"x", 0.5), 0.0, 1.0);
      t.y = std::clamp(Num(to, L"y", 0.5), 0.0, 1.0);
      if (Str(to, L"outline").size() == 7) t.outline = hexColor(Str(to, L"outline"));
      if (Str(to, L"boxColor").size() == 7) t.boxColor = hexColor(Str(to, L"boxColor"));
      t.outlineW = std::clamp(Num(to, L"outlineW", 1), 0.0, 4.0);
      t.boxAlpha = std::clamp(Num(to, L"boxAlpha", 0.6), 0.0, 1.0);
      t.animIn = Utf8(Str(to, L"animIn"));
      t.animOut = Utf8(Str(to, L"animOut"));
      t.kf = ParseKf(to);
      t.hlStart = std::max(0, (int)Num(to, L"hlStart", 0));
      t.hlLen = std::max(0, (int)Num(to, L"hlLen", 0));
      if (Str(to, L"hlColor").size() == 7) t.hlColor = hexColor(Str(to, L"hlColor"));
      if (Str(to, L"hlBox").size() == 7) { t.hlBox = true; t.hlBoxColor = hexColor(Str(to, L"hlBox")); }
      t.hlPop = std::clamp(Num(to, L"hlPop", 0), 0.0, 1.0);
      if (!t.text.empty() && t.end > t.start) s.titles.push_back(t);
    }
  if (o.HasKey(L"audio") && o.GetNamedValue(L"audio").ValueType() == JsonValueType::Array)
    for (auto v : o.GetNamedArray(L"audio")) {
      if (v.ValueType() != JsonValueType::Object) continue;
      auto ao = JsonAsObject(v);
      AudioItem a;
      a.src = Str(ao, L"src");
      a.at = std::max(0.0, Num(ao, L"at", 0));
      a.from = std::max(0.0, Num(ao, L"from", 0));
      a.dur = Num(ao, L"dur", 0);
      a.vol = std::clamp(Num(ao, L"volume", 100), 0.0, 300.0) / 100;
      a.fadeIn = std::clamp(Num(ao, L"fadeIn", 0), 0.0, 30.0);
      a.fadeOut = std::clamp(Num(ao, L"fadeOut", 0), 0.0, 30.0);
      a.sfx = Str(ao, L"track") == L"sfx";
      a.voice = Str(ao, L"track") == L"voice";
      if (!a.src.empty() && a.dur > 0.05) s.audio.push_back(a);
    }
  auto boolOf = [&](JsonObject const& x, const wchar_t* k) {
    return x.HasKey(k) && x.GetNamedValue(k).ValueType() == JsonValueType::Boolean && x.GetNamedBoolean(k);
  };
  if (o.HasKey(L"overlays") && o.GetNamedValue(L"overlays").ValueType() == JsonValueType::Array)
    for (auto v : o.GetNamedArray(L"overlays")) {
      if (v.ValueType() != JsonValueType::Object) continue;
      auto ov = JsonAsObject(v);
      Overlay x;
      x.id = Str(ov, L"id");
      x.src = Str(ov, L"src");
      x.image = boolOf(ov, L"image");
      x.webcam = !x.image && boolOf(ov, L"webcam");
      x.at = std::max(0.0, Num(ov, L"at", 0));
      x.from = std::max(0.0, Num(ov, L"from", 0));
      x.dur = Num(ov, L"dur", 0);
      x.duration = std::max(x.dur, Num(ov, L"duration", x.dur));
      x.x = std::clamp(Num(ov, L"x", 0.5), -1.0, 2.0);
      x.y = std::clamp(Num(ov, L"y", 0.5), -1.0, 2.0);
      x.w = std::clamp(Num(ov, L"w", 0.3), 0.02, 2.0);
      x.opacity = std::clamp(Num(ov, L"opacity", 1), 0.0, 1.0);
      x.radius = std::clamp(Num(ov, L"radius", 0), 0.0, 0.5);
      x.borderW = std::clamp(Num(ov, L"borderW", 0), 0.0, 0.2);
      if (Str(ov, L"border").size() == 7) x.border = hexColor(Str(ov, L"border"));
      x.vol = std::clamp(Num(ov, L"volume", 100), 0.0, 300.0) / 100;
      x.mute = boolOf(ov, L"mute");
      x.fadeIn = std::clamp(Num(ov, L"fadeIn", 0), 0.0, 10.0);
      x.fadeOut = std::clamp(Num(ov, L"fadeOut", 0), 0.0, 10.0);
      x.rot = std::clamp(Num(ov, L"rot", 0), -3600.0, 3600.0);
      x.spin = std::clamp(Num(ov, L"spin", 0), -1440.0, 1440.0);
      x.flipH = boolOf(ov, L"flipH");
      x.flipV = boolOf(ov, L"flipV");
      x.blur = std::clamp(Num(ov, L"blur", 0), 0.0, 100.0);
      x.bright = std::clamp(Num(ov, L"bright", 1), 0.0, 3.0);
      x.contrast = std::clamp(Num(ov, L"contrast", 1), 0.0, 3.0);
      x.sat = std::clamp(Num(ov, L"sat", 1), 0.0, 3.0);
      x.glow = std::clamp(Num(ov, L"glow", 0), 0.0, 150.0);
      x.shake = std::clamp(Num(ov, L"shake", 0), 0.0, 1.0);
      if (Str(ov, L"glowColor").size() == 7) x.glowColor = hexColor(Str(ov, L"glowColor"));
      x.shadowOpacity = std::clamp(Num(ov, L"shadowOpacity", 0), 0.0, 1.0);
      x.shadowBlur = std::clamp(Num(ov, L"shadowBlur", 0), 0.0, 150.0);
      x.shadowX = std::clamp(Num(ov, L"shadowX", 0), -300.0, 300.0);
      x.shadowY = std::clamp(Num(ov, L"shadowY", 0), -300.0, 300.0);
      if (Str(ov, L"shadowColor").size() == 7) x.shadowColor = hexColor(Str(ov, L"shadowColor"));
      x.anim = Utf8(Str(ov, L"anim"));
      if (x.anim != "pop" && x.anim != "slide" && x.anim != "spin") x.anim = "none";
      x.animDur = std::clamp(Num(ov, L"animDur", 0.4), 0.05, 5.0);
      x.kf = ParseKf(ov);
      x.layer = (int)Num(ov, L"layer", 2);
      if (!x.src.empty() && x.dur > 0.05) s.overlays.push_back(x);
    }
  std::stable_sort(s.overlays.begin(), s.overlays.end(), [](const Overlay& a, const Overlay& b) { return a.layer < b.layer; });
  if (o.HasKey(L"cameraCuts") && o.GetNamedValue(L"cameraCuts").ValueType() == JsonValueType::Array) {
    for (const auto value : o.GetNamedArray(L"cameraCuts")) {
      if (s.cameraCuts.size() >= 10000) break;
      if (value.ValueType() != JsonValueType::Object) continue;
      const auto cut = JsonAsObject(value);
      const double time = Num(cut, L"t", -1), mode = Num(cut, L"mode", 0);
      if (std::isfinite(time) && time >= 0 && (mode == 1 || mode == 2 || mode == 3))
        s.cameraCuts.push_back({time, int(mode)});
    }
    std::stable_sort(s.cameraCuts.begin(), s.cameraCuts.end(),
      [](const auto& a, const auto& b) { return a.time < b.time; });
  }
  if (o.HasKey(L"fxRegions") && o.GetNamedValue(L"fxRegions").ValueType() == JsonValueType::Array)
    for (auto v : o.GetNamedArray(L"fxRegions")) {
      if (v.ValueType() != JsonValueType::Object) continue;
      auto r = JsonAsObject(v);
      FxRegion x;
      x.targetOverlay = Str(r, L"targetOverlay");
      x.start = Num(r, L"start", 0);
      x.end = Num(r, L"end", 0);
      x.duration = std::max(x.end - x.start, Num(r, L"duration", 0));
      x.strength = std::clamp(Num(r, L"strength", 1), 0.0, 1.0);
      x.mix = Str(r, L"blend") == L"mix";
      x.lightFlash = std::clamp(Num(r, L"lightFlash", 0), 0.0, 1.0);
      x.kf = ParseKf(r);
      x.rampIn = std::clamp(Num(r, L"rampIn", 0.2), 0.0, 10.0);
      x.rampOut = std::clamp(Num(r, L"rampOut", 0.2), 0.0, 10.0);
      x.blur = std::clamp(Num(r, L"blur", 0), 0.0, 1.0);
      x.sharpen = std::clamp(Num(r, L"sharpen", 0), 0.0, 1.0);
      x.glow = std::clamp(Num(r, L"glow", 0), 0.0, 1.0);
      x.vignette = std::clamp(Num(r, L"vignette", 0), 0.0, 1.0);
      x.shake = std::clamp(Num(r, L"shake", 0), 0.0, 1.0);
      x.chroma = std::clamp(Num(r, L"chroma", 0), 0.0, 1.0);
      x.zoom = std::clamp(Num(r, L"zoom", 1), 1.0, 3.0);
      x.grain = std::clamp(Num(r, L"grain", 0), 0.0, 1.0);
      x.letterbox = std::clamp(Num(r, L"letterbox", 0), 0.0, 1.0);
      x.pixelate = std::clamp(Num(r, L"pixelate", 0), 0.0, 1.0);
      x.posterize = std::clamp(Num(r, L"posterize", 0), 0.0, 1.0);
      x.mblur = std::clamp(Num(r, L"motionBlur", 0), 0.0, 1.0);
      x.glitch = std::clamp(Num(r, L"glitch", 0), 0.0, 1.0);
      x.zblur = std::clamp(Num(r, L"zoomBlur", 0), 0.0, 1.0);
      x.vhs = std::clamp(Num(r, L"vhs", 0), 0.0, 1.0);
      x.pop = std::clamp(Num(r, L"colorPop", 0), 0.0, 1.0);
      x.popHue = std::fmod(std::fmod(Num(r, L"popHue", 0), 360.0) + 360.0, 360.0);
      x.panX = std::clamp(Num(r, L"panX", 0), -1.0, 1.0);
      x.panY = std::clamp(Num(r, L"panY", 0), -1.0, 1.0);
      x.splitAmt = std::clamp(Num(r, L"splitAmount", 0), 0.0, 1.0);
      auto offs = [&](const wchar_t* k, double* o) {
        const std::wstring hx = Str(r, k);
        if (hx.size() != 7) return;
        const unsigned v = std::wcstoul(hx.c_str() + 1, nullptr, 16);
        const double rr = ((v >> 16) & 255) / 255.0, gg = ((v >> 8) & 255) / 255.0, b = (v & 255) / 255.0, m = (rr + gg + b) / 3;
        o[0] = b - m; o[1] = gg - m; o[2] = rr - m;
      };
      offs(L"splitShadows", x.splitSh);
      offs(L"splitHighlights", x.splitHi);
      x.exposure = std::clamp(Num(r, L"exposure", 0), -3.0, 3.0);
      x.temp = std::clamp(Num(r, L"temp", 0), -1.0, 1.0);
      x.tint = std::clamp(Num(r, L"tint", 0), -1.0, 1.0);
      x.hi = std::clamp(Num(r, L"highlights", 0), -1.0, 1.0);
      x.sh = std::clamp(Num(r, L"shadows", 0), -1.0, 1.0);
      x.vib = std::clamp(Num(r, L"vibrance", 0), -1.0, 1.0);
      x.contrast = std::clamp(Num(r, L"contrast", 1), 0.0, 3.0);
      x.sat = std::clamp(Num(r, L"saturation", 1), 0.0, 3.0);
      if (x.end > x.start + 0.02) s.fxRegions.push_back(x);
    }
  if (o.HasKey(L"censors") && o.GetNamedValue(L"censors").ValueType() == JsonValueType::Array)
    for (auto v : o.GetNamedArray(L"censors")) {
      if (v.ValueType() != JsonValueType::Object) continue;
      auto r = JsonAsObject(v);
      Spec::Censor c;
      c.targetOverlay = Str(r, L"targetOverlay");
      c.start = Num(r, L"start", 0);
      c.end = Num(r, L"end", 0);
      c.x = std::clamp(Num(r, L"x", 0.4), 0.0, 1.0);
      c.y = std::clamp(Num(r, L"y", 0.4), 0.0, 1.0);
      c.w = std::clamp(Num(r, L"w", 0.2), 0.0, 1.0);
      c.h = std::clamp(Num(r, L"h", 0.2), 0.0, 1.0);
      c.amount = std::clamp(Num(r, L"amount", 0.6), 0.0, 1.0);
      c.mode = Utf8(Str(r, L"mode"));
      if (c.mode != "pixel" && c.mode != "black") c.mode = "blur";
      c.round = r.HasKey(L"round") && r.GetNamedValue(L"round").ValueType() == JsonValueType::Boolean && r.GetNamedBoolean(L"round");
      c.kf = ParseKf(r);
      if (c.end > c.start + 0.02 && c.w > 0.002 && c.h > 0.002) s.censors.push_back(c);
    }
  if (o.HasKey(L"visualizers") && o.GetNamedValue(L"visualizers").ValueType() == JsonValueType::Array)
    for (auto v : o.GetNamedArray(L"visualizers")) {
      if (v.ValueType() != JsonValueType::Object) continue;
      auto r = JsonAsObject(v);
      Spec::Viz z;
      z.start = Num(r, L"start", 0);
      z.end = Num(r, L"end", 0);
      z.x = std::clamp(Num(r, L"x", 0.2), -0.5, 1.5);
      z.y = std::clamp(Num(r, L"y", 0.7), -0.5, 1.5);
      z.w = std::clamp(Num(r, L"w", 0.6), 0.01, 2.0);
      z.h = std::clamp(Num(r, L"h", 0.2), 0.01, 2.0);
      z.fps = std::clamp(Num(r, L"fps", 30), 1.0, 120.0);
      z.style = Utf8(Str(r, L"style"));
      z.bars = std::clamp(int(Num(r, L"bars", 48)), 2, 256);
      z.thick = std::clamp(Num(r, L"thick", 0.6), 0.05, 1.0);
      z.opacity = std::clamp(Num(r, L"opacity", 1), 0.0, 1.0);
      z.round = !r.HasKey(L"round") || r.GetNamedValue(L"round").ValueType() != JsonValueType::Boolean || r.GetNamedBoolean(L"round");
      z.kf = ParseKf(r);
      auto col = [&](const wchar_t* k, uint32_t d) {
        const std::wstring hx = Str(r, k);
        return hx.size() == 7 ? uint32_t(std::wcstoul(hx.c_str() + 1, nullptr, 16)) : d;
      };
      z.color = col(L"color", z.color);
      z.outlineColor = col(L"outlineColor", z.outlineColor);
      z.glowColor = col(L"glowColor", z.color);
      z.shadowColor = col(L"shadowColor", 0);
      z.outline = std::clamp(Num(r, L"outline", 0), 0.0, 40.0);
      z.glow = std::clamp(Num(r, L"glow", 0), 0.0, 120.0);
      z.shadowX = std::clamp(Num(r, L"shadowX", 0), -200.0, 200.0);
      z.shadowY = std::clamp(Num(r, L"shadowY", 0), -200.0, 200.0);
      z.shadowBlur = std::clamp(Num(r, L"shadowBlur", 0), 0.0, 120.0);
      z.shadowOpacity = std::clamp(Num(r, L"shadowOpacity", 0), 0.0, 1.0);
      const std::string b64 = Utf8(Str(r, L"data"));
      static const std::string T = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
      uint32_t acc = 0;
      int nb = 0;
      for (char ch : b64) {
        const size_t p = T.find(ch);
        if (p == std::string::npos) continue;
        acc = (acc << 6) | uint32_t(p);
        if ((nb += 6) >= 8) { nb -= 8; z.data.push_back(uint8_t((acc >> nb) & 255)); }
      }
      if (z.end > z.start + 0.02 && !z.data.empty()) s.vizzes.push_back(z);
    }
  if (o.HasKey(L"pulses") && o.GetNamedValue(L"pulses").ValueType() == JsonValueType::Array)
    for (auto v : o.GetNamedArray(L"pulses"))
      if (v.ValueType() == JsonValueType::Number) s.pulses.push_back(v.GetNumber());
  std::sort(s.pulses.begin(), s.pulses.end());
  s.pulseAmt = std::clamp(Num(o, L"pulseAmount", 0), 0.0, 1.0);
  s.pulseFlash = std::clamp(Num(o, L"pulseFlash", 0), 0.0, 1.0);
  s.pulseShake = std::clamp(Num(o, L"pulseShake", 0), 0.0, 1.0);
  { const std::wstring r = Str(o, L"render"); s.render = r == L"cpu" ? "cpu" : r == L"gpu" ? "gpu" : "auto"; }
  s.musicVol = std::clamp(Num(o, L"musicVolume", 100), 0.0, 300.0) / 100;
  s.sfxVol = std::clamp(Num(o, L"sfxVolume", 100), 0.0, 300.0) / 100;
  s.micDuckStep = Num(o, L"micDuckStep", 0);
  if (std::isfinite(s.micDuckStep) && s.micDuckStep >= 0.02 &&
      o.HasKey(L"micDuckGains") && o.GetNamedValue(L"micDuckGains").ValueType() == JsonValueType::Array) {
    const auto gains = o.GetNamedArray(L"micDuckGains");
    if (gains.Size() <= 90002) {
      s.micDuckGains.reserve(gains.Size());
      for (const auto gain : gains) {
        const double value = gain.ValueType() == JsonValueType::Number ? gain.GetNumber() : 255;
        s.micDuckGains.push_back(uint8_t(std::clamp(value, 0.0, 255.0)));
      }
    }
  }
  s.voiceDuckStep = Num(o, L"voiceDuckStep", 0);
  if (std::isfinite(s.voiceDuckStep) && s.voiceDuckStep >= 0.02 &&
      o.HasKey(L"voiceDuckGains") && o.GetNamedValue(L"voiceDuckGains").ValueType() == JsonValueType::Array) {
    const auto gains = o.GetNamedArray(L"voiceDuckGains");
    if (gains.Size() <= 90002) {
      s.voiceDuckGains.reserve(gains.Size());
      for (const auto gain : gains) {
        const double value = gain.ValueType() == JsonValueType::Number ? gain.GetNumber() : 255;
        s.voiceDuckGains.push_back(uint8_t(std::clamp(value, 0.0, 255.0)));
      }
    }
  }
  s.masterVol = std::clamp(Num(o, L"masterVolume", 100), 0.0, 200.0) / 100;
  if (o.HasKey(L"audioAutomation") && o.GetNamedValue(L"audioAutomation").ValueType() == JsonValueType::Object) {
    const auto automation = o.GetNamedObject(L"audioAutomation");
    const std::array<const wchar_t*, 4> names = {L"game", L"mic", L"music", L"sfx"};
    for (std::size_t bus = 0; bus < names.size(); ++bus) {
      const auto name = names[bus];
      if (!automation.HasKey(name) || automation.GetNamedValue(name).ValueType() != JsonValueType::Array) continue;
      auto& points = s.audioAutomation[bus];
      for (const auto value : automation.GetNamedArray(name)) {
        if (value.ValueType() != JsonValueType::Array) continue;
        const auto point = value.GetArray();
        if (point.Size() != 2 || point.GetAt(0).ValueType() != JsonValueType::Number ||
            point.GetAt(1).ValueType() != JsonValueType::Number) continue;
        const double time = point.GetNumberAt(0), gain = point.GetNumberAt(1);
        if (std::isfinite(time) && time >= 0 && std::isfinite(gain))
          points.emplace_back(time, std::clamp(gain, 0.0, 2.0));
      }
      std::stable_sort(points.begin(), points.end(), [](const auto& a, const auto& b) { return a.first < b.first; });
    }
  }
  if (o.HasKey(L"audioCensors") && o.GetNamedValue(L"audioCensors").ValueType() == JsonValueType::Array) {
    for (const auto value : o.GetNamedArray(L"audioCensors")) {
      if (value.ValueType() != JsonValueType::Object) continue;
      const auto region = JsonAsObject(value);
      const auto mode = Str(region, L"mode"), bus = Str(region, L"bus");
      const unsigned mask = bus == L"game" ? 1u : bus == L"mic" ? 2u :
        bus == L"music" ? 4u : bus == L"sfx" ? 8u : bus == L"all" ? 15u : 0u;
      const double start = Num(region, L"start", -1), end = Num(region, L"end", -1);
      if (!mask || (mode != L"mute" && mode != L"bleep") || !std::isfinite(start) ||
          !std::isfinite(end) || start < 0 || end <= start) continue;
      const double level = mode == L"bleep" ? std::clamp(Num(region, L"level", 18), 0.0, 100.0) / 100 : 0;
      s.audioCensors.push_back({start, end, mask, level});
    }
  }
  s.duck = boolOf(o, L"duck");
  if (o.HasKey(L"limiterDb")) s.limiterCeiling = std::pow(10.0, std::clamp(Num(o, L"limiterDb", -1), -12.0, -0.1) / 20);
  s.duckLevel = std::clamp(Num(o, L"duckLevel", 30), 0.0, 100.0) / 100;
  s.cutFade = std::clamp(Num(o, L"cutFade", 0), 0.0, 1.0);
  s.fadeStart = std::clamp(Num(o, L"fadeStart", 0), 0.0, 10.0);
  s.fadeEnd = std::clamp(Num(o, L"fadeEnd", 0), 0.0, 10.0);
  s.fadeMusic = !(o.HasKey(L"fadeMusic") && o.GetNamedValue(L"fadeMusic").ValueType() == JsonValueType::Boolean && !o.GetNamedBoolean(L"fadeMusic"));
  s.inputs = o.HasKey(L"inputs") && o.GetNamedValue(L"inputs").ValueType() == JsonValueType::Boolean && o.GetNamedBoolean(L"inputs");
  s.inputsX = std::clamp(Num(o, L"inputsX", 0.015), 0.0, 1.0);
  s.inputsY = std::clamp(Num(o, L"inputsY", 0.027), 0.0, 1.0);
  s.inputsScale = std::clamp(Num(o, L"inputsScale", 1), 0.3, 3.0);
  s.exact = o.HasKey(L"exact") && o.GetNamedValue(L"exact").ValueType() == JsonValueType::Boolean && o.GetNamedBoolean(L"exact");
  if (s.out.empty() || s.segs.empty()) { err = "nothing to export"; return false; }
  {  // exports go to an "Exports" folder that may not exist yet
    const auto slash = s.out.find_last_of(L"\\/");
    if (slash != std::wstring::npos) SHCreateDirectoryExW(nullptr, s.out.substr(0, slash).c_str(), nullptr);
  }
  return true;
}

bool CanCopy(const Spec& s) {
  if (s.selectedRange || s.limiterCeiling > 0 || !s.audioCensors.empty() || s.masterVol != 1 ||
      std::any_of(s.audioAutomation.begin(), s.audioAutomation.end(), [](const auto& points) { return !points.empty(); })) return false;
  for (auto& g : s.segs)
    if (g.src != s.segs[0].src || g.speed != 1 || !g.Plain()) return false;
  if (s.width || s.fill != "crop" || !s.titles.empty() || !s.audio.empty() || s.fadeStart > 0 || s.fadeEnd > 0 ||
      !s.overlays.empty() || s.cutFade > 0 || !s.fxRegions.empty() || !s.censors.empty() || !s.vizzes.empty() || (!s.pulses.empty() && (s.pulseAmt > 0 || s.pulseFlash > 0 || s.pulseShake > 0))) return false;
  return !s.exact && !s.inputs && s.aspect == "original" && s.text.empty() && s.gameVol == 1 && s.micVol == 1 && s.micClean == 0 && s.size == 0 &&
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

// ---- GPU video decoding: the source reader needs a Direct3D device to use the graphics card's decoder ----
// (without one, Windows decodes on the CPU and converts the colours on the CPU too)
static std::atomic<bool> g_gpuDecode{true};      // off when the user picks "CPU" for exports
static std::atomic<int> g_decodedOnGpu{0}, g_decodedOnCpu{0};
static IMFDXGIDeviceManager* DecodeDevice() {
  static std::mutex m;
  static com_ptr<IMFDXGIDeviceManager> mgr;
  static com_ptr<ID3D11Device> dev;
  static bool tried = false;
  std::lock_guard lk(m);
  if (tried) return mgr.get();
  tried = true;
  const D3D_FEATURE_LEVEL want[] = {D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_10_1};
  if (FAILED(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_VIDEO_SUPPORT | D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                               want, 3, D3D11_SDK_VERSION, dev.put(), nullptr, nullptr))) {
    Log("Export: no GPU for video decoding, using the CPU");
    return nullptr;
  }
  if (auto mt = dev.try_as<ID3D10Multithread>()) mt->SetMultithreadProtected(TRUE);  // shared by several readers
  UINT token = 0;
  if (FAILED(MFCreateDXGIDeviceManager(&token, mgr.put())) || FAILED(mgr->ResetDevice(dev.get(), token))) {
    mgr = nullptr;
    Log("Export: GPU decoding unavailable, using the CPU");
  }
  return mgr.get();
}

com_ptr<IMFSourceReader> OpenDecoder(const std::wstring& path, std::vector<DWORD>& audioStreams, bool withAudio = true) {
  com_ptr<IMFSourceReader> r;
  // GPU decode first (decoder + colour conversion on the graphics card); the CPU if that doesn't work for this file
  for (int attempt = 0; attempt < 2 && !r; ++attempt) {
    IMFDXGIDeviceManager* mgr = attempt == 0 && g_gpuDecode ? DecodeDevice() : nullptr;
    if (attempt == 0 && !mgr) continue;
    com_ptr<IMFAttributes> a;
    MFCreateAttributes(a.put(), 3);
    a->SetUINT32(MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING, TRUE);  // decode -> RGB32
    a->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE);
    if (mgr) a->SetUnknown(MF_SOURCE_READER_D3D_MANAGER, mgr);
    if (FAILED(MFCreateSourceReaderFromURL(path.c_str(), a.get(), r.put()))) { r = nullptr; continue; }
    r->SetStreamSelection((DWORD)MF_SOURCE_READER_ALL_STREAMS, FALSE);
    com_ptr<IMFMediaType> vt;
    MFCreateMediaType(vt.put());
    vt->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    vt->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_RGB32);
    r->SetStreamSelection((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, TRUE);
    if (FAILED(r->SetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, nullptr, vt.get()))) { r = nullptr; continue; }
    (mgr ? g_decodedOnGpu : g_decodedOnCpu)++;
  }
  if (!r) {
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
    if (!withAudio) { audioStreams.push_back(s); continue; }  // just list them
    auto pcm = PcmType();
    if (SUCCEEDED(r->SetCurrentMediaType(s, nullptr, pcm.get()))) {
      r->SetStreamSelection(s, TRUE);
      audioStreams.push_back(s);
    }
  }
  return r;
}

static int64_t SourceTimeOffset(IMFSourceReader* reader, const std::wstring& path, DWORD stream) {
  const auto tracks = Mp4Timing::Reader(path).Tracks();
  if (std::none_of(tracks.begin(), tracks.end(), [](const auto& t) { return t.offset != 0; })) return 0;
  // Media Foundation stream numbers are not MP4 track IDs. Match streams in order
  // within each media type and require matching counts before applying a correction.
  std::vector<DWORD> video, audio;
  for (DWORD i = 0;; ++i) {
    com_ptr<IMFMediaType> type;
    const HRESULT hr = reader->GetNativeMediaType(i, 0, type.put());
    if (hr == MF_E_INVALIDSTREAMNUMBER) break;
    if (FAILED(hr)) return 0;
    GUID major{};
    if (FAILED(type->GetGUID(MF_MT_MAJOR_TYPE, &major))) return 0;
    if (major == MFMediaType_Video) video.push_back(i);
    else if (major == MFMediaType_Audio) audio.push_back(i);
  }
  if (stream == MF_SOURCE_READER_FIRST_VIDEO_STREAM && !video.empty()) stream = video.front();
  if (stream == MF_SOURCE_READER_FIRST_AUDIO_STREAM && !audio.empty()) stream = audio.front();
  const bool isVideo = std::find(video.begin(), video.end(), stream) != video.end();
  const auto& streams = isVideo ? video : audio;
  const auto it = std::find(streams.begin(), streams.end(), stream);
  const auto kind = isVideo ? Mp4Timing::Kind("vide") : Mp4Timing::Kind("soun");
  if (it == streams.end() || size_t(std::count_if(tracks.begin(), tracks.end(),
      [kind](const auto& t) { return t.kind == kind; })) != streams.size()) return 0;
  size_t index = size_t(it - streams.begin());
  for (const auto& track : tracks) {
    if (track.kind == kind && index-- == 0) return track.offset;
  }
  return 0;
}

// decodes any audio (mp3 / m4a / wav / the audio of a video) at its native rate, read forward only
struct AudioIn {
  com_ptr<IMFSourceReader> r;
  UINT32 rate = 48000, ch = 2;
  bool eof = false;
  std::vector<float> buf;  // stereo, native rate
  int64_t base = 0;       // native frame index of buf[0]
  bool haveBase = false;
  int64_t sourceOffset = 0;
  DWORD stream = (DWORD)MF_SOURCE_READER_FIRST_AUDIO_STREAM;
  std::unique_ptr<Denoise> dn;  // mic clean-up: decoded sound goes through it (a little later, same timing)
  bool flushed = false;

  bool Open(const std::wstring& path, double from, DWORD streamIndex = (DWORD)MF_SOURCE_READER_FIRST_AUDIO_STREAM) {
    stream = streamIndex;
    com_ptr<IMFAttributes> a;
    MFCreateAttributes(a.put(), 1);
    a->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE);
    if (FAILED(MFCreateSourceReaderFromURL(path.c_str(), a.get(), r.put()))) return false;
    r->SetStreamSelection((DWORD)MF_SOURCE_READER_ALL_STREAMS, FALSE);
    r->SetStreamSelection(stream, TRUE);
    com_ptr<IMFMediaType> t;
    MFCreateMediaType(t.put());
    t->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
    t->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_PCM);
    t->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
    if (FAILED(r->SetCurrentMediaType(stream, nullptr, t.get()))) return false;
    com_ptr<IMFMediaType> cur;
    r->GetCurrentMediaType(stream, cur.put());
    rate = MFGetAttributeUINT32(cur.get(), MF_MT_AUDIO_SAMPLES_PER_SECOND, 48000);
    ch = std::max<UINT32>(1, MFGetAttributeUINT32(cur.get(), MF_MT_AUDIO_NUM_CHANNELS, 2));
    sourceOffset = SourceTimeOffset(r.get(), path, stream);
    PROPVARIANT pv;
    InitPropVariantFromInt64(std::max<int64_t>(0, int64_t(from * 1e7) - sourceOffset), &pv);
    r->SetCurrentPosition(GUID_NULL, pv);
    PropVariantClear(&pv);
    return true;
  }
  // make sure native frames [.., upTo) are buffered
  void Ensure(int64_t upTo) {
    while (!eof && (!haveBase || base + int64_t(buf.size() / 2) < upTo)) {
      DWORD si = 0, flags = 0;
      LONGLONG ts = 0;
      com_ptr<IMFSample> smp;
      if (FAILED(r->ReadSample(stream, 0, &si, &flags, &ts, smp.put())) ||
          (flags & MF_SOURCE_READERF_ENDOFSTREAM)) { eof = true; break; }
      if (!smp) continue;
      com_ptr<IMFMediaBuffer> b;
      if (FAILED(smp->ConvertToContiguousBuffer(b.put()))) continue;
      BYTE* p = nullptr;
      DWORD len = 0;
      if (FAILED(b->Lock(&p, nullptr, &len))) continue;
      // (cleaned sound comes out Latency() samples late, so it starts that much earlier on the timeline)
      if (!haveBase) {
        base = std::llround((ts + sourceOffset) * double(rate) / 10'000'000) - (dn ? dn->Latency() : 0);
        haveBase = true;
      }
      const auto* pcm = reinterpret_cast<const int16_t*>(p);
      const size_t frames = len / 2 / ch;
      for (size_t i = 0; i < frames; ++i) {
        const float l = pcm[i * ch], rr = ch > 1 ? pcm[i * ch + 1] : l;
        if (dn) dn->Push(l, rr, buf);
        else { buf.push_back(l); buf.push_back(rr); }
      }
      b->Unlock();
    }
    if (eof && dn && !flushed) { flushed = true; dn->Flush(buf); }
  }
  void Drop(int64_t before) {
    if (!haveBase || before <= base + 4096) return;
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
    if (!haveBase || i < base) return;
    const size_t k = size_t(i - base);
    if (k + 1 >= buf.size() / 2) return;
    const float w = float(f - double(i));
    l = buf[k * 2] * (1 - w) + buf[k * 2 + 2] * w;
    rr = buf[k * 2 + 1] * (1 - w) + buf[k * 2 + 3] * w;
  }
};

// pulls decoded video frames by source time, reading forward only
struct VSource {
  com_ptr<IMFSourceReader> r;
  UINT32 w = 0, h = 0;
  com_ptr<IMFSample> cur, nxt;
  LONGLONG curTs = -1, nxtTs = -1;
  bool eof = false;
  int64_t sourceOffset = 0;
  std::vector<DWORD> audio;  // native audio stream indices

  bool Open(const std::wstring& path, double from) {
    r = OpenDecoder(path, audio, false);
    if (!r) return false;
    com_ptr<IMFMediaType> ct;
    r->GetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, ct.put());
    MFGetAttributeSize(ct.get(), MF_MT_FRAME_SIZE, &w, &h);
    sourceOffset = SourceTimeOffset(r.get(), path, MF_SOURCE_READER_FIRST_VIDEO_STREAM);
    PROPVARIANT pv;
    InitPropVariantFromInt64(std::max<int64_t>(0, int64_t(from * 1e7) - sourceOffset), &pv);
    r->SetCurrentPosition(GUID_NULL, pv);
    PropVariantClear(&pv);
    return w && h;
  }
  bool ReadNext() {
    for (;;) {
      DWORD si = 0, flags = 0;
      LONGLONG ts = 0;
      com_ptr<IMFSample> smp;
      if (FAILED(r->ReadSample((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, &si, &flags, &ts, smp.put())) ||
          (flags & MF_SOURCE_READERF_ENDOFSTREAM)) { eof = true; return false; }
      if (!smp) continue;
      nxt = smp;
      nxtTs = ts + sourceOffset;
      return true;
    }
  }
  // reverse playback: decode ~0.4 s chunks into memory and serve frames from there
  struct Frame { LONGLONG ts; std::vector<uint8_t> px; };
  std::vector<Frame> cache;
  LONGLONG cacheA = -1, cacheB = -1;
  const Frame* AtCached(LONGLONG ts, LONGLONG minTs) {
    if (cache.empty() || ts < cacheA || ts > cacheB) {
      cache.clear();
      const LONGLONG a = std::max(minTs, ts - 4'000'000), b = ts + 300'000;
      PROPVARIANT pv;
      InitPropVariantFromInt64(std::max<int64_t>(0, a - sourceOffset), &pv);
      r->SetCurrentPosition(GUID_NULL, pv);
      PropVariantClear(&pv);
      eof = false;
      cur = nxt = nullptr;
      for (;;) {
        DWORD si = 0, flags = 0;
        LONGLONG fts = 0;
        com_ptr<IMFSample> smp;
        if (FAILED(r->ReadSample((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, &si, &flags, &fts, smp.put())) ||
            (flags & MF_SOURCE_READERF_ENDOFSTREAM)) break;
        if (!smp) continue;
        fts += sourceOffset;
        if (fts < a - 400'000) continue;  // pre-roll from the keyframe
        com_ptr<IMFMediaBuffer> buf;
        if (FAILED(smp->ConvertToContiguousBuffer(buf.put()))) continue;
        BYTE* scan0 = nullptr;
        LONG pitch = 0;
        auto b2 = buf.try_as<IMF2DBuffer>();
        BYTE* raw = nullptr;
        bool l2 = false;
        if (b2 && SUCCEEDED(b2->Lock2D(&scan0, &pitch))) l2 = true;
        else if (SUCCEEDED(buf->Lock(&raw, nullptr, nullptr))) { scan0 = raw; pitch = LONG(w * 4); }
        else continue;
        Frame fr{fts, std::vector<uint8_t>(size_t(w) * h * 4)};
        if (pitch > 0)
          for (UINT32 y = 0; y < h; ++y) memcpy(fr.px.data() + size_t(y) * w * 4, scan0 + size_t(y) * pitch, size_t(w) * 4);
        if (l2) b2->Unlock2D(); else buf->Unlock();
        cache.push_back(std::move(fr));
        if (fts > b) break;
      }
      cacheA = a;
      cacheB = b;
      if (cache.empty()) return nullptr;
    }
    const Frame* best = &cache.front();
    for (const auto& fr : cache)
      if (fr.ts <= ts) best = &fr;
    return best;
  }

  // newest frame at or before ts (the first frame if ts is before it)
  IMFSample* At(LONGLONG ts) {
    if (!nxt && !eof) ReadNext();
    while (nxt && nxtTs <= ts) {
      cur = nxt;
      curTs = nxtTs;
      nxt = nullptr;
      if (!ReadNext()) break;
    }
    return cur ? cur.get() : nxt.get();
  }
};

// output time <-> source time for a segment with constant speed or speed keyframes
struct TimeMap {
  double start = 0, end = 0, speed = 1, dur = 0, freeze = 0;
  std::vector<std::pair<double, double>> keys;
  static constexpr double h = 1.0 / 480;
  std::vector<double> outAt;  // output seconds at start + i*h
  double V(double src) const {
    if (freeze > 0) return 0;
    if (keys.empty()) return speed;
    if (src <= keys.front().first) return keys.front().second;
    if (src >= keys.back().first) return keys.back().second;
    auto it = std::upper_bound(keys.begin(), keys.end(), src, [](double v, const auto& k) { return v < k.first; });
    auto a = *std::prev(it), b = *it;
    const double f = (src - a.first) / std::max(1e-9, b.first - a.first);
    return a.second + (b.second - a.second) * f;
  }
  void Build() {
    if (freeze > 0) { dur = freeze; return; }
    if (keys.empty()) { dur = (end - start) / speed; return; }
    const size_t n = size_t(std::ceil((end - start) / h)) + 1;
    outAt.assign(n + 1, 0);
    for (size_t i = 0; i < n; ++i) {
      const double s0 = start + i * h, s1 = std::min(end, s0 + h);
      outAt[i + 1] = outAt[i] + std::max(0.0, s1 - s0) / V((s0 + s1) / 2);
    }
    dur = outAt.back();
  }
  double Src(double o) const {
    if (freeze > 0) return start;
    if (keys.empty()) return std::min(end, start + o * speed);
    if (o <= 0) return start;
    if (o >= dur) return end;
    auto it = std::upper_bound(outAt.begin(), outAt.end(), o);
    const size_t i = size_t(it - outAt.begin()) - 1;
    const double f = (o - outAt[i]) / std::max(1e-12, outAt[i + 1] - outAt[i]);
    return std::min(end, start + (i + f) * h);
  }
};

// still image (PNG with transparency, JPG...) as straight-alpha BGRA
bool LoadImageBGRA(const std::wstring& path, UINT& w, UINT& h, std::vector<uint8_t>& px) {
  com_ptr<IWICImagingFactory> f;
  com_ptr<IWICBitmapDecoder> dec;
  com_ptr<IWICBitmapFrameDecode> fr;
  com_ptr<IWICFormatConverter> cv;
  if (FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(f.put())))) return false;
  if (FAILED(f->CreateDecoderFromFilename(path.c_str(), nullptr, GENERIC_READ, WICDecodeMetadataCacheOnDemand, dec.put()))) return false;
  if (FAILED(dec->GetFrame(0, fr.put())) || FAILED(f->CreateFormatConverter(cv.put()))) return false;
  if (FAILED(cv->Initialize(fr.get(), GUID_WICPixelFormat32bppBGRA, WICBitmapDitherTypeNone, nullptr, 0, WICBitmapPaletteTypeCustom))) return false;
  cv->GetSize(&w, &h);
  if (!w || !h || w > 8192 || h > 8192) return false;
  px.resize(size_t(w) * h * 4);
  return SUCCEEDED(cv->CopyPixels(nullptr, w * 4, UINT(px.size()), px.data()));
}

double Ease(double p, const std::string& e) {
  p = std::clamp(p, 0.0, 1.0);
  if (e == "linear") return p;
  if (e == "in") return p * p;
  if (e == "out") return 1 - (1 - p) * (1 - p);
  return p * p * (3 - 2 * p);  // in-out
}

struct Painter {
  int ow = 0, oh = 0;
  struct Surf {
    HDC dc = nullptr;
    HBITMAP bmp = nullptr;
    HGDIOBJ old = nullptr;
    uint8_t* bits = nullptr;
  } surf[3];
  HDC dc = nullptr;         // current surface
  uint8_t* bits = nullptr;  // current surface pixels (BGRA, top-down)
  HFONT font = nullptr;
  std::vector<uint8_t> tmp;

  void Use(int i) {
    GdiFlush();
    dc = surf[i].dc;
    bits = surf[i].bits;
  }
  bool Init(int w, int h, const std::wstring& text, double textSize) {
    ow = w;
    oh = h;
    for (auto& sf : surf) {
      sf.dc = CreateCompatibleDC(nullptr);
      BITMAPINFO bi{};
      bi.bmiHeader.biSize = sizeof(bi.bmiHeader);
      bi.bmiHeader.biWidth = w;
      bi.bmiHeader.biHeight = -h;  // top-down
      bi.bmiHeader.biPlanes = 1;
      bi.bmiHeader.biBitCount = 32;
      sf.bmp = CreateDIBSection(sf.dc, &bi, DIB_RGB_COLORS, (void**)&sf.bits, nullptr, 0);
      if (!sf.bmp) return false;
      sf.old = SelectObject(sf.dc, sf.bmp);
      SetStretchBltMode(sf.dc, HALFTONE);
      SetBrushOrgEx(sf.dc, 0, 0, nullptr);
    }
    Use(0);
    if (!text.empty())
      font = CreateFontW(-int(h * textSize / 100), 0, 0, 0, FW_HEAVY, 0, 0, 0, DEFAULT_CHARSET, 0, 0,
                         ANTIALIASED_QUALITY, 0, L"Segoe UI");
    return true;
  }
  ~Painter() {
    for (auto& [k, f] : fonts) if (f) DeleteObject(f);
    for (auto& [k, f] : tfonts) if (f) DeleteObject(f);
    if (font) DeleteObject(font);
    for (auto& sf : surf) {
      if (sf.dc && sf.old) SelectObject(sf.dc, sf.old);
      if (sf.bmp) DeleteObject(sf.bmp);
      if (sf.dc) DeleteDC(sf.dc);
    }
  }

  void Clear() { GdiFlush(); memset(bits, 0, size_t(ow) * oh * 4); }

  // layer a picture (video frame or image) onto the current surface: bilinear scale, rounded corners,
  // border, opacity. src is BGRA; alpha is used when srcAlpha (images), video is opaque.
  void Overlay(const uint8_t* src, LONG pitch, int sw, int sh, bool srcAlpha, double cx, double cy, double dw, double dh,
               double opacity, double radius, double bw, COLORREF border) {
    if (sw < 2 || sh < 2 || dw < 2 || dh < 2 || opacity <= 0) return;
    GdiFlush();
    const double x0 = cx - dw / 2, y0 = cy - dh / 2;
    const int ix0 = std::max(0, int(std::floor(x0))), iy0 = std::max(0, int(std::floor(y0)));
    const int ix1 = std::min(ow, int(std::ceil(x0 + dw))), iy1 = std::min(oh, int(std::ceil(y0 + dh)));
    const double r = std::min(radius, std::min(dw, dh) / 2);
    const int br = GetBValue(border), bg = GetGValue(border), brr = GetRValue(border);
    auto sample = [&](double u, double v, double out[4]) {  // u,v in source pixels
      u = std::clamp(u, 0.0, double(sw - 1));
      v = std::clamp(v, 0.0, double(sh - 1));
      const int a = int(u), b = int(v), a1 = std::min(sw - 1, a + 1), b1 = std::min(sh - 1, b + 1);
      const double fu = u - a, fv = v - b;
      const uint8_t* p00 = src + size_t(b) * pitch + size_t(a) * 4;
      const uint8_t* p10 = src + size_t(b) * pitch + size_t(a1) * 4;
      const uint8_t* p01 = src + size_t(b1) * pitch + size_t(a) * 4;
      const uint8_t* p11 = src + size_t(b1) * pitch + size_t(a1) * 4;
      for (int c = 0; c < 4; ++c)
        out[c] = (p00[c] * (1 - fu) + p10[c] * fu) * (1 - fv) + (p01[c] * (1 - fu) + p11[c] * fu) * fv;
    };
    for (int y = iy0; y < iy1; ++y) {
      uint8_t* row = bits + size_t(y) * ow * 4;
      const double py = y + 0.5 - y0;
      for (int x = ix0; x < ix1; ++x) {
        const double px = x + 0.5 - x0;
        // signed distance to the rounded rectangle edge (negative inside)
        const double qx = std::max(std::fabs(px - dw / 2) - (dw / 2 - r), 0.0);
        const double qy = std::max(std::fabs(py - dh / 2) - (dh / 2 - r), 0.0);
        const double inner = std::min(std::max(std::fabs(px - dw / 2) - (dw / 2 - r), std::fabs(py - dh / 2) - (dh / 2 - r)), 0.0);
        const double d = std::sqrt(qx * qx + qy * qy) + inner - r;
        const double cov = std::clamp(0.5 - d, 0.0, 1.0);
        if (cov <= 0) continue;
        double c[4];
        if (bw > 0 && d > -bw) {
          c[0] = br; c[1] = bg; c[2] = brr; c[3] = 255;
        } else {
          sample(px / dw * sw - 0.5, py / dh * sh - 0.5, c);
          if (!srcAlpha) c[3] = 255;
        }
        const double a = c[3] / 255 * cov * opacity;
        uint8_t* o = row + size_t(x) * 4;
        for (int k = 0; k < 3; ++k) o[k] = uint8_t(std::clamp(o[k] + (c[k] - o[k]) * a, 0.0, 255.0));
      }
    }
  }

  // Overlay with effects: rotation, flips, colour, blur, glow and drop shadow. Draws into a premultiplied
  // RGBA layer first (rotated bounding box + room for the effects), then lays it on the frame.
  std::vector<float> fxL, fxT, fxA, fxB;
  void OverlayFx(const uint8_t* src, LONG pitch, int sw, int sh, bool srcAlpha, double cx, double cy, double dw, double dh,
                 double opacity, double radius, double bw, COLORREF border, const ::Overlay& x, const OverlayLook& look, double rotDeg) {
    if (sw < 2 || sh < 2 || dw < 2 || dh < 2 || opacity <= 0) return;
    GdiFlush();
    const double S = oh / 1080.0, ang = rotDeg * 3.14159265358979 / 180, ca = std::cos(ang), sa = std::sin(ang);
    const double blurR = look.blur * S / 2, glowR = look.glow * S / 2, shR = x.shadowBlur * S / 2;
    const double margin = 3 * (blurR + std::max(glowR, x.shadowOpacity > 0 ? shR : 0.0)) + 2;
    const double ex = (std::fabs(dw * ca) + std::fabs(dh * sa)) / 2 + margin, ey = (std::fabs(dw * sa) + std::fabs(dh * ca)) / 2 + margin;
    // layer area (may stick out of the frame: the shadow offset is applied when painting)
    const int lx0 = int(std::floor(cx - ex)), ly0 = int(std::floor(cy - ey));
    const int lw = int(std::ceil(2 * ex)) + 1, lh = int(std::ceil(2 * ey)) + 1;
    if (lw < 2 || lh < 2 || lw > 8 * ow || lh > 8 * oh) return;
    const size_t n = size_t(lw) * lh;
    fxL.assign(n * 4, 0.f);
    const double r = std::min(radius, std::min(dw, dh) / 2);
    const float br = GetBValue(border), bgc = GetGValue(border), brr = GetRValue(border);
    // colour adjust like CSS brightness() contrast() saturate()
    const double s_ = look.sat;
    const double M[3][3] = {{0.2126 + 0.7874 * s_, 0.7152 - 0.7152 * s_, 0.0722 - 0.0722 * s_},
                            {0.2126 - 0.2126 * s_, 0.7152 + 0.2848 * s_, 0.0722 - 0.0722 * s_},
                            {0.2126 - 0.2126 * s_, 0.7152 - 0.7152 * s_, 0.0722 + 0.9278 * s_}};
    const bool colour = look.bright != 1 || look.contrast != 1 || look.sat != 1;
    ParRows(lh, [&](int y0, int y1) {
      for (int yy = y0; yy < y1; ++yy) {
        for (int xx = 0; xx < lw; ++xx) {
          // frame position -> overlay's own (unrotated) coordinates
          const double fx = lx0 + xx + 0.5 - cx, fy = ly0 + yy + 0.5 - cy;
          const double ux = fx * ca + fy * sa, uy = -fx * sa + fy * ca;
          const double px = ux + dw / 2, py = uy + dh / 2;
          const double qx = std::max(std::fabs(px - dw / 2) - (dw / 2 - r), 0.0);
          const double qy = std::max(std::fabs(py - dh / 2) - (dh / 2 - r), 0.0);
          const double inner = std::min(std::max(std::fabs(px - dw / 2) - (dw / 2 - r), std::fabs(py - dh / 2) - (dh / 2 - r)), 0.0);
          const double d = std::sqrt(qx * qx + qy * qy) + inner - r;
          const double cov = std::clamp(0.5 - d, 0.0, 1.0);
          if (cov <= 0) continue;
          double c[4];
          if (bw > 0 && d > -bw) { c[0] = br; c[1] = bgc; c[2] = brr; c[3] = 255; }
          else {
            double u = (x.flipH ? dw - px : px) / dw * sw - 0.5, v = (x.flipV ? dh - py : py) / dh * sh - 0.5;
            u = std::clamp(u, 0.0, double(sw - 1));
            v = std::clamp(v, 0.0, double(sh - 1));
            const int a = int(u), b = int(v), a1 = std::min(sw - 1, a + 1), b1 = std::min(sh - 1, b + 1);
            const double fu = u - a, fv = v - b;
            const uint8_t* p00 = src + size_t(b) * pitch + size_t(a) * 4;
            const uint8_t* p10 = src + size_t(b) * pitch + size_t(a1) * 4;
            const uint8_t* p01 = src + size_t(b1) * pitch + size_t(a) * 4;
            const uint8_t* p11 = src + size_t(b1) * pitch + size_t(a1) * 4;
            for (int k = 0; k < 4; ++k) c[k] = (p00[k] * (1 - fu) + p10[k] * fu) * (1 - fv) + (p01[k] * (1 - fu) + p11[k] * fu) * fv;
            if (!srcAlpha) c[3] = 255;
            if (colour) {
              double rgb[3] = {c[2] / 255 * look.bright, c[1] / 255 * look.bright, c[0] / 255 * look.bright};
              for (double& q : rgb) q = (q - 0.5) * look.contrast + 0.5;
              double o3[3];
              for (int i = 0; i < 3; ++i) o3[i] = M[i][0] * rgb[0] + M[i][1] * rgb[1] + M[i][2] * rgb[2];
              c[2] = std::clamp(o3[0], 0.0, 1.0) * 255; c[1] = std::clamp(o3[1], 0.0, 1.0) * 255; c[0] = std::clamp(o3[2], 0.0, 1.0) * 255;
            }
          }
          const double a = c[3] / 255 * cov;
          float* L = &fxL[(size_t(yy) * lw + xx) * 4];
          L[0] = float(c[0] * a); L[1] = float(c[1] * a); L[2] = float(c[2] * a); L[3] = float(a);
        }
      }
    });
    // separable box blur (3 passes ~ gaussian) over `ch` interleaved channels
    auto boxBlur = [&](std::vector<float>& img, int ch, double radius) {
      const int R = std::max(1, int(radius + 0.5));
      fxT.resize(img.size());
      for (int pass = 0; pass < 3; ++pass) {
        ParRows(lh, [&](int y0, int y1) {
          for (int y = y0; y < y1; ++y)
            for (int k = 0; k < ch; ++k) {
              const float* in = &img[size_t(y) * lw * ch];
              float* out = &fxT[size_t(y) * lw * ch];
              double acc = 0;
              for (int xx = -R; xx <= R; ++xx) acc += (xx >= 0 && xx < lw) ? in[xx * ch + k] : 0;
              for (int xx = 0; xx < lw; ++xx) {
                out[xx * ch + k] = float(acc / (2 * R + 1));
                acc += (xx + R + 1 < lw ? in[(xx + R + 1) * ch + k] : 0) - (xx - R >= 0 ? in[(xx - R) * ch + k] : 0);
              }
            }
        });
        ParRows(lw, [&](int x0, int x1) {
          for (int xx = x0; xx < x1; ++xx)
            for (int k = 0; k < ch; ++k) {
              double acc = 0;
              for (int y = -R; y <= R; ++y) acc += (y >= 0 && y < lh) ? fxT[(size_t(y) * lw + xx) * ch + k] : 0;
              for (int y = 0; y < lh; ++y) {
                img[(size_t(y) * lw + xx) * ch + k] = float(acc / (2 * R + 1));
                acc += (y + R + 1 < lh ? fxT[(size_t(y + R + 1) * lw + xx) * ch + k] : 0) - (y - R >= 0 ? fxT[(size_t(y - R) * lw + xx) * ch + k] : 0);
              }
            }
        });
      }
    };
    if (blurR > 0.3) boxBlur(fxL, 4, blurR);
    const size_t stride = size_t(ow) * 4;
    auto paintMask = [&](const std::vector<float>& m, COLORREF col, double alpha, int ox, int oy) {
      const float cr = GetRValue(col), cg = GetGValue(col), cb = GetBValue(col);
      ParRows(lh, [&](int y0, int y1) {
        for (int yy = y0; yy < y1; ++yy) {
          const int y = ly0 + yy + oy;
          if (y < 0 || y >= oh) continue;
          uint8_t* row = bits + size_t(y) * stride;
          for (int xx = 0; xx < lw; ++xx) {
            const int X = lx0 + xx + ox;
            if (X < 0 || X >= ow) continue;
            const float a = float(std::min(1.f, m[size_t(yy) * lw + xx]) * alpha);
            if (a <= 0.002f) continue;
            uint8_t* p = row + X * 4;
            p[0] = uint8_t(p[0] + (cb - p[0]) * a); p[1] = uint8_t(p[1] + (cg - p[1]) * a); p[2] = uint8_t(p[2] + (cr - p[2]) * a);
          }
        }
      });
    };
    std::vector<float> glowM;
    if (look.glow > 0) {  // glow from the picture's shape, a bit stronger than a plain blur so it reads as light
      glowM.resize(n);
      for (size_t i = 0; i < n; ++i) glowM[i] = fxL[i * 4 + 3];
      boxBlur(glowM, 1, glowR);
      for (auto& v : glowM) v = std::min(1.f, v * 1.6f);
    }
    if (x.shadowOpacity > 0) {  // shadow of the picture (and its glow), like CSS drop-shadow after it
      fxA.resize(n);
      for (size_t i = 0; i < n; ++i) { const float a = fxL[i * 4 + 3]; fxA[i] = glowM.empty() ? a : a + glowM[i] * (1 - a); }
      if (shR > 0.3) boxBlur(fxA, 1, shR);
      paintMask(fxA, x.shadowColor, x.shadowOpacity * opacity, int(std::lround(x.shadowX * S)), int(std::lround(x.shadowY * S)));
    }
    if (!glowM.empty()) paintMask(glowM, x.glowColor, opacity, 0, 0);
    // the picture itself (premultiplied)
    ParRows(lh, [&](int y0, int y1) {
      for (int yy = y0; yy < y1; ++yy) {
        const int y = ly0 + yy;
        if (y < 0 || y >= oh) continue;
        uint8_t* row = bits + size_t(y) * stride;
        for (int xx = 0; xx < lw; ++xx) {
          const int X = lx0 + xx;
          if (X < 0 || X >= ow) continue;
          const float* L = &fxL[(size_t(yy) * lw + xx) * 4];
          const float a = float(L[3] * opacity);
          if (a <= 0.002f) continue;
          uint8_t* p = row + X * 4;
          for (int k = 0; k < 3; ++k) p[k] = uint8_t(std::clamp(p[k] * (1 - a) + L[k] * opacity, 0.0, 255.0));
        }
      }
    });
  }

  // transition: blend surface 1 (outgoing) and 2 (incoming) into surface 0. p = eased progress 0..1
  void Composite(const std::string& type, double p) {
    GdiFlush();
    const uint8_t* A = surf[1].bits;
    const uint8_t* B = surf[2].bits;
    uint8_t* O = surf[0].bits;
    const size_t px = size_t(ow) * oh, row = size_t(ow) * 4;
    auto lerp = [&](const uint8_t* x, const uint8_t* y, int a256, uint8_t* o, size_t n) {
      for (size_t i = 0; i < n * 4; ++i) o[i] = uint8_t(x[i] + (((int(y[i]) - x[i]) * a256) >> 8));
    };
    auto dir = [&](const char* d) { return type.size() >= strlen(d) && type.compare(type.size() - strlen(d), strlen(d), d) == 0; };
    const bool L = dir("_left"), R = dir("_right"), U = dir("_up"), D = dir("_down");
    if (type.rfind("dip", 0) == 0) {
      const uint8_t c = type == "dip_white" ? 255 : 0;
      std::vector<uint8_t> col(row, c);
      if (type == "dip_amber") {
        for (size_t x = 0; x < row; x += 4) {
          col[x] = 64;
          col[x + 1] = 150;
          col[x + 2] = 255;
        }
      }
      for (int y = 0; y < oh; ++y) {
        const size_t o = size_t(y) * row;
        if (p < 0.5) lerp(A + o, col.data(), int(p * 2 * 256), O + o, ow);
        else lerp(col.data(), B + o, int((p - 0.5) * 2 * 256), O + o, ow);
      }
    } else if (type.rfind("push", 0) == 0 || type.rfind("whip", 0) == 0 || type.rfind("slide", 0) == 0) {
      // push / whip: both move; slide: B moves over a still A
      const bool slide = type.rfind("slide", 0) == 0;
      if (L || R) {
        const int off = int(p * ow);
        for (int y = 0; y < oh; ++y) {
          const size_t o = size_t(y) * row;
          // L: content moves left, B enters from the right
          for (int x = 0; x < ow; ++x) {
            const int sx = L ? x + off : x - off;  // position in the A+B strip
            const uint8_t* src;
            if (L) src = sx < ow ? (slide ? A + o + size_t(x) * 4 : A + o + size_t(sx) * 4) : B + o + size_t(sx - ow) * 4;
            else src = sx >= 0 ? (slide ? A + o + size_t(x) * 4 : A + o + size_t(sx) * 4) : B + o + size_t(sx + ow) * 4;
            memcpy(O + o + size_t(x) * 4, src, 4);
          }
        }
      } else {
        const int off = int(p * oh);
        for (int y = 0; y < oh; ++y) {
          const int sy = U ? y + off : y - off;
          const uint8_t* src;
          if (U) src = sy < oh ? (slide ? A + size_t(y) * row : A + size_t(sy) * row) : B + size_t(sy - oh) * row;
          else src = sy >= 0 ? (slide ? A + size_t(y) * row : A + size_t(sy) * row) : B + size_t(sy + oh) * row;
          memcpy(O + size_t(y) * row, src, row);
        }
      }
      if (type.rfind("whip", 0) == 0) {  // motion blur along the move, strongest mid-way
        const int rad = int((L || R ? ow : oh) * 0.06 * std::sin(p * 3.14159265));
        if (rad > 1) BlurDir(O, L || R, rad);
      }
    } else if (type.rfind("wipe", 0) == 0) {
      const double soft = 0.05;
      const double edge = p * (1 + soft);  // 0..1+soft along the wipe direction
      for (int y = 0; y < oh; ++y)
        for (int x = 0; x < ow; ++x) {
          // position along the wipe, 0 where it starts
          const double u = L ? 1 - (x + 0.5) / ow : R ? (x + 0.5) / ow : U ? 1 - (y + 0.5) / oh : (y + 0.5) / oh;
          const int a = int(std::clamp((edge - u) / soft, 0.0, 1.0) * 256);
          const size_t i = (size_t(y) * ow + x) * 4;
          lerp(A + i, B + i, a, O + i, 1);
        }
    } else if (type == "zoom") {  // punch in on A, B settles from zoomed-in, crossfade between
      const double sa = 1 + 0.6 * p, sb = 1 + 0.6 * (1 - p);
      const int a256 = int(p * 256);
      const double cx = ow / 2.0, cy = oh / 2.0;
      for (int y = 0; y < oh; ++y) {
        const int ya = std::clamp(int(cy + (y - cy) / sa), 0, oh - 1), yb = std::clamp(int(cy + (y - cy) / sb), 0, oh - 1);
        for (int x = 0; x < ow; ++x) {
          const int xa = std::clamp(int(cx + (x - cx) / sa), 0, ow - 1), xb = std::clamp(int(cx + (x - cx) / sb), 0, ow - 1);
          lerp(A + (size_t(ya) * ow + xa) * 4, B + (size_t(yb) * ow + xb) * 4, a256, O + (size_t(y) * ow + x) * 4, 1);
        }
      }
    } else {  // crossfade (dissolve)
      lerp(A, B, int(p * 256), O, px);
    }
  }
  // box blur along x (horizontal) or y, radius r, in place
  void BlurDir(uint8_t* img, bool horizontal, int r) {
    const int len = horizontal ? ow : oh, lines = horizontal ? oh : ow;
    ParRows(lines, [&](int l0, int l1) {
    std::vector<uint32_t> acc(size_t(len + 1) * 3);
    std::vector<uint8_t> line(size_t(len) * 4);
    for (int l = l0; l < l1; ++l) {
      auto at = [&](int i) -> uint8_t* { return horizontal ? img + (size_t(l) * ow + i) * 4 : img + (size_t(i) * ow + l) * 4; };
      for (int i = 0; i < len; ++i) {
        const uint8_t* q = at(i);
        for (int c = 0; c < 3; ++c) acc[size_t(i + 1) * 3 + c] = acc[size_t(i) * 3 + c] + q[c];
      }
      for (int i = 0; i < len; ++i) {
        const int a = std::max(0, i - r), b = std::min(len, i + r + 1), n = b - a;
        for (int c = 0; c < 3; ++c) line[size_t(i) * 4 + c] = uint8_t((acc[size_t(b) * 3 + c] - acc[size_t(a) * 3 + c]) / n);
      }
      for (int i = 0; i < len; ++i) memcpy(at(i), &line[size_t(i) * 4], 3);
    }
    });
  }

  std::map<int, HFONT> fonts;
  std::vector<uint8_t> bgSmall;  // blurred background (fill = blur)

  // copy the crop rect out of a decoded frame and scale it into dst (whole canvas when dst is empty)
  void Draw(const BYTE* scan0, LONG pitch, RECT crop, RECT dst = {}, bool blurBg = false, bool clear = true) {
    const int cw = crop.right - crop.left, ch = crop.bottom - crop.top;
    if (dst.right <= dst.left) dst = {0, 0, ow, oh};
    const bool full = dst.left == 0 && dst.top == 0 && dst.right == ow && dst.bottom == oh;
    GdiFlush();
    if (!full) {
      if (blurBg) {
        tmp.resize(size_t(cw) * ch * 4);
        for (int y = 0; y < ch; ++y)
          memcpy(tmp.data() + size_t(y) * cw * 4, scan0 + (crop.top + y) * pitch + crop.left * 4, size_t(cw) * 4);
        Background(cw, ch);
      } else if (clear) memset(bits, 0, size_t(ow) * oh * 4);
      ScaleInto(scan0, pitch, crop, dst);
      return;
    }
    if (cw == ow && ch == oh) {
      ParRows(oh, [&](int y0, int y1) {
        for (int y = y0; y < y1; ++y) memcpy(bits + size_t(y) * ow * 4, scan0 + (crop.top + y) * pitch + crop.left * 4, size_t(ow) * 4);
      });
      return;
    }
    ScaleInto(scan0, pitch, crop, dst);
  }

  // resize the crop rect of a BGRA frame into dst on the current surface, on all cores.
  // bilinear; when shrinking by more than 1.5x it averages 2x2 bilinear samples per pixel (like GDI's HALFTONE)
  void ScaleInto(const BYTE* scan0, LONG pitch, RECT crop, RECT dst) {
    const int cw = crop.right - crop.left, ch = crop.bottom - crop.top;
    const int dw = dst.right - dst.left, dh = dst.bottom - dst.top;
    if (cw <= 0 || ch <= 0 || dw <= 0 || dh <= 0) return;
    const double sx = double(cw) / dw, sy = double(ch) / dh;
    const int tx = sx > 1.5 ? 2 : 1, ty = sy > 1.5 ? 2 : 1;
    struct Tap { int x0, x1, w; };
    std::vector<Tap> xt(size_t(dw) * tx);
    for (int x = 0; x < dw; ++x)
      for (int k = 0; k < tx; ++k) {
        const double fx = std::clamp((x + (k + 0.5) / tx) * sx - 0.5, 0.0, cw - 1.0);
        const int i0 = int(fx);
        xt[size_t(x) * tx + k] = {crop.left + i0, crop.left + std::min(cw - 1, i0 + 1), int((fx - i0) * 256)};
      }
    const int yA = std::max(0, int(dst.top)), yB = std::min(oh, int(dst.bottom));
    const int xA = std::max(0, int(dst.left)), xB = std::min(ow, int(dst.right));
    const int div = tx * ty;
    ParRows(yB - yA, [&](int r0, int r1) {
      for (int y = yA + r0; y < yA + r1; ++y) {
        const int yy = y - dst.top;
        const BYTE* rows[2][2];
        int wy[2];
        for (int k = 0; k < ty; ++k) {
          const double fy = std::clamp((yy + (k + 0.5) / ty) * sy - 0.5, 0.0, ch - 1.0);
          const int j0 = int(fy);
          rows[k][0] = scan0 + LONG(crop.top + j0) * pitch;
          rows[k][1] = scan0 + LONG(crop.top + std::min(ch - 1, j0 + 1)) * pitch;
          wy[k] = int((fy - j0) * 256);
        }
        uint8_t* out = bits + (size_t(y) * ow) * 4;
        for (int x = xA; x < xB; ++x) {
          const Tap* tp = &xt[size_t(x - dst.left) * tx];
          int acc[3] = {0, 0, 0};
          for (int ky = 0; ky < ty; ++ky)
            for (int kx = 0; kx < tx; ++kx) {
              const Tap& t = tp[kx];
              const BYTE *a = rows[ky][0] + t.x0 * 4, *b = rows[ky][0] + t.x1 * 4, *c = rows[ky][1] + t.x0 * 4, *d = rows[ky][1] + t.x1 * 4;
              for (int ch3 = 0; ch3 < 3; ++ch3) {
                const int top = a[ch3] * 256 + (b[ch3] - a[ch3]) * t.w;
                const int bot = c[ch3] * 256 + (d[ch3] - c[ch3]) * t.w;
                acc[ch3] += (top * 256 + (bot - top) * wy[ky]) >> 16;
              }
            }
          uint8_t* o = out + size_t(x) * 4;
          o[0] = uint8_t(acc[0] / div); o[1] = uint8_t(acc[1] / div); o[2] = uint8_t(acc[2] / div); o[3] = 255;
        }
      }
    });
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
    ParRows(oh, [&](int ya, int yb) {
    for (int y = ya; y < yb; ++y) {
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
    });
  }

  // colour grade + dip-to-colour fade (CSS-like: brightness multiplies, contrast around mid-grey)
  void Grade(double bright, double contrast, double sat, double fadeA, COLORREF fc) {
    if (bright == 1 && contrast == 1 && sat == 1 && fadeA <= 0) return;
    GdiFlush();
    uint8_t lut[256];
    for (int v = 0; v < 256; ++v) lut[v] = uint8_t(std::clamp((v * bright - 128) * contrast + 128, 0.0, 255.0));
    const int s256 = int(sat * 256), a256 = int(std::clamp(fadeA, 0.0, 1.0) * 256);
    const int fr = GetRValue(fc), fg = GetGValue(fc), fb = GetBValue(fc);
    ParRows(oh, [&](int y0, int y1) {
    uint8_t* p = bits + size_t(y0) * ow * 4;
    for (size_t i = 0, n = size_t(ow) * (y1 - y0); i < n; ++i, p += 4) {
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
    });
  }

  // ---- colour page: per-channel curves (same maths as the app preview) + saturation / vibrance ----
  struct GradeLut { uint8_t c[3][256]; double sat = 1, vib = 0; bool identity = true; };
  static GradeLut MakeLut(const Segment& g) {
    GradeLut L;
    const double gain[3] = {1 - 0.12 * g.temp + 0.04 * g.tint, 1 - 0.08 * g.tint, 1 + 0.12 * g.temp + 0.04 * g.tint};  // B, G, R
    auto smooth = [](double a, double b, double v) { const double t = std::clamp((v - a) / (b - a), 0.0, 1.0); return t * t * (3 - 2 * t); };
    for (int ch = 0; ch < 3; ++ch)
      for (int v = 0; v < 256; ++v) {
        double x = v / 255.0 * g.bright * std::pow(2.0, g.exposure) * gain[ch];
        x += g.hi * 0.25 * smooth(0.5, 1.0, x);
        x += g.sh * 0.25 * (1 - smooth(0.0, 0.5, x));
        x = (x - 0.5) * g.contrast + 0.5;
        x += g.splitAmt * 0.6 * (g.splitSh[ch] * (1 - x) * (1 - x) + g.splitHi[ch] * x * x);
        L.c[ch][v] = uint8_t(std::clamp(x, 0.0, 1.0) * 255 + 0.5);
        if (L.c[ch][v] != v) L.identity = false;
      }
    L.sat = g.sat;
    L.vib = g.vib;
    if (g.sat != 1 || g.vib != 0) L.identity = false;
    return L;
  }
  void ApplyLut(const GradeLut& L) {
    if (L.identity) return;
    GdiFlush();
    ParRows(oh, [&](int y0, int y1) {
    uint8_t* p = bits + size_t(y0) * ow * 4;
    for (size_t i = 0, n = size_t(ow) * (y1 - y0); i < n; ++i, p += 4) {
      int b = L.c[0][p[0]], g = L.c[1][p[1]], r = L.c[2][p[2]];
      if (L.sat != 1 || L.vib != 0) {
        const int mx = std::max({r, g, b}), mn = std::min({r, g, b});
        const double s = std::max(0.0, L.sat * (1 + L.vib * (1 - (mx - mn) / 255.0)));
        const double y = r * 0.299 + g * 0.587 + b * 0.114;
        r = std::clamp(int(y + (r - y) * s), 0, 255);
        g = std::clamp(int(y + (g - y) * s), 0, 255);
        b = std::clamp(int(y + (b - y) * s), 0, 255);
      }
      p[0] = uint8_t(b); p[1] = uint8_t(g); p[2] = uint8_t(r);
    }
    });
  }

  // ---- effects (current surface) ----
  std::vector<uint8_t> fxTmp;
  std::vector<float> fxSmall;
  std::vector<uint16_t> vigMask;
  double vigAmt = -1;
  static void BoxBlurF(float* img, int w, int h, int r) {  // 3-channel float, in place
    std::vector<float> line(size_t(std::max(w, h)) * 3), acc(size_t(std::max(w, h) + 1) * 3);
    for (int pass = 0; pass < 2; ++pass) {
      const bool horiz = pass == 0;
      const int len = horiz ? w : h, lines = horiz ? h : w;
      for (int l = 0; l < lines; ++l) {
        auto at = [&](int i) -> float* { return horiz ? img + (size_t(l) * w + i) * 3 : img + (size_t(i) * w + l) * 3; };
        for (int i = 0; i < len; ++i)
          for (int c = 0; c < 3; ++c) acc[size_t(i + 1) * 3 + c] = acc[size_t(i) * 3 + c] + at(i)[c];
        for (int i = 0; i < len; ++i) {
          const int a = std::max(0, i - r), b = std::min(len, i + r + 1);
          for (int c = 0; c < 3; ++c) line[size_t(i) * 3 + c] = (acc[size_t(b) * 3 + c] - acc[size_t(a) * 3 + c]) / (b - a);
        }
        for (int i = 0; i < len; ++i) memcpy(at(i), &line[size_t(i) * 3], 3 * sizeof(float));
      }
    }
  }
  void FxBlur(double amt) {
    const int r = int(amt * oh / 60);
    if (r < 1) return;
    GdiFlush();
    BlurDir(bits, true, r);
    BlurDir(bits, false, r);
  }
  void FxSharpen(double amt) {
    if (amt <= 0) return;
    GdiFlush();
    fxTmp.assign(bits, bits + size_t(ow) * oh * 4);
    BlurDir(fxTmp.data(), true, 1);
    BlurDir(fxTmp.data(), false, 1);
    const int k = int(amt * 2.0 * 256);
    ParRows(oh, [&](int y0, int y1) {
      for (size_t i = size_t(y0) * ow * 4, n = size_t(y1) * ow * 4; i < n; ++i) {
        if ((i & 3) == 3) continue;
        bits[i] = uint8_t(std::clamp(int(bits[i]) + (((int(bits[i]) - fxTmp[i]) * k) >> 8), 0, 255));
      }
    });
  }
  void FxGlow(double amt) {  // bloom: bright parts bleed light
    if (amt <= 0) return;
    GdiFlush();
    const int sw = std::max(4, ow / 4), sh = std::max(4, oh / 4);
    fxSmall.assign(size_t(sw) * sh * 3, 0.f);
    for (int y = 0; y < sh; ++y)
      for (int x = 0; x < sw; ++x) {
        const uint8_t* p = bits + (size_t(std::min(oh - 1, y * 4 + 1)) * ow + std::min(ow - 1, x * 4 + 1)) * 4;
        const float l = (p[2] * 0.299f + p[1] * 0.587f + p[0] * 0.114f) / 255.f;
        const float k = std::max(0.f, (l - 0.55f) / 0.45f);
        for (int c = 0; c < 3; ++c) fxSmall[(size_t(y) * sw + x) * 3 + c] = p[c] * k;
      }
    BoxBlurF(fxSmall.data(), sw, sh, std::max(2, sh / 40));
    BoxBlurF(fxSmall.data(), sw, sh, std::max(2, sh / 40));
    const float a = float(amt * 1.6);
    ParRows(oh, [&](int ya, int yb) {
    for (int y = ya; y < yb; ++y) {
      const float fy = std::clamp((y + 0.5f) / 4 - 0.5f, 0.f, float(sh - 1));
      const int y0 = int(fy), y1 = std::min(sh - 1, y0 + 1);
      const float wy = fy - y0;
      uint8_t* row = bits + size_t(y) * ow * 4;
      for (int x = 0; x < ow; ++x) {
        const float fx = std::clamp((x + 0.5f) / 4 - 0.5f, 0.f, float(sw - 1));
        const int x0 = int(fx), x1 = std::min(sw - 1, x0 + 1);
        const float wx = fx - x0;
        for (int c = 0; c < 3; ++c) {
          const float v = (fxSmall[(size_t(y0) * sw + x0) * 3 + c] * (1 - wx) + fxSmall[(size_t(y0) * sw + x1) * 3 + c] * wx) * (1 - wy) +
                          (fxSmall[(size_t(y1) * sw + x0) * 3 + c] * (1 - wx) + fxSmall[(size_t(y1) * sw + x1) * 3 + c] * wx) * wy;
          row[x * 4 + c] = uint8_t(std::min(255.f, row[x * 4 + c] + v * a));
        }
      }
    }
    });
  }
  void FxChroma(double amt) {  // red / blue split towards the edges
    if (amt <= 0) return;
    GdiFlush();
    const double d = amt * ow * 0.008, cx = ow / 2.0;
    ParRows(oh, [&](int ya, int yb) {
    std::vector<uint8_t> row(size_t(ow) * 4);
    for (int y = ya; y < yb; ++y) {
      uint8_t* p = bits + size_t(y) * ow * 4;
      memcpy(row.data(), p, row.size());
      for (int x = 0; x < ow; ++x) {
        const double k = (x - cx) / cx * d;
        const int xr = std::clamp(int(x - k), 0, ow - 1), xb = std::clamp(int(x + k), 0, ow - 1);
        p[x * 4 + 2] = row[size_t(xr) * 4 + 2];
        p[x * 4 + 0] = row[size_t(xb) * 4 + 0];
      }
    }
    });
  }
  void FxPosterize(double amt) {  // fewer colour levels: comic / poster look
    if (amt <= 0) return;
    GdiFlush();
    const int n = std::max(2, int(std::lround(16 - amt * 13)));
    uint8_t lut[256];
    for (int v = 0; v < 256; ++v) lut[v] = uint8_t(std::min(255, int(std::floor(v / 256.0 * n)) * 255 / (n - 1)));
    ParRows(oh, [&](int y0, int y1) {
      uint8_t* p = bits + size_t(y0) * ow * 4;
      for (size_t i = 0, c = size_t(ow) * (y1 - y0); i < c; ++i, p += 4) { p[0] = lut[p[0]]; p[1] = lut[p[1]]; p[2] = lut[p[2]]; }
    });
  }
  void FxPixelate(double amt) {  // big square blocks (censor / retro)
    if (amt <= 0) return;
    GdiFlush();
    const int b = std::max(2, int(amt * oh / 30));
    ParRows((oh + b - 1) / b, [&](int r0, int r1) {
    for (int y0 = r0 * b; y0 < std::min(oh, r1 * b); y0 += b)
      for (int x0 = 0; x0 < ow; x0 += b) {
        const int y1 = std::min(oh, y0 + b), x1 = std::min(ow, x0 + b);
        unsigned sum[3] = {0, 0, 0}, n = 0;
        for (int y = y0; y < y1; y += 2)
          for (int x = x0; x < x1; x += 2) { const uint8_t* q = bits + (size_t(y) * ow + x) * 4; sum[0] += q[0]; sum[1] += q[1]; sum[2] += q[2]; ++n; }
        if (!n) continue;
        const uint8_t c0 = uint8_t(sum[0] / n), c1 = uint8_t(sum[1] / n), c2 = uint8_t(sum[2] / n);
        for (int y = y0; y < y1; ++y) {
          uint8_t* q = bits + (size_t(y) * ow + x0) * 4;
          for (int x = x0; x < x1; ++x, q += 4) { q[0] = c0; q[1] = c1; q[2] = c2; }
        }
      }
    });
  }
  uint32_t grainSeed = 0x9E3779B9u;
  void FxGrain(double amt) {  // fresh film grain every frame
    if (amt <= 0) return;
    GdiFlush();
    const int k = int(amt * 70);
    const uint32_t seed = grainSeed = grainSeed * 1664525u + 1013904223u;
    ParRows(oh, [&](int y0, int y1) {
    uint32_t r = seed ^ (uint32_t(y0 + 1) * 2654435761u);
    if (!r) r = 1;
    uint8_t* p = bits + size_t(y0) * ow * 4;
    for (size_t i = 0, c = size_t(ow) * (y1 - y0); i < c; ++i, p += 4) {
      r ^= r << 13; r ^= r >> 17; r ^= r << 5;
      const int d = int(r & 255) - 128;
      const int off = (d * k) >> 7;
      p[0] = uint8_t(std::clamp(p[0] + off, 0, 255));
      p[1] = uint8_t(std::clamp(p[1] + off, 0, 255));
      p[2] = uint8_t(std::clamp(p[2] + off, 0, 255));
    }
    });
  }
  void FxLetterbox(double amt) {  // cinema bars top and bottom
    if (amt <= 0) return;
    GdiFlush();
    const int bar = std::min(oh / 2, int(amt * oh * 0.125));
    for (int y = 0; y < bar; ++y) {
      memset(bits + size_t(y) * ow * 4, 0, size_t(ow) * 4);
      memset(bits + size_t(oh - 1 - y) * ow * 4, 0, size_t(ow) * 4);
    }
  }
  void FxMirror(int mode) {
    if (!mode) return;
    GdiFlush();
    const size_t row = size_t(ow) * 4;
    if (mode == 1 || mode == 3) {
      for (int y = 0; y < oh; ++y) {
        uint32_t* p = reinterpret_cast<uint32_t*>(bits + y * row);
        if (mode == 1) std::reverse(p, p + ow);
        else for (int x = 0; x < ow / 2; ++x) p[ow - 1 - x] = p[x];  // left half mirrored onto the right
      }
    } else if (mode == 2) {
      std::vector<uint8_t> tmpRow(row);
      for (int y = 0; y < oh / 2; ++y) {
        uint8_t* a = bits + y * row;
        uint8_t* b = bits + size_t(oh - 1 - y) * row;
        memcpy(tmpRow.data(), a, row); memcpy(a, b, row); memcpy(b, tmpRow.data(), row);
      }
    }
  }
  // frame blending: each frame keeps a trail of the last ones (smooth, cinematic motion)
  void FxMotionBlur(double amt, std::vector<uint8_t>& prev) {
    if (amt <= 0) return;
    GdiFlush();
    const size_t n = size_t(ow) * oh * 4;
    if (prev.size() != n) { prev.assign(bits, bits + n); return; }
    const int a = int(amt * 0.8 * 256);
    ParRows(oh, [&](int y0, int y1) {
      for (size_t i = size_t(y0) * ow * 4, e = size_t(y1) * ow * 4; i < e; ++i) bits[i] = prev[i] = uint8_t(bits[i] + (((int(prev[i]) - bits[i]) * a) >> 8));
    });
  }
  // radial blur streaking out from the centre (the crosshair)
  void FxZoomBlur(double amt) {
    if (amt <= 0) return;
    GdiFlush();
    fxTmp.assign(bits, bits + size_t(ow) * oh * 4);
    const double cx = ow / 2.0, cy = oh / 2.0, st = amt * 0.035;
    constexpr int N = 6;
    ParRows(oh, [&](int ya, int yb) {
    for (int y = ya; y < yb; ++y) {
      uint8_t* o = bits + size_t(y) * ow * 4;
      for (int x = 0; x < ow; ++x) {
        int acc[3] = {0, 0, 0};
        for (int k = 0; k < N; ++k) {
          const double sc = 1 - k * st;
          const int sx = std::clamp(int(cx + (x - cx) * sc), 0, ow - 1), sy = std::clamp(int(cy + (y - cy) * sc), 0, oh - 1);
          const uint8_t* q = fxTmp.data() + (size_t(sy) * ow + sx) * 4;
          acc[0] += q[0]; acc[1] += q[1]; acc[2] += q[2];
        }
        o[x * 4] = uint8_t(acc[0] / N); o[x * 4 + 1] = uint8_t(acc[1] / N); o[x * 4 + 2] = uint8_t(acc[2] / N);
      }
    }
    });
  }
  // digital glitch: torn horizontal strips, colour split, bursts
  // where the glitch tears the picture this frame (the same plan drives the CPU and GPU versions)
  struct GlitchStrip { int y0, h, off, cs; };
  struct GlitchPlan { std::vector<GlitchStrip> strips; double chroma = 0; };
  static GlitchPlan PlanGlitch(double amt, int64_t frame, int ow, int oh) {
    GlitchPlan g;
    uint32_t r = uint32_t(frame / 2) * 2654435761u + 12345u;
    auto rnd = [&]() { r ^= r << 13; r ^= r >> 17; r ^= r << 5; return (r & 0xFFFF) / 65535.0; };
    const double burst = rnd() < 0.3 + amt * 0.5 ? 1.0 : 0.25;
    const double k = amt * burst;
    const int strips = 2 + int(rnd() * (3 + amt * 6));
    for (int i = 0; i < strips; ++i) {
      GlitchStrip st;
      st.y0 = int(rnd() * oh); st.h = std::max(2, int(oh * (0.01 + rnd() * 0.07)));
      st.off = int((rnd() - 0.5) * 2 * ow * 0.08 * k);
      st.cs = int(ow * 0.006 * k) + 1;
      g.strips.push_back(st);
    }
    if (burst > 0.5 && rnd() < amt * 0.25) g.chroma = k * 0.8;  // occasional full-frame split
    return g;
  }
  void FxGlitch(double amt, int64_t frame) {
    if (amt <= 0) return;
    GdiFlush();
    const GlitchPlan plan = PlanGlitch(amt, frame, ow, oh);
    std::vector<uint8_t> row(size_t(ow) * 4);
    for (const auto& st : plan.strips) {
      const int y0 = st.y0, hgt = st.h, off = st.off, cs = st.cs;
      for (int y = y0; y < std::min(oh, y0 + hgt); ++y) {
        uint8_t* p = bits + size_t(y) * ow * 4;
        memcpy(row.data(), p, row.size());
        for (int x = 0; x < ow; ++x) {
          const int sx = ((x - off) % ow + ow) % ow;
          const int rx = ((sx + cs) % ow + ow) % ow, bx = ((sx - cs) % ow + ow) % ow;
          p[x * 4 + 2] = row[size_t(rx) * 4 + 2];
          p[x * 4 + 1] = row[size_t(sx) * 4 + 1];
          p[x * 4 + 0] = row[size_t(bx) * 4 + 0];
        }
      }
    }
    if (plan.chroma > 0) FxChroma(plan.chroma);
  }
  // keep one colour, everything else goes black and white
  void FxColorPop(double amt, double hue) {
    if (amt <= 0) return;
    GdiFlush();
    ParRows(oh, [&](int y0, int y1) {
    uint8_t* p = bits + size_t(y0) * ow * 4;
    for (size_t i = 0, n = size_t(ow) * (y1 - y0); i < n; ++i, p += 4) {
      const int b = p[0], g = p[1], r = p[2];
      const int mx = std::max({r, g, b}), mn = std::min({r, g, b}), c = mx - mn;
      double keep = 0;
      if (c > 25) {
        double hh;
        if (mx == r) hh = 60.0 * std::fmod((g - b) / double(c) + 6, 6.0);
        else if (mx == g) hh = 60.0 * ((b - r) / double(c) + 2);
        else hh = 60.0 * ((r - g) / double(c) + 4);
        double d = std::fabs(hh - hue);
        d = std::min(d, 360 - d);
        keep = std::clamp((45 - d) / 20, 0.0, 1.0) * std::clamp((c - 25) / 40.0, 0.0, 1.0);
      }
      const double k = amt * (1 - keep);
      const double y = r * 0.299 + g * 0.587 + b * 0.114;
      p[2] = uint8_t(r + (y - r) * k); p[1] = uint8_t(g + (y - g) * k); p[0] = uint8_t(b + (y - b) * k);
    }
    });
  }
  // VHS / CRT: wobble, colour bleed, scanlines, a rolling tracking band, a bit of noise
  void FxVhs(double amt, double t) {
    if (amt <= 0) return;
    GdiFlush();
    const int band = int(std::fmod(t * 0.35, 1.2) * oh) - oh / 10;
    ParRows(oh, [&](int ya, int yb) {
    std::vector<uint8_t> row(size_t(ow) * 4);
    uint32_t r = (uint32_t(t * 1000) * 2246822519u + 7u) ^ (uint32_t(ya + 1) * 2654435761u);
    if (!r) r = 1;
    for (int y = ya; y < yb; ++y) {
      uint8_t* p = bits + size_t(y) * ow * 4;
      memcpy(row.data(), p, row.size());
      const bool inBand = y >= band && y < band + oh / 40;
      const int wob = int(std::sin(y * 0.045 + t * 9) * amt * ow * 0.0025 + (inBand ? amt * ow * 0.02 : 0));
      const int bleed = 2 + int(amt * ow * 0.004);
      const double scan = (y & 1) ? 1 - 0.28 * amt : 1.0;
      for (int x = 0; x < ow; ++x) {
        const int sx = std::clamp(x - wob, 0, ow - 1);
        const int rx = std::clamp(sx + bleed, 0, ow - 1);
        int R = row[size_t(rx) * 4 + 2], G = row[size_t(sx) * 4 + 1], B = row[size_t(std::clamp(sx - bleed / 2, 0, ow - 1)) * 4];
        if (inBand) { r ^= r << 13; r ^= r >> 17; r ^= r << 5; const int nz = int((r & 127) * amt) - int(48 * amt); R += nz; G += nz; B += nz; }
        p[x * 4 + 2] = uint8_t(std::clamp(int(R * scan), 0, 255));
        p[x * 4 + 1] = uint8_t(std::clamp(int(G * scan), 0, 255));
        p[x * 4 + 0] = uint8_t(std::clamp(int(B * scan), 0, 255));
      }
    }
    });
  }
  void FxVignette(double amt) {
    if (amt <= 0) return;
    GdiFlush();
    if (vigAmt != amt || vigMask.size() != size_t(ow) * oh) {
      vigAmt = amt;
      vigMask.resize(size_t(ow) * oh);
      ParRows(oh, [&](int ya, int yb) {
      for (int y = ya; y < yb; ++y)
        for (int x = 0; x < ow; ++x) {
          const double dx = (x + 0.5 - ow / 2.0) / (ow / 2.0), dy = (y + 0.5 - oh / 2.0) / (oh / 2.0);
          const double r = std::sqrt(dx * dx + dy * dy) / 1.4142 * 1.25;
          const double t = std::clamp((r - 0.45) / 0.6, 0.0, 1.0);
          vigMask[size_t(y) * ow + x] = uint16_t((1 - amt * 0.9 * t * t * (3 - 2 * t)) * 256);
        }
      });
    }
    ParRows(oh, [&](int y0, int y1) {
      uint8_t* p = bits + size_t(y0) * ow * 4;
      for (size_t i = size_t(y0) * ow, n = size_t(y1) * ow; i < n; ++i, p += 4) {
        const int m = vigMask[i];
        p[0] = uint8_t((p[0] * m) >> 8); p[1] = uint8_t((p[1] * m) >> 8); p[2] = uint8_t((p[2] * m) >> 8);
      }
    });
  }

  // ---- titles (Studio): fonts, styles, animations ----
  std::map<std::wstring, HFONT> tfonts;
  HFONT TitleFont(const Title& t, int px) {
    const std::wstring key = t.font + L"|" + std::to_wstring(px) + (t.bold ? L"b" : L"");
    HFONT& f = tfonts[key];
    if (!f) f = CreateFontW(-px, 0, 0, 0, t.bold ? FW_HEAVY : FW_NORMAL, 0, 0, 0, DEFAULT_CHARSET, 0, 0, ANTIALIASED_QUALITY, 0, t.font.c_str());
    return f;
  }
  void DarkenRect(int x0, int y0, int x1, int y1, COLORREF col, double a) {
    x0 = std::max(0, x0); y0 = std::max(0, y0); x1 = std::min(ow, x1); y1 = std::min(oh, y1);
    const int a256 = int(std::clamp(a, 0.0, 1.0) * 256), cb = GetBValue(col), cg = GetGValue(col), cr = GetRValue(col);
    for (int y = y0; y < y1; ++y) {
      uint8_t* p = bits + (size_t(y) * ow + x0) * 4;
      for (int x = x0; x < x1; ++x, p += 4) {
        p[0] = uint8_t(p[0] + (((cb - p[0]) * a256) >> 8));
        p[1] = uint8_t(p[1] + (((cg - p[1]) * a256) >> 8));
        p[2] = uint8_t(p[2] + (((cr - p[2]) * a256) >> 8));
      }
    }
  }
  // tNow = output seconds; kf = index among kill-feed lines on screen (stacking)
  // blur / pixelate / black box over part of the current surface
  void Censor(const Spec::Censor& c, double t) {
    const double lt = t - c.start;
    const double x = c.kf.At("x", lt, c.x), y = c.kf.At("y", lt, c.y);
    const double w = c.kf.At("w", lt, c.w), h = c.kf.At("h", lt, c.h);
    const int x0 = std::clamp(int(x * ow), 0, ow), y0 = std::clamp(int(y * oh), 0, oh);
    const int x1 = std::clamp(int((x + w) * ow + 0.5), 0, ow), y1 = std::clamp(int((y + h) * oh + 0.5), 0, oh);
    const int rw = x1 - x0, rh = y1 - y0;
    if (rw < 2 || rh < 2) return;
    GdiFlush();
    const size_t stride = size_t(ow) * 4;
    // oval: only pixels inside the ellipse change
    auto inside = [&](int x, int y) {
      if (!c.round) return true;
      const double dx = (x + 0.5 - x0 - rw / 2.0) / (rw / 2.0), dy = (y + 0.5 - y0 - rh / 2.0) / (rh / 2.0);
      return dx * dx + dy * dy <= 1.0;
    };
    if (c.mode == "black") {
      ParRows(rh, [&](int a, int b) {
        for (int y = y0 + a; y < y0 + b; ++y) {
          uint8_t* row = bits + y * stride;
          for (int x = x0; x < x1; ++x)
            if (inside(x, y)) { row[x * 4] = row[x * 4 + 1] = row[x * 4 + 2] = 0; }
        }
      });
      return;
    }
    // work on a copy of the area (plus a margin, so the blur doesn't darken at the edges)
    const int pad = c.mode == "blur" ? std::max(2, int(c.amount * std::min(ow, oh) * 0.03)) : 0;
    const int bx0 = std::max(0, x0 - pad * 3), by0 = std::max(0, y0 - pad * 3);
    const int bx1 = std::min(ow, x1 + pad * 3), by1 = std::min(oh, y1 + pad * 3);
    const int bw = bx1 - bx0, bh = by1 - by0;
    std::vector<float> img(size_t(bw) * bh * 3);
    for (int y = 0; y < bh; ++y) {
      const uint8_t* row = bits + (by0 + y) * stride + bx0 * 4;
      float* o = &img[size_t(y) * bw * 3];
      for (int x = 0; x < bw; ++x) { o[x * 3] = row[x * 4]; o[x * 3 + 1] = row[x * 4 + 1]; o[x * 3 + 2] = row[x * 4 + 2]; }
    }
    if (c.mode == "pixel") {
      const int blk = std::max(4, int((0.2 + c.amount) * std::min(ow, oh) * 0.045));
      for (int by = y0; by < y1; by += blk)
        for (int bxx = x0; bxx < x1; bxx += blk) {
          const int ey = std::min(y1, by + blk), ex = std::min(x1, bxx + blk);
          double sum[3] = {0, 0, 0};
          int n = 0;
          for (int y = by; y < ey; ++y)
            for (int x = bxx; x < ex; ++x) {
              const float* p = &img[(size_t(y - by0) * bw + (x - bx0)) * 3];
              sum[0] += p[0]; sum[1] += p[1]; sum[2] += p[2];
              n++;
            }
          if (!n) continue;
          for (int y = by; y < ey; ++y) {
            uint8_t* row = bits + y * stride;
            for (int x = bxx; x < ex; ++x)
              if (inside(x, y))
                for (int k = 0; k < 3; ++k) row[x * 4 + k] = uint8_t(sum[k] / n + 0.5);
          }
        }
      return;
    }
    // blur: three box-blur passes each way (close to a gaussian), strong enough to hide text and faces
    std::vector<float> tmp(img.size());
    auto boxH = [&](std::vector<float>& src, std::vector<float>& dst, int r) {
      ParRows(bh, [&](int a, int b) {
        for (int y = a; y < b; ++y) {
          const float* in = &src[size_t(y) * bw * 3];
          float* out = &dst[size_t(y) * bw * 3];
          for (int k = 0; k < 3; ++k) {
            double acc = 0;
            for (int x = -r; x <= r; ++x) acc += in[std::clamp(x, 0, bw - 1) * 3 + k];
            for (int x = 0; x < bw; ++x) {
              out[x * 3 + k] = float(acc / (2 * r + 1));
              acc += in[std::min(x + r + 1, bw - 1) * 3 + k] - in[std::max(x - r, 0) * 3 + k];
            }
          }
        }
      });
    };
    auto boxV = [&](std::vector<float>& src, std::vector<float>& dst, int r) {
      ParRows(bw, [&](int a, int b) {
        for (int x = a; x < b; ++x)
          for (int k = 0; k < 3; ++k) {
            double acc = 0;
            for (int y = -r; y <= r; ++y) acc += src[(size_t(std::clamp(y, 0, bh - 1)) * bw + x) * 3 + k];
            for (int y = 0; y < bh; ++y) {
              dst[(size_t(y) * bw + x) * 3 + k] = float(acc / (2 * r + 1));
              acc += src[(size_t(std::min(y + r + 1, bh - 1)) * bw + x) * 3 + k] - src[(size_t(std::max(y - r, 0)) * bw + x) * 3 + k];
            }
          }
      });
    };
    for (int pass = 0; pass < 3; ++pass) {
      boxH(img, tmp, pad);
      boxV(tmp, img, pad);
    }
    ParRows(rh, [&](int a, int b) {
      for (int y = y0 + a; y < y0 + b; ++y) {
        uint8_t* row = bits + y * stride;
        const float* p = &img[size_t(y - by0) * bw * 3];
        for (int x = x0; x < x1; ++x)
          if (inside(x, y))
            for (int k = 0; k < 3; ++k) row[x * 4 + k] = uint8_t(std::clamp(p[(x - bx0) * 3 + k], 0.f, 255.f));
      }
    });
  }

  // sound visualizer: bars / lines built from segments, drawn with a distance field so the outline,
  // glow and drop shadow all come from the same shape (matches the Studio preview's canvas drawing)
  void Visualizer(const Spec::Viz& z, double t) {
    const int frames = int(z.data.size() / z.bars);
    if (frames <= 0) return;
    const int fi = std::clamp(int((t - z.start) * z.fps), 0, frames - 1);
    const uint8_t* lv = &z.data[size_t(fi) * z.bars];
    const double S = oh / 1080.0;  // sizes are in 1080p pixels
    const double X = z.x * ow, Y = z.y * oh, W = z.w * ow, H = z.h * oh, cx = X + W / 2, cy = Y + H / 2;
    struct Seg { double ax, ay, bx, by, r; };
    std::vector<Seg> segs;
    const int n = z.bars;
    auto val = [&](int i) { return std::max(0.02, lv[i] / 255.0); };
    if (z.style == "vertical") {
      const double slot = H / n, r = std::max(0.5, slot * z.thick / 2);
      for (int i = 0; i < n; ++i) { const double y = Y + (i + 0.5) * slot, hw = val(i) * W / 2; segs.push_back({cx - hw, y, cx + hw, y, r}); }
    } else if (z.style == "circle") {
      const double base = std::min(W, H) * 0.28, len = std::min(W, H) * 0.22, r = std::max(0.5, (2 * 3.14159265 * base / n) * z.thick / 2);
      for (int i = 0; i < n; ++i) {
        const double a = 2 * 3.14159265 * i / n - 3.14159265 / 2, c = std::cos(a), sn = std::sin(a), l = base + val(i) * len;
        segs.push_back({cx + c * base, cy + sn * base, cx + c * l, cy + sn * l, r});
      }
    } else if (z.style == "wave") {
      const double r = std::max(0.75, z.thick * 6 * S);
      for (int sgn = -1; sgn <= 1; sgn += 2)
        for (int i = 0; i + 1 < n; ++i) {
          const double x0 = X + W * i / (n - 1), x1 = X + W * (i + 1) / (n - 1);
          segs.push_back({x0, cy + sgn * val(i) * H / 2, x1, cy + sgn * val(i + 1) * H / 2, r});
        }
    } else {
      const double slot = W / n, r = std::max(0.5, slot * z.thick / 2);
      const bool mirror = z.style != "bars";
      for (int i = 0; i < n; ++i) {
        const double x = X + (i + 0.5) * slot, hh = val(i) * H;
        if (mirror) segs.push_back({x, cy - hh / 2, x, cy + hh / 2, r});
        else segs.push_back({x, Y + H, x, Y + H - hh, r});
      }
    }
    // working area: the shapes plus room for the outline, glow and shadow
    const double ol = z.outline * S, gl = z.glow * S / 2, sb = z.shadowBlur * S / 2;
    const double extra = ol + 3 * std::max(gl, sb) + std::max(std::fabs(z.shadowX), std::fabs(z.shadowY)) * S + 4;
    double mnx = 1e9, mny = 1e9, mxx = -1e9, mxy = -1e9;
    for (auto& g : segs) {
      mnx = std::min({mnx, g.ax - g.r, g.bx - g.r}); mxx = std::max({mxx, g.ax + g.r, g.bx + g.r});
      mny = std::min({mny, g.ay - g.r, g.by - g.r}); mxy = std::max({mxy, g.ay + g.r, g.by + g.r});
    }
    const int ax0 = std::clamp(int(mnx - extra), 0, ow), ay0 = std::clamp(int(mny - extra), 0, oh);
    const int ax1 = std::clamp(int(mxx + extra) + 1, 0, ow), ay1 = std::clamp(int(mxy + extra) + 1, 0, oh);
    const int aw = ax1 - ax0, ah = ay1 - ay0;
    if (aw < 2 || ah < 2) return;
    // distance from each pixel to the nearest bar (negative inside)
    std::vector<float> D(size_t(aw) * ah, 1e9f);
    for (auto& g : segs) {
      const double pad = g.r + ol + 2;
      const int x0 = std::max(ax0, int(std::min(g.ax, g.bx) - pad)), x1 = std::min(ax1, int(std::max(g.ax, g.bx) + pad) + 1);
      const int y0 = std::max(ay0, int(std::min(g.ay, g.by) - pad)), y1 = std::min(ay1, int(std::max(g.ay, g.by) + pad) + 1);
      const double dx = g.bx - g.ax, dy = g.by - g.ay, L2 = dx * dx + dy * dy, L = std::sqrt(L2);
      const double ux = L > 1e-9 ? dx / L : 1, uy = L > 1e-9 ? dy / L : 0;
      for (int y = y0; y < y1; ++y)
        for (int x = x0; x < x1; ++x) {
          const double px = x + 0.5 - g.ax, py = y + 0.5 - g.ay;
          double d;
          if (z.round) {
            const double tt = L2 > 1e-9 ? std::clamp((px * dx + py * dy) / L2, 0.0, 1.0) : 0;
            d = std::hypot(px - tt * dx, py - tt * dy) - g.r;
          } else {  // square ends: a box along the segment
            const double u = px * ux + py * uy - L / 2, v = -px * uy + py * ux;
            const double qx = std::fabs(u) - L / 2, qy = std::fabs(v) - g.r;
            d = std::hypot(std::max(qx, 0.0), std::max(qy, 0.0)) + std::min(std::max(qx, qy), 0.0);
          }
          float& o = D[size_t(y - ay0) * aw + (x - ax0)];
          if (d < o) o = float(d);
        }
    }
    std::vector<float> fill(D.size()), shape(D.size());
    for (size_t i = 0; i < D.size(); ++i) {
      fill[i] = std::clamp(0.5f - D[i], 0.f, 1.f);
      shape[i] = std::clamp(0.5f - (D[i] - float(ol)), 0.f, 1.f);  // bars + outline
    }
    auto blurred = [&](const std::vector<float>& src, double radius) {
      std::vector<float> a = src, b(src.size());
      const int r = std::max(1, int(radius + 0.5));
      for (int pass = 0; pass < 3; ++pass) {
        ParRows(ah, [&](int y0, int y1) {
          for (int y = y0; y < y1; ++y) {
            const float* in = &a[size_t(y) * aw];
            float* out = &b[size_t(y) * aw];
            double acc = 0;
            for (int x = -r; x <= r; ++x) acc += (x >= 0 && x < aw) ? in[x] : 0;
            for (int x = 0; x < aw; ++x) {
              out[x] = float(acc / (2 * r + 1));
              acc += (x + r + 1 < aw ? in[x + r + 1] : 0) - (x - r >= 0 ? in[x - r] : 0);
            }
          }
        });
        ParRows(aw, [&](int x0, int x1) {
          for (int x = x0; x < x1; ++x) {
            double acc = 0;
            for (int y = -r; y <= r; ++y) acc += (y >= 0 && y < ah) ? b[size_t(y) * aw + x] : 0;
            for (int y = 0; y < ah; ++y) {
              a[size_t(y) * aw + x] = float(acc / (2 * r + 1));
              acc += (y + r + 1 < ah ? b[size_t(y + r + 1) * aw + x] : 0) - (y - r >= 0 ? b[size_t(y - r) * aw + x] : 0);
            }
          }
        });
      }
      return a;
    };
    const size_t stride = size_t(ow) * 4;
    auto paint = [&](const std::vector<float>& m, uint32_t rgb, double alpha, int ox, int oy) {
      const float cr = float((rgb >> 16) & 255), cg = float((rgb >> 8) & 255), cb = float(rgb & 255);
      ParRows(ah, [&](int y0, int y1) {
        for (int yy = y0; yy < y1; ++yy) {
          const int y = ay0 + yy + oy;
          if (y < 0 || y >= oh) continue;
          uint8_t* row = bits + y * stride;
          for (int xx = 0; xx < aw; ++xx) {
            const int x = ax0 + xx + ox;
            if (x < 0 || x >= ow) continue;
            const float a = float(m[size_t(yy) * aw + xx] * alpha);
            if (a <= 0.002f) continue;
            uint8_t* p = row + x * 4;
            p[0] = uint8_t(p[0] + (cb - p[0]) * a);
            p[1] = uint8_t(p[1] + (cg - p[1]) * a);
            p[2] = uint8_t(p[2] + (cr - p[2]) * a);
          }
        }
      });
    };
    GdiFlush();
    if (z.shadowOpacity > 0)
      paint(z.shadowBlur > 0 ? blurred(shape, sb) : shape, z.shadowColor, z.shadowOpacity * z.opacity, int(z.shadowX * S), int(z.shadowY * S));
    if (z.glow > 0) {
      auto g = blurred(shape, gl);
      for (auto& v : g) v = std::min(1.f, v * 1.6f);  // a glow should read as light, not a faint haze
      paint(g, z.glowColor, z.opacity, 0, 0);
    }
    if (ol > 0) paint(shape, z.outlineColor, z.opacity, 0, 0);
    paint(fill, z.color, z.opacity, 0, 0);
  }

  void DrawTitle(const Title& t, double tNow, int kf) {
    const double lt = tNow - t.start, d = t.end - t.start;
    auto ease3 = [](double p) { return 1 - std::pow(1 - std::clamp(p, 0.0, 1.0), 3); };
    double a = 1, sc = 1, dx = 0, dy = 0;
    size_t nChars = t.text.size();
    const double ein = std::clamp(lt / 0.35, 0.0, 1.0);
    if (t.animIn == "fade") a = ein;
    else if (t.animIn == "pop") {
      const double p = ein, c1 = 1.70158, c3 = c1 + 1;
      sc = 0.4 + 0.6 * (1 + c3 * std::pow(p - 1, 3) + c1 * std::pow(p - 1, 2));
      a = std::min(1.0, ein * 2.5);
    } else if (t.animIn == "slide_up") { dy = (1 - ease3(ein)) * 0.08 * oh; a = ein; }
    else if (t.animIn == "slide_left") { dx = (1 - ease3(ein)) * 0.25 * ow; a = ein; }
    else if (t.animIn == "bounce") {
      const double p = std::min(1.0, lt / 0.7);
      dy = -std::sin(p * 3.14159 * 3) * (1 - p) * 0.06 * oh;
      a = std::min(1.0, lt / 0.12);
    } else if (t.animIn == "typewriter")
      nChars = size_t(t.text.size() * std::clamp(lt / std::max(0.3, t.text.size() * 0.035), 0.0, 1.0));
    const double eo = std::clamp((d - lt) / 0.3, 0.0, 1.0);
    if (t.animOut == "fade") a *= eo;
    else if (t.animOut == "slide_down") { dy += (1 - eo) * 0.08 * oh; a *= eo; }
    else if (t.animOut == "pop") { sc *= 0.5 + 0.5 * eo; a *= eo; }
    if (a <= 0.004 || nChars == 0) return;
    // partly transparent: draw on a copy, then blend it back
    const bool blend = a < 0.996;
    if (blend) {
      GdiFlush();
      memcpy(surf[1].bits, surf[0].bits, size_t(ow) * oh * 4);
      Use(1);
    }
    const std::wstring text = t.text.substr(0, nChars);
    const bool kfStyle = t.style == "killfeed";
    const int px = std::max(8, int(oh * (kfStyle ? t.size * 0.55 : t.size) / 100 * sc));
    GdiFlush();
    HGDIOBJ old = SelectObject(dc, TitleFont(t, px));
    SetBkMode(dc, TRANSPARENT);
    RECT r{int(ow * 0.05), 0, int(ow * 0.95), oh};
    RECT m = r;
    const bool single = t.hlLen > 0;
    const UINT wrap = single ? DT_SINGLELINE : DT_WORDBREAK;
    DrawTextW(dc, t.text.c_str(), -1, &m, DT_CENTER | wrap | DT_CALCRECT | DT_NOPREFIX);  // full text: no jumping while typing
    const int th = m.bottom - m.top, tw = m.right - m.left;
    UINT align = DT_CENTER;
    if (kfStyle) {
      const int pad = px / 2, bh = th + pad, gap = px / 3;
      const int x1 = int(ow * 0.975), x0 = x1 - tw - pad * 2, y0 = int(oh * 0.05) + kf * (bh + gap);
      GdiFlush();
      DarkenRect(x0, y0, x1, y0 + bh, RGB(0, 0, 0), 0.55);
      HPEN pen = CreatePen(PS_SOLID, std::max(2, oh / 360), RGB(235, 50, 50));
      HGDIOBJ op = SelectObject(dc, pen), ob = SelectObject(dc, GetStockObject(NULL_BRUSH));
      Rectangle(dc, x0, y0, x1, y0 + bh);
      SelectObject(dc, op); SelectObject(dc, ob); DeleteObject(pen);
      r = {x0 + int(dx), y0 + pad / 2 + int(dy), x1 + int(dx), y0 + bh};
    } else {
      int cy;
      if (t.pos == "custom") cy = int(t.y * oh) - th / 2;
      else cy = t.pos == "top" ? int(oh * 0.07) : t.pos == "center" ? (oh - th) / 2 : oh - th - int(oh * 0.1);
      if (t.style == "card") { GdiFlush(); DarkenRect(0, 0, ow, oh, t.boxColor, t.boxAlpha); cy = (oh - th) / 2; }
      int cx = t.pos == "custom" && t.style != "card" ? int(t.x * ow) : ow / 2;
      const int half = std::max(tw / 2 + px, int(ow * 0.45));
      r = {cx - half + int(dx), cy + int(dy), cx + half + int(dx), cy + th + int(dy)};
      if (t.style == "box") {
        const int pad = px / 3;
        GdiFlush();
        DarkenRect(cx - tw / 2 - pad + int(dx), r.top - pad / 2, cx + tw / 2 + pad + int(dx), r.bottom + pad / 2, t.boxColor, t.boxAlpha);
      }
    }
    const UINT fl = align | wrap | DT_NOPREFIX;
    // outline / shadow, then the text itself
    auto paint = [&](const std::wstring& str, RECT rr, UINT f, COLORREF col, int pxNow) {
      if (t.style == "outline" || t.style == "card") {
        const int o = std::max(1, int(pxNow / 14 * t.outlineW));
        if (t.outlineW > 0) {
          SetTextColor(dc, t.outline);
          for (int ox = -o; ox <= o; ox += o)
            for (int oy = -o; oy <= o; oy += o) {
              if (!ox && !oy) continue;
              RECT q = rr;
              OffsetRect(&q, ox, oy);
              DrawTextW(dc, str.c_str(), -1, &q, f);
            }
        }
      } else if (t.style == "shadow") {
        const int o = std::max(2, pxNow / 12);
        RECT q = rr;
        OffsetRect(&q, o, o);
        SetTextColor(dc, RGB(0, 0, 0));
        DrawTextW(dc, str.c_str(), -1, &q, f);
      }
      SetTextColor(dc, col);
      DrawTextW(dc, str.c_str(), -1, &rr, f);
    };
    if (!(single && size_t(t.hlStart) < text.size())) paint(text, r, fl, t.color, px);
    else {  // karaoke: the line in three pieces, the spoken word coloured / boxed / popped
      const size_t ws = size_t(t.hlStart), wl = std::min(size_t(t.hlLen), text.size() - ws);
      const std::wstring pre = text.substr(0, ws), word = text.substr(ws, wl), post = text.substr(ws + wl);
      SIZE full{}, pw{}, ww{};
      GetTextExtentPoint32W(dc, text.c_str(), int(text.size()), &full);
      GetTextExtentPoint32W(dc, pre.c_str(), int(pre.size()), &pw);
      GetTextExtentPoint32W(dc, word.c_str(), int(word.size()), &ww);
      const int x0 = (r.left + r.right) / 2 - full.cx / 2, wide = ow * 2;
      const UINT lf = DT_LEFT | DT_SINGLELINE | DT_NOPREFIX;
      double ps = 1;
      if (t.hlPop > 0) {  // quick grow with a little overshoot, then stays slightly bigger
        const double p = std::clamp((tNow - t.start) / 0.16, 0.0, 1.0);
        ps = 1 + t.hlPop * (0.6 * (1 - std::pow(1 - p, 3)) + 0.5 * std::sin(p * 3.14159));
      }
      const int px2 = std::max(8, int(px * ps));
      HGDIOBJ f1 = px2 != px ? SelectObject(dc, TitleFont(t, px2)) : nullptr;
      SIZE w2{};
      GetTextExtentPoint32W(dc, word.c_str(), int(word.size()), &w2);
      if (f1) SelectObject(dc, f1);
      const int extra = std::max(0, int(w2.cx - ww.cx) / 2);  // a popped word pushes its neighbours aside
      if (!pre.empty()) paint(pre, RECT{x0 - extra, r.top, x0 - extra + wide, r.bottom}, lf, t.color, px);
      if (!post.empty()) paint(post, RECT{x0 + pw.cx + ww.cx + extra, r.top, x0 + pw.cx + ww.cx + extra + wide, r.bottom}, lf, t.color, px);
      if (f1) SelectObject(dc, TitleFont(t, px2));
      const int wc = x0 + pw.cx + ww.cx / 2, rc = (r.top + r.bottom) / 2;
      RECT wr{wc - w2.cx / 2, rc - w2.cy / 2, wc - w2.cx / 2 + w2.cx + px2, rc - w2.cy / 2 + w2.cy};
      if (t.hlBox) {
        const int padX = std::max(2, px2 / 5), padY = std::max(1, px2 / 12);
        GdiFlush();
        DarkenRect(wr.left - padX, wr.top + padY, wr.left + w2.cx + padX, wr.bottom - padY / 2, t.hlBoxColor, 1.0);
        SetTextColor(dc, t.hlColor);
        DrawTextW(dc, word.c_str(), -1, &wr, lf);  // on the box: no outline
      } else paint(word, wr, lf, t.hlColor, px2);
      if (f1) SelectObject(dc, f1);  // back to the line's font (selected before the karaoke block)
    }
    SelectObject(dc, old);
    GdiFlush();
    if (blend) {
      Use(0);
      const int a256 = int(a * 256);
      const uint8_t* src = surf[1].bits;
      for (size_t i = 0, n = size_t(ow) * oh * 4; i < n; ++i) bits[i] = uint8_t(bits[i] + (((int(src[i]) - bits[i]) * a256) >> 8));
    }
  }

  // input overlay: same layout as the app (overlay.js). t = seconds in the clip.
  void Inputs(const InputData& d, double t, double px = 0.015, double py = 0.027, double scale = 1) {
    if (d.Empty()) return;
    GdiFlush();
    const double em = std::max(3.0, ow / 80.0 * scale), unit = 2.2 * em;  // same proportion as the app's preview
    const int x0 = int(px * ow), bottom = oh - int(py * oh);  // placed where you dragged it in the app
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
  g_gpuDecode = s.render != "cpu";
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
  if (s.maxFps > 0) fps = std::min(fps, double(s.maxFps));
  const UINT32 ofps = UINT32(std::lround(fps));

  // ---- canvas aspect: exact Studio canvas, or the simple editor's aspect choice ----
  const double targetAr = s.width ? double(s.width) / s.height
                          : s.aspect == "16:9" ? 16.0 / 9
                          : s.aspect == "9:16" ? 9.0 / 16
                          : s.aspect == "1:1"  ? 1.0
                                               : double(W) / H;
  // ---- crop rect per segment (zoom / pan); montage clips are scaled to the canvas ----
  const bool camTop = s.fill == "camtop";  // Shorts layout: face cam (an overlay) on top, game cropped below
  const bool cropFill = s.fill == "crop" || camTop;  // split / fit / blur start from the whole picture
  const double fillAr = camTop ? targetAr / (1 - s.camBand) : targetAr;
  auto cropFor = [&](UINT32 w, UINT32 h, const Segment* g = nullptr) {
    int cw = int(w), ch = int(h);
    if (cropFill) {
      if (double(w) / h > fillAr) cw = int(std::lround(h * fillAr)) & ~1;
      else ch = int(std::lround(w / fillAr)) & ~1;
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
    if (camTop) return {0, LONG(std::lround(oh * s.camBand)) & ~1, ow, oh};
    if (cropFill) return {0, 0, ow, oh};
    const double sa = double(c.right - c.left) / (c.bottom - c.top);
    int dw = ow, dh = oh;
    if (sa > double(ow) / oh) dh = int(ow / sa) & ~1; else dw = int(oh * sa) & ~1;
    const int dx = (ow - dw) / 2, dy = (oh - dh) / 2;
    return {dx, dy, dx + dw, dy + dh};
  };

  // ---- lay the segments out on the output timeline (transitions overlap neighbours) ----
  struct Track {
    const Segment* g = nullptr;
    TimeMap map;
    double at = 0, dur = 0, trDur = 0;  // trDur: overlap with the next track
    std::unique_ptr<VSource> v;
    std::vector<std::unique_ptr<AudioIn>> a;
    bool opened = false, closed = false;
    InputData inputs;
    RECT crop{}, dst{};
    Painter::GradeLut lut;
    std::vector<uint8_t> mbPrev;                // motion blur trail
    motion::Flow flow;                          // movement between the two decoded frames around now
    LONGLONG flowTs = -1;
    std::vector<uint8_t> moA, moB;              // smooth slow-mo / real motion blur output
    std::vector<std::vector<float>> revPcm;     // reversed clips: their audio (48 kHz stereo), read backwards
  };
  std::vector<Track> tr(s.segs.size());
  for (size_t i = 0; i < tr.size(); ++i) {
    auto& t = tr[i];
    t.g = &s.segs[i];
    t.map.start = t.g->start;
    t.map.end = t.g->end;
    t.map.speed = t.g->speed;
    t.map.keys = t.g->ramp;
    t.map.freeze = t.g->freeze;
    t.map.Build();
    t.dur = t.map.dur;
  }
  int nTrans = 0;
  double outDur = 0;
  for (size_t i = 0; i < tr.size(); ++i) {
    if (i + 1 < tr.size() && !tr[i].g->trType.empty())
      tr[i].trDur = std::min(tr[i].g->trDur, 0.45 * std::min(tr[i].dur, tr[i + 1].dur));
    if (tr[i].trDur > 0.02) ++nTrans; else tr[i].trDur = 0;
    tr[i].at = outDur;
    outDur += tr[i].dur - tr[i].trDur;
  }
  const auto renderRange = studio::ResolveExportWindow(outDur, s.selectedRange, s.rangeStart, s.rangeEnd);
  const double renderDur = renderRange.Duration();
  if (s.selectedRange && renderDur < 1.0 / ofps) {
    err = "The selected export range is shorter than one output frame";
    return false;
  }
  uint32_t kbps = s.bitrateKbps;
  if (s.targetMB > 0) {
    // leave ~7% for container + audio
    kbps = uint32_t(s.targetMB * 8.0 * 1048.576 * 0.93 / std::max(1.0, renderDur)) - 128;
    kbps = std::max<uint32_t>(kbps, 400);
  }
  if (!kbps) kbps = std::clamp<uint32_t>(uint32_t(double(ow) * oh * fps * 0.11 / 1000), 4000, 80000);
  Log("Export: %dx%d @ %u fps, %u kbps, %.1fs, %zu segment(s), %d transition(s)", ow, oh, ofps, kbps, renderDur, s.segs.size(), nTrans);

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
  vo->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
  vo->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709);
  vo->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709);
  vo->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
  DWORD vIdx = 0, aIdx = 0;
  if (FAILED(w->AddStream(vo.get(), &vIdx))) { err = "H.264 encoder unavailable"; w = nullptr; DeleteFileW(s.out.c_str()); return false; }
  MFCreateMediaType(vi.put());
  vi->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
  vi->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_RGB32);
  vi->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
  vi->SetUINT32(MF_MT_DEFAULT_STRIDE, UINT32(ow * 4));  // top-down
  MFSetAttributeSize(vi.get(), MF_MT_FRAME_SIZE, ow, oh);
  MFSetAttributeRatio(vi.get(), MF_MT_FRAME_RATE, ofps, 1);
  MFSetAttributeRatio(vi.get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
  // hand the encoder NV12 (its native format) that we convert ourselves on all cores, instead of RGB that
  // Windows would convert on one core in between. RGB32 if the encoder won't take NV12.
  bool nv12 = false;
  if (ow % 2 == 0 && oh % 2 == 0) {
    com_ptr<IMFMediaType> vn;
    MFCreateMediaType(vn.put());
    vi->CopyAllItems(vn.get());
    vn->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
    vn->SetUINT32(MF_MT_DEFAULT_STRIDE, UINT32(ow));
    vn->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
    vn->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
    nv12 = SUCCEEDED(w->SetInputMediaType(vIdx, vn.get(), nullptr));
  }
  if (!nv12 && FAILED(w->SetInputMediaType(vIdx, vi.get(), nullptr))) { err = "encoder rejected the frame format"; w = nullptr; DeleteFileW(s.out.c_str()); return false; }
  Log("Export: frames go to the encoder as %s", nv12 ? "NV12 (converted on all cores)" : "RGB32");
  MFCreateMediaType(ao.put());
  ao->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
  ao->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_AAC);
  ao->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
  ao->SetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, kRate);
  ao->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS, 2);
  ao->SetUINT32(MF_MT_AUDIO_AVG_BYTES_PER_SECOND, 16000);
  bool haveAudio = SUCCEEDED(w->AddStream(ao.get(), &aIdx));
  if (haveAudio) haveAudio = SUCCEEDED(w->SetInputMediaType(aIdx, PcmType().get(), nullptr));
  if (FAILED(w->BeginWriting())) { err = "BeginWriting failed"; w = nullptr; DeleteFileW(s.out.c_str()); return false; }

  Painter painter;
  if (!painter.Init(ow, oh, s.text, s.textSize)) { err = "out of memory"; w = nullptr; DeleteFileW(s.out.c_str()); return false; }
  // heavy effects: on the graphics card unless the user picked CPU (or the GPU can't); everything else on all CPU cores
  g_multicore = true;
  g_gpuDecode = s.render != "cpu";
  g_decodedOnGpu = 0; g_decodedOnCpu = 0;
  { std::lock_guard lk(g_rendM); g_stats = "{}"; }
  GpuFx gpu;
  bool useGpu = s.render != "cpu" && gpu.Init(ow, oh);
  {
    const unsigned cores = std::max(1u, std::thread::hardware_concurrency());
    std::lock_guard lk(g_rendM);
    g_renderer = useGpu ? "GPU · " + gpu.adapter : "CPU · " + std::to_string(cores) + " threads";
    if (s.render != "cpu" && !useGpu) g_renderer += " (GPU unavailable: " + gpu.error() + ")";
  }
  Log("export renderer: %s", g_renderer.c_str());

  std::mutex writeM;  // the sink writer is used by this thread (audio) and the encode thread (video)
  // first failed write (driver reset, disk full, out of memory): the export stops and reports it
  // instead of finishing with frozen video or missing sound
  std::atomic<long> writeFail{S_OK};
  auto noteFail = [&](HRESULT hr) {
    long ok = S_OK;
    if (writeFail.compare_exchange_strong(ok, (long)hr)) Log("Export: writing the video failed: 0x%08X", (unsigned)hr);
  };
  auto writeAudio = [&](const std::vector<int16_t>& pcm, int64_t t0) {
    const size_t frames = pcm.size() / 2;
    for (size_t off = 0; off < frames && writeFail == S_OK; off += 4800) {
      const size_t n = std::min<size_t>(4800, frames - off);
      com_ptr<IMFMediaBuffer> b;
      com_ptr<IMFSample> smp;
      BYTE* d = nullptr;
      if (FAILED(MFCreateMemoryBuffer(DWORD(n * 4), b.put())) || FAILED(b->Lock(&d, nullptr, nullptr)) ||
          FAILED(MFCreateSample(smp.put()))) {
        noteFail(E_OUTOFMEMORY);
        return;
      }
      memcpy(d, pcm.data() + off * 2, n * 4);
      b->Unlock();
      b->SetCurrentLength(DWORD(n * 4));
      smp->AddBuffer(b.get());
      smp->SetSampleTime(t0 + int64_t(off) * 10'000'000 / kRate);
      smp->SetSampleDuration(int64_t(n) * 10'000'000 / kRate);
      std::lock_guard wl(writeM);
      if (HRESULT hr = w->WriteSample(aIdx, smp.get()); FAILED(hr)) noteFail(hr);
    }
  };

  std::vector<std::unique_ptr<AudioIn>> audioIn;
  for (auto& a : s.audio) {
    auto in = std::make_unique<AudioIn>();
    if (a.at >= renderRange.end || a.at + a.dur <= renderRange.start) { audioIn.push_back(nullptr); continue; }
    const double from = a.from + std::max(0.0, renderRange.start - a.at - 0.15);
    if (in->Open(a.src, from)) audioIn.push_back(std::move(in));
    else { Log("Export: can't read audio from %s", Utf8(a.src).c_str()); audioIn.push_back(nullptr); }
  }

  // ---- V2 / V3 overlays ----
  struct OvState {
    std::unique_ptr<Painter> fxPainter;
    std::vector<uint8_t> fxPrevious;
    std::vector<const Spec::Censor*> masks;
    std::unique_ptr<VSource> v;
    std::unique_ptr<AudioIn> a;
    std::vector<uint8_t> img;
    UINT iw = 0, ih = 0;
    bool opened = false, closed = false, ok = false;
  };
  std::vector<OvState> ovs(s.overlays.size());
  for (size_t k = 0; k < ovs.size(); ++k) {
    const auto& overlay = s.overlays[k];
    if (overlay.id.empty() || overlay.image) continue;
    for (const auto& mask : s.censors)
      if (mask.targetOverlay == overlay.id) ovs[k].masks.push_back(&mask);
  }
  const auto maskActive = [](const Spec::Censor& mask, double t) {
    return t >= mask.start && t < mask.end;
  };
  auto openOv = [&](size_t k) -> bool {
    auto& o = ovs[k];
    const auto& x = s.overlays[k];
    if (o.opened) return o.ok && !o.closed;
    o.opened = true;
    if (x.image) o.ok = LoadImageBGRA(x.src, o.iw, o.ih, o.img);
    else {
      o.v = std::make_unique<VSource>();
      const double from = x.from + std::max(0.0, renderRange.start - x.at);
      o.ok = o.v->Open(x.src, from);
      if (o.ok && !o.v->audio.empty() && !x.mute) {
        o.a = std::make_unique<AudioIn>();
        if (!o.a->Open(x.src, std::max(x.from, from - 0.15), o.v->audio[0])) o.a.reset();
      }
    }
    if (!o.ok) Log("Export: can't open overlay %s", Utf8(x.src).c_str());
    return o.ok;
  };
  auto applyRegions = [&](const std::wstring& target, double t, const Segment& base, Segment& Gm,
                          double& regionZoom, double& regionPanX, double& regionPanY, double& regionFlash) {
    bool regioned = false;
    for (const auto& r : s.fxRegions) {
      if (r.targetOverlay != target || t < r.start || t >= r.end) continue;
      const double lt = t - r.start;
      double k = 1;
      if (r.rampIn > 0) k = std::min(k, lt / r.rampIn);
      if (r.rampOut > 0) k = std::min(k, (r.duration - lt) / r.rampOut);
      k = std::clamp(k, 0.0, 1.0);
      k *= k * (3 - 2 * k) * std::clamp(r.kf.At("strength", lt, r.strength), 0.0, 1.0);
      if (k <= 0) continue;
      regionFlash = std::max(regionFlash, std::clamp(r.kf.At("lightFlash", lt, r.lightFlash), 0.0, 1.0) * k);
      if (!regioned) { Gm = base; regioned = true; }
      const auto blend = [&](double& base, const char* key, double fallback) {
        return studio::BlendRegionFilter(base, r.kf, key, lt, fallback, k, r.mix);
      };
      blend(Gm.blur, "blur", r.blur);
      blend(Gm.sharpen, "sharpen", r.sharpen);
      blend(Gm.glow, "glow", r.glow);
      blend(Gm.vignette, "vignette", r.vignette);
      blend(Gm.shake, "shake", r.shake);
      blend(Gm.chroma, "chroma", r.chroma);
      blend(Gm.grain, "grain", r.grain);
      blend(Gm.letterbox, "letterbox", r.letterbox);
      blend(Gm.pixelate, "pixelate", r.pixelate);
      blend(Gm.posterize, "posterize", r.posterize);
      blend(Gm.mblur, "motionBlur", r.mblur);
      blend(Gm.glitch, "glitch", r.glitch);
      blend(Gm.zblur, "zoomBlur", r.zblur);
      blend(Gm.vhs, "vhs", r.vhs);
      if (blend(Gm.pop, "colorPop", r.pop) > 0) Gm.popHue = r.popHue;
      Gm.exposure += r.exposure * k;
      Gm.temp = std::clamp(Gm.temp + r.temp * k, -1.0, 1.0);
      Gm.tint = std::clamp(Gm.tint + r.tint * k, -1.0, 1.0);
      Gm.hi = std::clamp(Gm.hi + r.hi * k, -1.0, 1.0);
      Gm.sh = std::clamp(Gm.sh + r.sh * k, -1.0, 1.0);
      Gm.vib = std::clamp(Gm.vib + r.vib * k, -1.0, 1.0);
      Gm.contrast *= 1 + (r.contrast - 1) * k;
      Gm.sat *= 1 + (r.sat - 1) * k;
      regionZoom *= 1 + (std::clamp(r.kf.At("zoom", lt, r.zoom), 1.0, 3.0) - 1) * k;
      regionPanX += std::clamp(r.kf.At("panX", lt, r.panX), -1.0, 1.0) * k;
      regionPanY += std::clamp(r.kf.At("panY", lt, r.panY), -1.0, 1.0) * k;
      if (r.splitAmt > 0) {
        for (int c = 0; c < 3; ++c) { Gm.splitSh[c] = r.splitSh[c]; Gm.splitHi[c] = r.splitHi[c]; }
        Gm.splitAmt = Gm.splitAmt * (1 - k) + r.splitAmt * k;
      }
    }
    regionPanX = std::clamp(regionPanX, -1.0, 1.0);
    regionPanY = std::clamp(regionPanY, -1.0, 1.0);
    return regioned;
  };
  const auto shakeOffsets = [](double strength, double t, double& zoom, double& x, double& y) {
    if (strength <= 0) return;
    const double a = strength * 0.025;
    x = a * (std::sin(t * 13.1) + 0.5 * std::sin(t * 29.7 + 1.3) + 0.25 * std::sin(t * 51.3 + 2.1)) / 1.75;
    y = a * (std::sin(t * 11.3 + 0.7) + 0.5 * std::sin(t * 23.9 + 2.4) + 0.25 * std::sin(t * 47.1)) / 1.75;
    zoom *= 1 + 2.2 * a;
  };
  const auto baseEffects = [](Painter& p, const Segment& g, std::vector<uint8_t>& previous, const Painter::GradeLut& lut) {
    p.FxMirror(g.mirror);
    p.FxMotionBlur(g.mblur, previous);
    p.ApplyLut(lut);
    p.FxBlur(g.blur);
    p.FxSharpen(g.sharpen);
    p.FxGlow(g.glow);
    p.FxChroma(g.chroma);
    p.FxPosterize(g.posterize);
    p.FxPixelate(g.pixelate);
  };
  const auto cpuLooks = [](Painter& p, const Segment& g, double t) {
    p.FxZoomBlur(g.zblur);
    p.FxColorPop(g.pop, g.popHue);
    p.FxGlitch(g.glitch, int64_t(t * 60));
    p.FxVhs(g.vhs, t);
  };
  const auto finishEffects = [](Painter& p, const Segment& g, double flash) {
    p.FxVignette(g.vignette);
    p.FxGrain(g.grain);
    p.FxLetterbox(g.letterbox);
    if (flash > 0) p.Grade(1, 1, 1, flash, RGB(255, 255, 255));
  };
  auto drawOverlays = [&](double t) {
    const int mode = studio::CameraModeAt(s.cameraCuts, t);
    std::size_t camera = s.overlays.size();
    if (mode == 2) {
      // Overlays are stably sorted by layer, so the topmost active webcam wins.
      for (std::size_t k = s.overlays.size(); k > 0; --k) {
        const auto& x = s.overlays[k - 1];
        if (x.webcam && t >= x.at && t < x.at + x.dur) { camera = k - 1; break; }
      }
    }
    bool facecamDrawn = false;
    for (size_t k = 0; k < s.overlays.size(); ++k) {
      const auto& x = s.overlays[k];
      auto& o = ovs[k];
      if (t < x.at || t >= x.at + x.dur) {
        if (o.opened && !o.closed && t >= x.at + x.dur) { o.v.reset(); o.a.reset(); o.img.clear(); o.fxPainter.reset(); o.fxPrevious.clear(); o.closed = true; }
        continue;
      }
      const bool full = mode == 2 && k == camera;
      if (x.webcam && (mode == 1 || (mode == 2 && !full))) continue;
      if (!openOv(k)) continue;
      const double lt = t - x.at;
      double op = x.OpacityAt(lt);
      double dw = x.kf.At("w", lt, x.w) * ow, cxp = x.kf.At("x", lt, x.x) * ow, cyp = x.kf.At("y", lt, x.y) * oh;
      const auto look = x.LookAt(lt);
      if (look.shake > 0) {
        const double travel = look.shake * dw * 0.035;
        cxp += travel * (std::sin(31 * lt) + 0.5 * std::sin(53 * lt));
        cyp += travel * (std::sin(27 * lt) + 0.5 * std::sin(47 * lt));
      }
      double rotNow = x.kf.At("rot", lt, x.rot) + x.spin * lt, scale = 1;
      // entrance animation (same curves as the Studio preview)
      if (x.anim != "none" && lt < x.animDur) {
        const double k = std::clamp(lt / x.animDur, 0.0, 1.0);
        if (x.anim == "pop") { const double c1 = 1.70158, c3 = c1 + 1, e = 1 + c3 * std::pow(k - 1, 3) + c1 * std::pow(k - 1, 2); scale = 0.5 + 0.5 * e; op *= k; }
        else if (x.anim == "slide") { const double e = 1 - std::pow(1 - k, 3); cyp += (1 - e) * 0.15 * oh; op *= k; }
        else { const double e = 1 - std::pow(1 - k, 3); rotNow -= (1 - e) * 180; scale = std::max(0.01, e); }
      }
      dw *= scale;
      if (x.image) {
        const double dh = dw * o.ih / o.iw, sh = std::min(dw, dh);
        if (x.Fancy(look) || rotNow != 0) painter.OverlayFx(o.img.data(), LONG(o.iw * 4), int(o.iw), int(o.ih), true, cxp, cyp, dw, dh, op, x.radius * sh, x.borderW * sh, x.border, x, look, rotNow);
        else painter.Overlay(o.img.data(), LONG(o.iw * 4), int(o.iw), int(o.ih), true, cxp, cyp, dw, dh, op, x.radius * sh, x.borderW * sh, x.border);
        continue;
      }
      IMFSample* smp = o.v->At(LONGLONG((x.from + lt) * 1e7));
      if (!smp) continue;
      com_ptr<IMFMediaBuffer> buf;
      if (FAILED(smp->ConvertToContiguousBuffer(buf.put()))) continue;
      BYTE* scan0 = nullptr;
      LONG pitch = 0;
      auto b2 = buf.try_as<IMF2DBuffer>();
      BYTE* raw = nullptr;
      bool l2 = false;
      if (b2 && SUCCEEDED(b2->Lock2D(&scan0, &pitch))) l2 = true;
      else if (SUCCEEDED(buf->Lock(&raw, nullptr, nullptr))) { scan0 = raw; pitch = LONG(o.v->w * 4); }
      else continue;
      if (pitch > 0) {
        int sw = int(o.v->w), shgt = int(o.v->h);
        const double dh = dw * shgt / sw, sh = std::min(dw, dh);
        double zoom = 1, panX = 0, panY = 0, flash = 0;
        Segment effects;
        const Segment neutral;
        const bool hasEffects = !x.id.empty() && applyRegions(x.id, t, neutral, effects, zoom, panX, panY, flash);
        const bool hasMasks = std::any_of(o.masks.begin(), o.masks.end(), [&](const auto* mask) { return maskActive(*mask, t); });
        if (hasEffects || hasMasks) {
          // Keep one reusable surface at source aspect, bounded by the export size.
          if (!o.fxPainter) {
            const double ratio = std::min({1.0, double(ow) / sw, double(oh) / shgt});
            auto surface = std::make_unique<Painter>();
            if (!surface->Init(std::max(2, int(sw * ratio)), std::max(2, int(shgt * ratio)), L"", 0)) {
              if (l2) b2->Unlock2D(); else buf->Unlock();
              throw std::runtime_error("Could not allocate a webcam effect surface");
            }
            o.fxPainter = std::move(surface);
          }
          auto& surface = *o.fxPainter;
          double sx = 0, sy = 0;
          shakeOffsets(effects.shake, t, zoom, sx, sy);
          const LONG nw = std::clamp<LONG>(LONG(sw / zoom), 1, sw);
          const LONG nh = std::clamp<LONG>(LONG(shgt / zoom), 1, shgt);
          const LONG left = std::clamp<LONG>(LONG((sw - nw) * (1 + panX) / 2 + sx * sw), 0, sw - nw);
          const LONG top = std::clamp<LONG>(LONG((shgt - nh) * (1 + panY) / 2 + sy * shgt), 0, shgt - nh);
          surface.Draw(scan0, pitch, {left, top, left + nw, top + nh});
          if (effects.mblur <= 0) o.fxPrevious.clear();
          if (hasEffects) {
            baseEffects(surface, effects, o.fxPrevious, Painter::MakeLut(effects));
            cpuLooks(surface, effects, t);
            finishEffects(surface, effects, flash);
          }
          if (hasMasks) {
            for (const auto* mask : o.masks)
              if (maskActive(*mask, t)) surface.Censor(*mask, t);
          }
          GdiFlush();
          scan0 = surface.bits;
          sw = surface.ow;
          shgt = surface.oh;
          pitch = LONG(sw * 4);
        } else {
          o.fxPrevious.clear();
        }
        if (full) {
          const double width = std::max(double(ow), double(oh) * o.v->w / o.v->h);
          const double height = width * o.v->h / o.v->w;
          if (x.Fancy(look)) painter.OverlayFx(scan0, pitch, sw, shgt, false, ow / 2.0, oh / 2.0, width, height, 1, 0, 0, x.border, x, look, 0);
          else painter.Overlay(scan0, pitch, sw, shgt, false, ow / 2.0, oh / 2.0, width, height, 1, 0, 0, x.border);
          facecamDrawn = true;
        } else if (x.Fancy(look) || rotNow != 0) painter.OverlayFx(scan0, pitch, sw, shgt, false, cxp, cyp, dw, dh, op, x.radius * sh, x.borderW * sh, x.border, x, look, rotNow);
        else painter.Overlay(scan0, pitch, sw, shgt, false, cxp, cyp, dw, dh, op, x.radius * sh, x.borderW * sh, x.border);
      }
      if (l2) b2->Unlock2D(); else buf->Unlock();
    }
    return facecamDrawn;
  };
  // ducking state (follows the game + voice bus, pulls the music bus down)
  float duckEnv = 0, duckGain = 1;
  const float duckAtk = 1 - std::exp(-1.f / (0.005f * kRate)), duckRel = std::exp(-1.f / (0.35f * kRate));
  const float duckDown = 1 - std::exp(-1.f / (0.08f * kRate)), duckUp = 1 - std::exp(-1.f / (0.45f * kRate));

  auto openTrack = [&](Track& t) -> bool {
    if (t.opened) return !t.closed && t.v;
    t.opened = true;
    t.v = std::make_unique<VSource>();
    const double srcStart = t.g->reverse ? t.g->start : t.map.Src(std::max(0.0, renderRange.start - t.at));
    if (!t.v->Open(t.g->src, srcStart)) { t.v.reset(); return false; }
    t.crop = cropFor(t.v->w, t.v->h, t.g);
    t.dst = dstFor(t.crop);
    for (size_t ai = 0; ai < t.v->audio.size(); ++ai) {
      const DWORD si = t.v->audio[ai];
      auto in = std::make_unique<AudioIn>();
      // the mic (2nd sound track) can be cleaned; it starts reading 1 s early so the noise is learned by the cut
      const bool clean = ai == 1 && s.micClean > 0 && !t.g->reverse;
      const double audioStart = srcStart > t.g->start ? std::max(t.g->start, srcStart - 0.35) : t.g->start;
      if (in->Open(t.g->src, clean ? std::max(0.0, audioStart - 1.0) : audioStart, si)) {
        if (clean) in->dn = std::make_unique<Denoise>(int(in->rate), s.micClean);
        t.a.push_back(std::move(in));
      } else t.a.push_back(nullptr);
    }
    if (s.inputs) t.inputs = LoadInputs(t.g->src);
    t.lut = Painter::MakeLut(*t.g);
    if (t.g->reverse) {  // reversed: load the clip's sound once so it can be read backwards
      const double len = t.g->end - t.g->start;
      if (len < 600)
        for (auto& in : t.a) {
          std::vector<float> pcm;
          if (in) {
            pcm.resize(size_t(len * kRate) * 2);
            for (size_t i = 0; i < pcm.size() / 2; ++i) {
              float l, r2;
              in->At(t.g->start + double(i) / kRate, l, r2);
              pcm[i * 2] = l; pcm[i * 2 + 1] = r2;
              if ((i & 0xFFFF) == 0) in->Drop(int64_t((t.g->start + double(i) / kRate) * in->rate) - 256);
            }
          }
          t.revPcm.push_back(std::move(pcm));
        }
    }
    return true;
  };
  auto closeTrack = [&](Track& t) { t.v.reset(); t.a.clear(); t.closed = true; };
  // whole-video fade from / to black
  auto globalFade = [&](double t) {
    double fa = 0;
    if (s.fadeStart > 0 && t < s.fadeStart) fa = std::max(fa, 1 - t / s.fadeStart);
    if (s.fadeEnd > 0 && t > outDur - s.fadeEnd) fa = std::max(fa, (t - (outDur - s.fadeEnd)) / s.fadeEnd);
    return std::clamp(fa, 0.0, 1.0);
  };
  // audio gain of a track at local time lt (fades + transition in/out)
  auto trackGain = [&](size_t i, double lt) {
    const Track& t = tr[i];
    double g = t.g->mute ? 0 : t.g->vol;
    if (t.g->fadeIn > 0 && lt < t.g->fadeIn) g *= lt / t.g->fadeIn;
    if (t.g->fadeOut > 0 && t.dur - lt < t.g->fadeOut) g *= std::max(0.0, (t.dur - lt) / t.g->fadeOut);
    auto curve = [](const Segment& sg, double p, bool incoming) {
      const std::string m = !sg.trAudio.empty() ? sg.trAudio : sg.trType.rfind("dip", 0) == 0 ? "dip" : "cross";
      if (m == "cut") return incoming ? (p >= 0.5 ? 1.0 : 0.0) : (p < 0.5 ? 1.0 : 0.0);  // switches halfway
      if (m == "dip") return incoming ? std::max(0.0, 2 * p - 1) : std::max(0.0, 1 - 2 * p);
      return incoming ? std::sin(p * 1.5707963) : std::cos(p * 1.5707963);  // equal-power crossfade
    };
    if (s.cutFade > 0) {  // soften plain cuts so they don't pop
      if (i > 0 && tr[i - 1].trDur <= 0 && lt < s.cutFade) g *= lt / s.cutFade;
      if (i + 1 < tr.size() && t.trDur <= 0 && t.dur - lt < s.cutFade) g *= std::max(0.0, (t.dur - lt) / s.cutFade);
    }
    if (i > 0 && tr[i - 1].trDur > 0 && lt < tr[i - 1].trDur) g *= curve(*tr[i - 1].g, lt / tr[i - 1].trDur, true);
    if (t.trDur > 0 && lt > t.dur - t.trDur) g *= curve(*t.g, (lt - (t.dur - t.trDur)) / t.trDur, false);
    return g;
  };

  // ---- audio: rendered in 0.1 s chunks just ahead of the video ----
  const int64_t totalSamples = int64_t(renderDur * kRate);
  int64_t audioDone = 0;
  studio::Limiter limiter(s.limiterCeiling * 32768.0, kRate);
  auto renderAudio = [&](int64_t upTo) {
    if (!haveAudio) return;
    upTo = std::min(upTo, totalSamples);
    while (audioDone < upTo && !cancel) {
      const size_t n = size_t(std::min<int64_t>(4800, totalSamples - audioDone));
      std::vector<float> out(n * 2, 0.f);
      const double audioTime = double(audioDone) / kRate;
      const double w0 = renderRange.TimelineAt(audioTime);
      const double w1 = renderRange.TimelineAt(double(audioDone + int64_t(n)) / kRate);
      const unsigned audible = (s.gameVol > 0 ? 1u : 0u) | (s.micVol > 0 ? 2u : 0u) |
        (s.musicVol > 0 ? 4u : 0u) | (s.sfxVol > 0 ? 8u : 0u);
      const auto censor = studio::AudioCensorFrames(s.audioCensors, w0, kRate, n, audible);
      for (size_t k = 0; k < tr.size(); ++k) {
        Track& t = tr[k];
        if (t.at >= w1 || t.at + t.dur <= w0 || t.closed) continue;
        if (!openTrack(t)) continue;
        for (size_t i = 0; i < n; ++i) {
          const double lt = (w0 + double(i) / kRate) - t.at;
          if (lt < 0 || lt >= t.dur) continue;
          if (t.g->freeze > 0) continue;  // freeze frames are silent
          const double src = t.map.Src(lt);
          const bool changed = std::fabs(t.map.V(src) - 1) > 0.02;  // slow-mo / sped-up moment
          if (changed && t.g->slowAudio == "mute") continue;
          const double g = trackGain(k, lt);
          if (g <= 0) continue;
          // where to read the source: "tape" just follows the speed (slower = deeper, like a slowed record);
          // "stretch" plays overlapping 60 ms grains at normal speed so voices keep their pitch
          constexpr double hop = 0.03;
          struct Tap { double pos, w; } taps[2] = {{src, 1}, {0, 0}};
          int nt = 1;
          if (changed && t.g->slowAudio == "stretch") {
            const int gi = int(std::floor(lt / hop));
            nt = 0;
            for (int j = gi; j >= gi - 1 && j >= 0; --j) {
              const double d = lt - j * hop;
              const double w = std::sin(3.14159265358979 * d / (2 * hop));
              taps[nt++] = {std::min(t.g->end, t.map.Src(j * hop) + d), w * w};
            }
          }
          for (size_t si = 0; si < t.a.size(); ++si) {
            if (!t.a[si]) continue;
            const bool muted = !censor.empty() && (censor[i].mask & (si == 0 ? 1u : 2u));
            const double v = muted ? 0 : g * (si == 0 ? s.gameVol : s.micVol) *
              studio::VolumeAt(s.audioAutomation[si == 0 ? 0 : 1], w0 + double(i) / kRate);
            for (int q = 0; q < nt; ++q) {
              float l = 0, r2 = 0;
              if (t.g->reverse) {
                if (si < t.revPcm.size() && !t.revPcm[si].empty()) {
                  const auto& pcm = t.revPcm[si];
                  const double pos = (t.g->end - taps[q].pos) * kRate;  // backwards
                  const size_t j = size_t(std::clamp(pos, 0.0, double(pcm.size() / 2 - 1)));
                  l = pcm[j * 2]; r2 = pcm[j * 2 + 1];
                }
              } else t.a[si]->At(taps[q].pos, l, r2);
              out[i * 2] += float(l * v * taps[q].w);
              out[i * 2 + 1] += float(r2 * v * taps[q].w);
            }
          }
        }
        for (auto& in : t.a)
          if (in) in->Drop(int64_t(t.map.Src(std::max(0.0, w1 - t.at - 0.15)) * in->rate) - 64);  // grains look back a little
      }
      // overlay video sound joins the game bus
      for (size_t k = 0; k < s.overlays.size(); ++k) {
        const auto& x = s.overlays[k];
        if (x.image || x.mute || x.at >= w1 || x.at + x.dur <= w0) continue;
        if (!openOv(k) || !ovs[k].a) continue;
        auto& in = ovs[k].a;
        for (size_t i = 0; i < n; ++i) {
          const double lt = w0 + double(i) / kRate - x.at;
          if (lt < 0 || lt >= x.dur) continue;
          float l, r2;
          in->At(x.from + lt, l, r2);
          const double g = !censor.empty() && (censor[i].mask & 1u) ? 0 : x.vol * x.FadeAt(lt) * s.gameVol *
            studio::VolumeAt(s.audioAutomation[0], w0 + double(i) / kRate);
          out[i * 2] += float(l * g);
          out[i * 2 + 1] += float(r2 * g);
        }
        in->Drop(int64_t((x.from + std::max(0.0, w1 - x.at)) * in->rate) - 64);
      }
      // music and sound effects (kept apart so they can skip the whole-video fade / ducking)
      std::vector<float> mus(n * 2, 0.f), sfx(n * 2, 0.f), vox(n * 2, 0.f);
      for (size_t k = 0; k < s.audio.size(); ++k) {
        auto& a = s.audio[k];
        auto& in = audioIn[k];
        if (!in) continue;
        const double ov0 = std::max(w0, a.at), ov1 = std::min(w1, a.at + a.dur);
        if (ov1 <= ov0) continue;
        const size_t i0 = size_t((ov0 - w0) * kRate), i1 = std::min(n, size_t((ov1 - w0) * kRate));
        for (size_t i = i0; i < i1; ++i) {
          const double tl = w0 + double(i) / kRate - a.at;
          double gain = a.vol;
          if (a.fadeIn > 0 && tl < a.fadeIn) gain *= tl / a.fadeIn;
          if (a.fadeOut > 0 && a.dur - tl < a.fadeOut) gain *= std::max(0.0, (a.dur - tl) / a.fadeOut);
          float l, r2;
          in->At(a.from + tl, l, r2);
          auto& bus = a.voice ? vox : a.sfx ? sfx : mus;
          // a voiceover is your mic: it follows the Mic bus (level, automation, mic censoring)
          const unsigned censorBit = a.voice ? 2u : a.sfx ? 8u : 4u;
          const bool muted = !censor.empty() && (censor[i].mask & censorBit);
          gain *= muted ? 0 : (a.voice ? s.micVol : a.sfx ? s.sfxVol : s.musicVol) *
            studio::VolumeAt(s.audioAutomation[a.voice ? 1 : a.sfx ? 3 : 2], w0 + double(i) / kRate);
          bus[i * 2] += float(l * gain);
          bus[i * 2 + 1] += float(r2 * gain);
        }
        in->Drop(int64_t((a.from + (ov1 - a.at)) * in->rate) - 64);
      }
      for (size_t i = 0; i < n; ++i) {
        const float gf = float(1 - globalFade(w0 + double(i) / kRate)), gm = s.fadeMusic ? gf : 1.f;
        if (!s.micDuckGains.empty()) {
          const size_t last = s.micDuckGains.size() - 1;
          const double f = std::clamp((w0 + double(i) / kRate) / s.micDuckStep, 0.0, double(last));
          const size_t j = size_t(f);
          const double a = s.micDuckGains[j], b = s.micDuckGains[std::min(j + 1, last)];
          duckGain = float((a + (b - a) * (f - j)) / 255);
        } else if (s.duck) {
          const float lvl = std::max(std::fabs(out[i * 2]), std::fabs(out[i * 2 + 1])) / 32768.f;
          duckEnv = lvl > duckEnv ? duckEnv + (lvl - duckEnv) * duckAtk : duckEnv * duckRel;
          const float target = duckEnv > 0.02f ? float(s.duckLevel) : 1.f;
          duckGain += (target - duckGain) * (target < duckGain ? duckDown : duckUp);
        }
        float voiceGain = 1.f;
        if (!s.voiceDuckGains.empty()) {
          const size_t last = s.voiceDuckGains.size() - 1;
          const double f = std::clamp((w0 + double(i) / kRate) / s.voiceDuckStep, 0.0, double(last));
          const size_t j = size_t(f);
          const double a = s.voiceDuckGains[j], b = s.voiceDuckGains[std::min(j + 1, last)];
          voiceGain = float((a + (b - a) * (f - j)) / 255);
        }
        const float bleep = censor.empty() || censor[i].tone == 0 ? 0.f :
          float(32768 * censor[i].tone * gf * std::sin(6.283185307179586 * 1000 * (w0 + double(i) / kRate)));
        out[i * 2] = out[i * 2] * gf * voiceGain + mus[i * 2] * gm * duckGain * voiceGain + sfx[i * 2] * gf + vox[i * 2] * gf + bleep;
        out[i * 2 + 1] = out[i * 2 + 1] * gf * voiceGain + mus[i * 2 + 1] * gm * duckGain * voiceGain + sfx[i * 2 + 1] * gf +
                         vox[i * 2 + 1] * gf + bleep;
      }
      std::vector<int16_t> pcm(out.size());
      for (size_t i = 0; i < out.size(); i += 2) {
        const double left = out[i] * s.masterVol, right = out[i + 1] * s.masterVol;
        const double gain = limiter.Gain(std::max(std::fabs(left), std::fabs(right)));
        pcm[i] = int16_t(std::clamp(left * gain, -32768.0, 32767.0));
        pcm[i + 1] = int16_t(std::clamp(right * gain, -32768.0, 32767.0));
      }
      writeAudio(pcm, int64_t(audioTime * 1e7));
      audioDone += int64_t(n);
    }
  };

  // ---- video: one output frame at a time ----
  auto drawTrack = [&](size_t k, int surface, double t, double& srcOut) -> bool {
    Track& T = tr[k];
    painter.Use(surface);
    if (!openTrack(T)) { painter.Clear(); return false; }
    const double lt = std::clamp(t - T.at, 0.0, T.dur);
    const double src = T.map.Src(lt);
    srcOut = src;
    BYTE* scan0 = nullptr;
    LONG pitch = 0;
    com_ptr<IMFMediaBuffer> buf;
    com_ptr<IMF2DBuffer> b2;
    bool locked2d = false, cached = false;
    if (T.g->reverse) {
      const double rs = T.g->start + T.g->end - src;  // play backwards
      srcOut = rs;
      const auto* fr = T.v->AtCached(LONGLONG(rs * 1e7), LONGLONG(T.g->start * 1e7));
      if (!fr) { painter.Clear(); return false; }
      scan0 = const_cast<BYTE*>(fr->px.data());
      pitch = LONG(T.v->w * 4);
      cached = true;
    } else {
      IMFSample* smp = T.v->At(LONGLONG(src * 1e7));
      if (!smp) { painter.Clear(); return false; }
      if (FAILED(smp->ConvertToContiguousBuffer(buf.put()))) return false;
      b2 = buf.try_as<IMF2DBuffer>();
      BYTE* raw = nullptr;
      if (b2 && SUCCEEDED(b2->Lock2D(&scan0, &pitch))) locked2d = true;
      else if (SUCCEEDED(buf->Lock(&raw, nullptr, nullptr))) { scan0 = raw; pitch = LONG(T.v->w * 4); }
      else return false;
      // smooth slow-mo and real motion blur both need the movement to the next decoded frame
      const double v = T.map.V(src), outStep = v / ofps;  // source seconds per output frame
      const double gap = (T.v->nxtTs - T.v->curTs) / 1e7;
      if ((T.g->smooth || T.g->shutter > 0) && T.v->nxt && T.v->curTs >= 0 && gap > 0.001 && gap < 0.25 && pitch > 0) {
        const double frac = (src * 1e7 - T.v->curTs) / (T.v->nxtTs - T.v->curTs);
        const bool between = T.g->smooth && outStep < gap * 0.95 && frac > 0.03 && frac < 0.97;
        const double blurScale = T.g->shutter * std::max(1.0, outStep / gap);  // sped-up clips skip frames: longer smear
        com_ptr<IMFMediaBuffer> nbuf;
        com_ptr<IMF2DBuffer> nb2;
        BYTE* n0 = nullptr;
        LONG npitch = 0;
        bool nl2 = false, nlocked = false;
        if ((between || blurScale > 0) && SUCCEEDED(T.v->nxt->ConvertToContiguousBuffer(nbuf.put()))) {
          nb2 = nbuf.try_as<IMF2DBuffer>();
          BYTE* nraw = nullptr;
          if (nb2 && SUCCEEDED(nb2->Lock2D(&n0, &npitch))) nlocked = nl2 = true;
          else if (SUCCEEDED(nbuf->Lock(&nraw, nullptr, nullptr))) { n0 = nraw; npitch = LONG(T.v->w * 4); nlocked = true; }
        }
        if (nlocked && npitch > 0) {
          const int W = int(T.v->w), H = int(T.v->h);
          const motion::Par par = [](int n, const std::function<void(int, int)>& f) { ParRows(n, f); };
          if (T.flowTs != T.v->curTs) {  // once per pair of frames (slow-mo reuses it for several output frames)
            motion::Estimate(scan0, pitch, n0, npitch, W, H, T.flow, par);
            T.flowTs = T.v->curTs;
          }
          const size_t sz = size_t(W) * H * 4;
          BYTE* img = scan0;
          LONG ip = pitch;
          if (between) {
            T.moA.resize(sz);
            motion::Between(scan0, pitch, n0, npitch, W, H, T.flow, frac, T.moA.data(), W * 4, par);
            img = T.moA.data(); ip = W * 4;
          }
          if (blurScale > 0 && T.flow.maxLen * blurScale > 1.5) {
            T.moB.resize(sz);
            motion::Blur(img, ip, W, H, T.flow, blurScale, T.moB.data(), W * 4, par);
            img = T.moB.data(); ip = W * 4;
          }
          scan0 = img;  // (the decoder's buffer is still unlocked below as usual)
          pitch = ip;
        }
        if (nlocked) { if (nl2) nb2->Unlock2D(); else nbuf->Unlock(); }
      }
    }
    Segment Gm;
    double regionZoom = 1, regionPanX = 0, regionPanY = 0, regionFlash = 0;
    const bool regioned = applyRegions({}, t, *T.g, Gm, regionZoom, regionPanX, regionPanY, regionFlash);
    // camera shake / kill punch-in: move and tighten the crop for this frame
    RECT crop = T.crop;
    if (!T.g->kf.Empty()) {  // animated zoom / pan: the crop follows the keyframes at this source time
      Segment kg;
      kg.zoom = std::clamp(T.g->kf.At("zoom", srcOut, T.g->zoom), 1.0, 4.0);
      kg.panX = std::clamp(T.g->kf.At("panX", srcOut, T.g->panX < 0 ? s.cropX : T.g->panX), 0.0, 1.0);
      kg.panY = std::clamp(T.g->kf.At("panY", srcOut, T.g->panY), 0.0, 1.0);
      crop = cropFor(T.v->w, T.v->h, &kg);
    }
    const Segment& G = regioned ? Gm : *T.g;
    double zx = regionZoom, ox = 0, oy = 0, flash = regionFlash;
    shakeOffsets(G.shake, t, zx, ox, oy);
    for (double k : G.kills) {
      const double dk = srcOut - k;
      if (dk < 0 || dk > 0.4) continue;
      if (G.punch) { const double p = 1 - dk / 0.4; zx *= 1 + 0.12 * p * p; }
      if (G.flash && dk < 0.25) flash = std::max(flash, 0.65 * std::pow(1 - dk / 0.25, 2));
    }
    if ((s.pulseAmt > 0 || s.pulseFlash > 0 || s.pulseShake > 0) && !s.pulses.empty()) {  // on every music beat
      auto it = std::upper_bound(s.pulses.begin(), s.pulses.end(), t);
      if (it != s.pulses.begin()) {
        const double dt = t - *std::prev(it);
        const double lo = double(it - s.pulses.begin());
        if (dt < 0.35) {
          zx *= 1 + s.pulseAmt * 0.07 * std::exp(-dt / 0.09);
          const double kick = s.pulseShake * 0.014 * std::exp(-dt / 0.1);
          zx *= 1 + 2.2 * kick;
          ox += kick * std::sin(dt * 95 + lo * 2.1);
          oy += kick * std::cos(dt * 83 + lo * 1.3);
          if (dt < 0.3) flash = std::max(flash, s.pulseFlash * 0.55 * std::exp(-dt / 0.07));
        }
      }
    }
    if (zx > 1.0001 || ox != 0 || oy != 0) {
      const LONG cw = crop.right - crop.left, ch = crop.bottom - crop.top;
      const LONG nw = std::max<LONG>(16, LONG(cw / zx)) & ~1, nh = std::max<LONG>(16, LONG(ch / zx)) & ~1;
      LONG l = crop.left + LONG((cw - nw) / 2 * (1 + regionPanX)) + LONG(ox * cw), tp = crop.top + LONG((ch - nh) / 2 * (1 + regionPanY)) + LONG(oy * ch);
      l = std::clamp<LONG>(l, 0, LONG(T.v->w) - nw) & ~1;
      tp = std::clamp<LONG>(tp, 0, LONG(T.v->h) - nh) & ~1;
      crop = {l, tp, l + nw, tp + nh};
    }
    if (s.fill == "split") {
      // vertical "full view + aim zoom": whole picture on top, a zoom on the crosshair below
      const LONG cw = crop.right - crop.left, ch = crop.bottom - crop.top;
      const int topH = std::clamp(int(double(ow) * ch / cw) & ~1, 2, oh / 2);
      painter.Draw(scan0, pitch, crop, RECT{0, 0, ow, topH}, false, true);
      const double ba = double(ow) / std::max(2, oh - topH);
      LONG zh = LONG(ch / 1.8), zw = LONG(zh * ba);
      if (zw > cw) { zw = cw; zh = LONG(zw / ba); }
      zw &= ~1; zh &= ~1;
      const LONG zl = std::clamp<LONG>(crop.left + (cw - zw) / 2, 0, LONG(T.v->w) - zw) & ~1;
      const LONG zt = std::clamp<LONG>(crop.top + (ch - zh) / 2, 0, LONG(T.v->h) - zh) & ~1;
      painter.Draw(scan0, pitch, RECT{zl, zt, zl + zw, zt + zh}, RECT{0, topH, ow, oh}, false, false);
    } else {
      if (camTop) painter.Clear();  // the band above the game is dark until the face cam (overlay) goes on it
      painter.Draw(scan0, pitch, crop, T.dst, s.fill == "blur");
    }
    if (!cached) { if (locked2d) b2->Unlock2D(); else buf->Unlock(); }
    if (regioned) baseEffects(painter, G, T.mbPrev, Painter::MakeLut(G));
    else baseEffects(painter, G, T.mbPrev, T.lut);
    bool gpuDone = false;
    if (useGpu && (G.zblur > 0 || G.pop > 0 || G.glitch > 0 || G.vhs > 0)) {
      std::vector<GpuFx::Pass> passes;
      if (G.zblur > 0) { GpuFx::Pass q; q.kind = GpuFx::Zoom; q.zst = float(G.zblur * 0.035); passes.push_back(q); }
      if (G.pop > 0) { GpuFx::Pass q; q.kind = GpuFx::Pop; q.amt = float(G.pop); q.hue = float(G.popHue); passes.push_back(q); }
      if (G.glitch > 0) {
        const auto plan = Painter::PlanGlitch(G.glitch, int64_t(t * 60), ow, oh);
        GpuFx::Pass q; q.kind = GpuFx::Glitch;
        for (const auto& st : plan.strips) q.strips.push_back({st.y0, st.h, st.off, st.cs});
        passes.push_back(q);
        if (plan.chroma > 0) { GpuFx::Pass c; c.kind = GpuFx::Chroma; c.chroma = float(plan.chroma); passes.push_back(c); }
      }
      if (G.vhs > 0) { GpuFx::Pass q; q.kind = GpuFx::Vhs; q.amt = float(G.vhs); q.t = float(t); passes.push_back(q); }
      GdiFlush();
      gpuDone = gpu.Run(painter.bits, passes);
      if (!gpuDone) {
        useGpu = false;
        Log("export: %s, continuing on the CPU", gpu.error().c_str());
        std::lock_guard lk(g_rendM);
        g_renderer = "CPU (GPU stopped: " + gpu.error() + ")";
      }
    }
    if (!gpuDone) cpuLooks(painter, G, t);
    finishEffects(painter, G, flash);
    const double opacity = std::clamp(T.g->kf.At("opacity", srcOut, T.g->opacity), 0.0, 1.0);
    if (opacity < 1) painter.Grade(1, 1, 1, 1 - opacity, RGB(0, 0, 0));
    double fa = 0;
    if (G.fadeIn > 0 && lt < G.fadeIn) fa = std::max(fa, 1 - lt / G.fadeIn);
    if (G.fadeOut > 0 && lt > T.dur - G.fadeOut) fa = std::max(fa, (lt - (T.dur - G.fadeOut)) / G.fadeOut);
    if (fa > 0) painter.Grade(1, 1, 1, fa, G.fadeColor);
    return true;
  };

  const int64_t frameDur = 10'000'000 / ofps;
  const int64_t totalFrames = std::max<int64_t>(1, int64_t(renderDur * ofps));
  const DWORD bytes = DWORD(ow) * oh * 4;

  // ---- encode thread: colour conversion + encoder, while this thread draws the next frame ----
  struct VFrame { std::vector<uint8_t> px; int64_t index = 0; };
  std::mutex qm;
  std::condition_variable qcv;
  std::deque<std::unique_ptr<VFrame>> queue, pool;
  bool producing = true;
  std::atomic<int64_t> encNs{0}, drawNs{0}, waitNs{0};
  const size_t ySize = size_t(ow) * oh, nvBytes = ySize * 3 / 2;
  std::thread encoder([&] {
    for (;;) {
      std::unique_ptr<VFrame> fr;
      {
        std::unique_lock lk(qm);
        qcv.wait(lk, [&] { return !queue.empty() || !producing; });
        if (queue.empty()) return;
        fr = std::move(queue.front());
        queue.pop_front();
      }
      qcv.notify_all();
      const auto e0 = std::chrono::steady_clock::now();
      com_ptr<IMFMediaBuffer> ob;
      com_ptr<IMFSample> os;
      const DWORD len = nv12 ? DWORD(nvBytes) : bytes;
      BYTE* d = nullptr;
      if (writeFail != S_OK || FAILED(MFCreateMemoryBuffer(len, ob.put())) || FAILED(ob->Lock(&d, nullptr, nullptr)) ||
          FAILED(MFCreateSample(os.put()))) {
        if (writeFail == S_OK) noteFail(E_OUTOFMEMORY);
        std::lock_guard lk(qm);  // keep draining so the drawing thread never waits on a dead encoder
        pool.push_back(std::move(fr));
        continue;
      }
      if (nv12) {
        // BGRA -> NV12, BT.709 TV range: Y per pixel, Cb/Cr per 2x2 block
        const uint8_t* src = fr->px.data();
        uint8_t* Y = d;
        uint8_t* UV = d + ySize;
        ParRows(oh / 2, [&](int r0, int r1) {
          for (int by = r0; by < r1; ++by) {
            const uint8_t* s0 = src + size_t(by * 2) * ow * 4;
            const uint8_t* s1 = s0 + size_t(ow) * 4;
            uint8_t* y0 = Y + size_t(by * 2) * ow;
            uint8_t* y1 = y0 + ow;
            uint8_t* uv = UV + size_t(by) * ow;
            for (int x = 0; x < ow; x += 2) {
              int sr = 0, sg = 0, sb = 0;
              for (int k = 0; k < 4; ++k) {
                const uint8_t* q = (k < 2 ? s0 : s1) + size_t(x + (k & 1)) * 4;
                const int b = q[0], g = q[1], r = q[2];
                (k < 2 ? y0 : y1)[x + (k & 1)] = uint8_t((47 * r + 157 * g + 16 * b + 128) / 256 + 16);
                sr += r; sg += g; sb += b;
              }
              uv[x] = uint8_t(std::clamp((-26 * sr - 87 * sg + 113 * sb + 512) / 1024 + 128, 16, 240));
              uv[x + 1] = uint8_t(std::clamp((113 * sr - 102 * sg - 11 * sb + 512) / 1024 + 128, 16, 240));
            }
          }
        });
      } else {
        memcpy(d, fr->px.data(), bytes);
      }
      ob->Unlock();
      ob->SetCurrentLength(len);
      os->AddBuffer(ob.get());
      os->SetSampleTime(fr->index * frameDur);
      os->SetSampleDuration(frameDur);
      {
        std::lock_guard wl(writeM);
        if (HRESULT hr = w->WriteSample(vIdx, os.get()); FAILED(hr)) noteFail(hr);
      }
      encNs += std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::steady_clock::now() - e0).count();
      std::lock_guard lk(qm);
      pool.push_back(std::move(fr));
    }
  });
  auto stopEncoder = [&] {
    { std::lock_guard lk(qm); producing = false; }
    qcv.notify_all();
    if (encoder.joinable()) encoder.join();
  };
  struct EncoderGuard { std::function<void()> f; ~EncoderGuard() { f(); } } encGuard{stopEncoder};
  const auto t0 = std::chrono::steady_clock::now();

  for (int64_t f = 0; f < totalFrames && !cancel && writeFail == S_OK; ++f) {
    const auto d0 = std::chrono::steady_clock::now();
    const double outputTime = double(f) / ofps;
    const double t = renderRange.TimelineAt(outputTime);
    renderAudio(int64_t((outputTime + 0.3) * kRate));
    // which tracks are on screen (two during a transition)
    int a = -1, b = -1;
    for (size_t k = 0; k < tr.size(); ++k) {
      if (t >= tr[k].at && t < tr[k].at + tr[k].dur) {
        if (a < 0) a = int(k);
        else { b = int(k); break; }
      }
    }
    if (a < 0) a = int(tr.size()) - 1;
    // free decoders we're done with (audio runs slightly ahead, so it has finished too)
    for (int k = 0; k < a; ++k)
      if (!tr[k].closed && tr[k].opened && t > tr[k].at + tr[k].dur) closeTrack(tr[k]);

    double srcA = 0, srcB = 0;
    int shown = a;  // whose input overlay to draw
    double shownSrc = 0;
    if (b < 0) {
      drawTrack(size_t(a), 0, t, srcA);
      shownSrc = srcA;
    } else {
      drawTrack(size_t(a), 1, t, srcA);
      drawTrack(size_t(b), 2, t, srcB);
      const double p = Ease((t - tr[b].at) / std::max(0.001, tr[a].trDur), tr[a].g->trEase);
      painter.Use(0);
      painter.Composite(tr[a].g->trType, p);
      if (p > 0.5) { shown = b; shownSrc = srcB; } else shownSrc = srcA;
    }
    painter.Use(0);
    const bool facecamDrawn = drawOverlays(t);
    for (const auto& mask : s.censors)  // canvas masks run after the overlays
      if (mask.targetOverlay.empty() && maskActive(mask, t)) painter.Censor(mask, t);
    for (const auto& z0 : s.vizzes)
      if (t >= z0.start && t < z0.end) {
        if (z0.kf.Empty()) { painter.Visualizer(z0, t); continue; }
        Spec::Viz z = z0;  // (copies the bar data; only when it's animated)
        const double lt = t - z0.start;
        z.x = z0.kf.At("x", lt, z0.x); z.y = z0.kf.At("y", lt, z0.y); z.w = z0.kf.At("w", lt, z0.w); z.h = z0.kf.At("h", lt, z0.h);
        painter.Visualizer(z, t);
      }
    painter.Text(s.text, s.textPos);
    {
      int kf = 0;
      for (auto& tt : s.titles)
        if (t >= tt.start && t < tt.end) {
          if (tt.kf.Empty()) { painter.DrawTitle(tt, t, tt.style == "killfeed" ? kf++ : 0); continue; }
          Title k2 = tt;
          const double lt = t - tt.start;
          k2.x = tt.kf.At("x", lt, tt.x); k2.y = tt.kf.At("y", lt, tt.y); k2.size = tt.kf.At("size", lt, tt.size);
          painter.DrawTitle(k2, t, tt.style == "killfeed" ? kf++ : 0);
        }
    }
    if (!facecamDrawn && s.inputs && tr[shown].opened) painter.Inputs(tr[shown].inputs, shownSrc, s.inputsX, s.inputsY, s.inputsScale);
    painter.Grade(1, 1, 1, globalFade(t), RGB(0, 0, 0));  // whole-video fade covers everything

    GdiFlush();
    drawNs += std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::steady_clock::now() - d0).count();
    {
      // hand the frame to the encode thread (at most 3 waiting, so memory stays small)
      const auto w0 = std::chrono::steady_clock::now();
      std::unique_lock lk(qm);
      qcv.wait(lk, [&] { return queue.size() < 3; });
      waitNs += std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::steady_clock::now() - w0).count();
      std::unique_ptr<VFrame> fr;
      if (!pool.empty()) { fr = std::move(pool.front()); pool.pop_front(); }
      else fr = std::make_unique<VFrame>();
      lk.unlock();
      fr->px.resize(bytes);
      memcpy(fr->px.data(), painter.bits, bytes);
      fr->index = f;
      lk.lock();
      queue.push_back(std::move(fr));
    }
    qcv.notify_all();
    progress = float(outputTime / std::max(0.1, renderDur));
  }
  stopEncoder();
  renderAudio(totalSamples);
  for (auto& t : tr) closeTrack(t);
  {
    // how it went, for the app ("2.4x real time · 144 fps")
    const double secs = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
    const double n = double(std::max<int64_t>(1, totalFrames));
    char buf[400];
    snprintf(buf, sizeof(buf),
             "{\"secs\":%.2f,\"fps\":%.1f,\"speed\":%.2f,\"drawMs\":%.2f,\"encodeMs\":%.2f,\"waitMs\":%.2f,\"decode\":\"%s\",\"nv12\":%s}",
             secs, n / std::max(0.001, secs), renderDur / std::max(0.001, secs), drawNs / 1e6 / n, encNs / 1e6 / n, waitNs / 1e6 / n,
             g_decodedOnGpu > 0 ? (g_decodedOnCpu > 0 ? "mixed" : "GPU") : "CPU", nv12 ? "true" : "false");
    std::lock_guard lk(g_rendM);
    g_stats = buf;
    Log("Export stats: %s", buf);
  }

  if (writeFail != S_OK && !cancel) {
    w->Finalize();
    DeleteFileW(s.out.c_str());
    char m[96];
    snprintf(m, sizeof(m), "the video encoder stopped working (0x%08X), try again or switch encoder", (unsigned)writeFail.load());
    err = m;
    return false;
  }
  if (FAILED(w->Finalize())) { err = "finalize failed"; w = nullptr; DeleteFileW(s.out.c_str()); return false; }
  if (cancel) { DeleteFileW(s.out.c_str()); err = "cancelled"; return false; }
  return true;
}

}  // namespace

// ---------------- waveforms ----------------
// Peaks for the timeline: one byte per 1/50 s (1/10 s for long files) per audio stream, base64 in a JSON
// cached at %APPDATA%\EZGGClipper\peaks\<name>_<bytes>.json. Built on a background thread.
namespace {
// a cache hit marks the file as recently used, so the startup size cap trims unused entries first
void TouchCacheFile(const std::wstring& path) {
  HANDLE h = CreateFileW(path.c_str(), FILE_WRITE_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                         nullptr, OPEN_EXISTING, 0, nullptr);
  if (h == INVALID_HANDLE_VALUE) return;
  FILETIME now;
  GetSystemTimeAsFileTime(&now);
  SetFileTime(h, nullptr, nullptr, &now);
  CloseHandle(h);
}
std::wstring CachePath(const std::wstring& media, const wchar_t* sub) {
  WIN32_FILE_ATTRIBUTE_DATA fa{};
  if (!GetFileAttributesExW(media.c_str(), GetFileExInfoStandard, &fa)) return {};
  const uint64_t size = (uint64_t(fa.nFileSizeHigh) << 32) | fa.nFileSizeLow;
  std::wstring stem = media.substr(media.find_last_of(L"\\/") + 1);
  stem = stem.substr(0, stem.find_last_of(L'.'));
  std::wstring dir = AppDataDir() + L"\\" + sub;
  CreateDirectoryW(dir.c_str(), nullptr);
  return dir + L"\\" + stem + L"_" + std::to_wstring(size) + L".json";
}
std::wstring PeaksPath(const std::wstring& media) { return CachePath(media, L"peaks"); }
std::wstring SpectrumPath(const std::wstring& media) { return CachePath(media, L"spectrum"); }
std::string B64(const std::vector<uint8_t>& d) {
  static const char* t = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string o;
  o.reserve((d.size() + 2) / 3 * 4);
  for (size_t i = 0; i < d.size(); i += 3) {
    const uint32_t v = (uint32_t(d[i]) << 16) | (i + 1 < d.size() ? uint32_t(d[i + 1]) << 8 : 0) | (i + 2 < d.size() ? d[i + 2] : 0);
    o += t[(v >> 18) & 63];
    o += t[(v >> 12) & 63];
    o += i + 1 < d.size() ? t[(v >> 6) & 63] : '=';
    o += i + 2 < d.size() ? t[v & 63] : '=';
  }
  return o;
}
// The cache thread checks this between decode batches. Cancelled jobs never cache a "no audio" result.
std::atomic<uint64_t> g_analysisGeneration{0};

bool BuildPeaks(const std::wstring& media, const std::wstring& out, uint64_t generation) {
  if (generation != g_analysisGeneration.load()) return false;
  com_ptr<IMFSourceReader> r;
  if (FAILED(MFCreateSourceReaderFromURL(media.c_str(), nullptr, r.put()))) return false;
  std::vector<DWORD> streams;
  for (DWORD i = 0;; ++i) {
    com_ptr<IMFMediaType> nt;
    HRESULT hr = r->GetNativeMediaType(i, 0, nt.put());
    if (hr == MF_E_INVALIDSTREAMNUMBER) break;
    if (FAILED(hr)) continue;
    GUID major{};
    nt->GetGUID(MF_MT_MAJOR_TYPE, &major);
    if (major == MFMediaType_Audio) streams.push_back(i);
  }
  PROPVARIANT dv;
  double dur = 0;
  if (SUCCEEDED(r->GetPresentationAttribute((DWORD)MF_SOURCE_READER_MEDIASOURCE, MF_PD_DURATION, &dv))) {
    dur = double(dv.uhVal.QuadPart) / 1e7;
    PropVariantClear(&dv);
  }
  r = nullptr;
  const int rate = dur > 1200 ? 10 : 50;
  std::string json = "{\"ok\":true,\"rate\":" + std::to_string(rate) + ",\"dur\":" + std::to_string(dur) + ",\"streams\":[";
  for (size_t k = 0; k < streams.size(); ++k) {
    AudioIn in;
    std::vector<uint8_t> pk;
    if (in.Open(media, 0, streams[k])) {
      const int64_t per = std::max<int64_t>(1, in.rate / rate);
      int64_t done = 0;
      for (;;) {
        if (generation != g_analysisGeneration.load()) return false;
        in.Ensure(done + in.rate);  // ~1 s at a time
        if (!in.haveBase) break;
        const int64_t have = in.base + int64_t(in.buf.size() / 2);
        while (done + per <= have || (in.eof && done < have)) {
          float m = 0;
          for (int64_t f = done; f < std::min(have, done + per); ++f) {
            if (f < in.base) continue;
            const size_t j = size_t(f - in.base) * 2;
            m = std::max(m, std::max(std::fabs(in.buf[j]), std::fabs(in.buf[j + 1])));
          }
          pk.push_back(uint8_t(std::min(255.0, std::sqrt(m / 32768.0) * 255)));
          done += per;
        }
        in.Drop(done);
        if (in.eof) break;
      }
    }
    json += (k ? ",\"" : "\"") + B64(pk) + "\"";
  }
  json += "]}";
  if (generation != g_analysisGeneration.load()) return false;
  FILE* f = _wfopen(out.c_str(), L"wb");
  if (!f) return false;
  fwrite(json.data(), 1, json.size(), f);
  fclose(f);
  return true;
}
// Sound visualizer data: 64 frequency bands, 30 times a second, every audio track of the file added together.
// Values are 0..255 (loudness on a 50 dB scale, relative to the loudest moment of the file).
void FftInPlace(std::vector<std::complex<float>>& a) {
  const size_t n = a.size();
  for (size_t i = 1, j = 0; i < n; ++i) {
    size_t bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) std::swap(a[i], a[j]);
  }
  for (size_t len = 2; len <= n; len <<= 1) {
    const float ang = -2.f * 3.14159265f / float(len);
    const std::complex<float> wl(std::cos(ang), std::sin(ang));
    for (size_t i = 0; i < n; i += len) {
      std::complex<float> w(1, 0);
      for (size_t k = 0; k < len / 2; ++k) {
        const auto u = a[i + k], v = a[i + k + len / 2] * w;
        a[i + k] = u + v;
        a[i + k + len / 2] = u - v;
        w *= wl;
      }
    }
  }
}
bool BuildSpectrum(const std::wstring& media, const std::wstring& out, uint64_t generation) {
  constexpr int kFps = 30, kBands = 64, kN = 2048;
  if (generation != g_analysisGeneration.load()) return false;
  com_ptr<IMFSourceReader> r;
  if (FAILED(MFCreateSourceReaderFromURL(media.c_str(), nullptr, r.put()))) return false;
  std::vector<DWORD> streams;
  for (DWORD i = 0;; ++i) {
    com_ptr<IMFMediaType> nt;
    HRESULT hr = r->GetNativeMediaType(i, 0, nt.put());
    if (hr == MF_E_INVALIDSTREAMNUMBER) break;
    if (FAILED(hr)) continue;
    GUID major{};
    nt->GetGUID(MF_MT_MAJOR_TYPE, &major);
    if (major == MFMediaType_Audio) streams.push_back(i);
  }
  PROPVARIANT dv;
  double dur = 0;
  if (SUCCEEDED(r->GetPresentationAttribute((DWORD)MF_SOURCE_READER_MEDIASOURCE, MF_PD_DURATION, &dv))) {
    dur = double(dv.uhVal.QuadPart) / 1e7;
    PropVariantClear(&dv);
  }
  r = nullptr;
  const size_t frames = size_t(dur * kFps) + 1;
  std::vector<float> pw(frames * kBands, 0.f);
  std::vector<float> win(kN);
  for (int i = 0; i < kN; ++i) win[i] = 0.5f - 0.5f * std::cos(2 * 3.14159265f * i / (kN - 1));
  std::vector<std::complex<float>> fa(kN);
  for (DWORD st : streams) {
    AudioIn in;
    if (!in.Open(media, 0, st)) continue;
    // FFT bin ranges for log-spaced bands, 40 Hz .. 16 kHz
    const double hiHz = std::min(16000.0, in.rate / 2.0 - 100);
    std::vector<int> edge(kBands + 1);
    for (int b = 0; b <= kBands; ++b)
      edge[b] = std::clamp(int(40.0 * std::pow(hiHz / 40.0, double(b) / kBands) * kN / in.rate), 1, kN / 2 - 1);
    for (size_t f = 0; f < frames; ++f) {
      if (generation != g_analysisGeneration.load()) return false;
      const int64_t center = int64_t(double(f) / kFps * in.rate), from = center - kN / 2;
      in.Ensure(center + kN / 2);
      if (!in.haveBase) break;
      const int64_t have = in.base + int64_t(in.buf.size() / 2);
      for (int i = 0; i < kN; ++i) {
        const int64_t s = from + i;
        float v = 0;
        if (s >= in.base && s < have) { const size_t j = size_t(s - in.base) * 2; v = (in.buf[j] + in.buf[j + 1]) * (0.5f / 32768.f); }
        fa[i] = {v * win[i], 0.f};
      }
      FftInPlace(fa);
      for (int b = 0; b < kBands; ++b) {
        const int lo = edge[b], hi = std::max(edge[b] + 1, edge[b + 1]);
        float acc = 0;
        for (int k = lo; k < hi; ++k) acc += std::norm(fa[k]);
        const double fc = 40.0 * std::pow(hiHz / 40.0, (b + 0.5) / kBands);
        pw[f * kBands + b] += float(acc / (hi - lo) * std::pow(fc / 400.0, 0.9));  // tilt so highs show up too
      }
      if (from > kN) in.Drop(from - kN);
      if (in.eof && in.base + int64_t(in.buf.size() / 2) <= from) break;
    }
  }
  float peak = 1e-12f;
  for (float v : pw) peak = std::max(peak, v);
  const double top = 10 * std::log10(peak);
  std::vector<uint8_t> q(pw.size());
  for (size_t i = 0; i < pw.size(); ++i) {
    const double db = 10 * std::log10(pw[i] + 1e-12);
    q[i] = uint8_t(std::clamp((db - (top - 50)) / 50.0, 0.0, 1.0) * 255 + 0.5);
  }
  std::string json = "{\"ok\":true,\"fps\":" + std::to_string(kFps) + ",\"bands\":" + std::to_string(kBands) +
                     ",\"dur\":" + std::to_string(dur) + ",\"data\":\"" + B64(q) + "\"}";
  if (generation != g_analysisGeneration.load()) return false;
  FILE* f = _wfopen(out.c_str(), L"wb");
  if (!f) return false;
  fwrite(json.data(), 1, json.size(), f);
  fclose(f);
  return true;
}

// Copy the recorded AAC packets so preparing a mic preview never decodes video.
bool BuildMicPreview(const std::wstring& media, const std::wstring& out, uint64_t generation) {
  com_ptr<IMFSourceReader> reader;
  if (FAILED(MFCreateSourceReaderFromURL(media.c_str(), nullptr, reader.put()))) return false;
  DWORD stream = 0;
  int audioCount = 0;
  com_ptr<IMFMediaType> type;
  for (;; ++stream) {
    com_ptr<IMFMediaType> native;
    const HRESULT hr = reader->GetNativeMediaType(stream, 0, native.put());
    if (hr == MF_E_INVALIDSTREAMNUMBER) return false;
    GUID major{};
    if (SUCCEEDED(hr) && SUCCEEDED(native->GetGUID(MF_MT_MAJOR_TYPE, &major)) &&
        major == MFMediaType_Audio && ++audioCount == 2) { type = std::move(native); break; }
  }
  GUID subtype{};
  if (FAILED(type->GetGUID(MF_MT_SUBTYPE, &subtype)) || subtype != MFAudioFormat_AAC ||
      FAILED(reader->SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS, FALSE)) ||
      FAILED(reader->SetStreamSelection(stream, TRUE))) return false;
  const auto offset = SourceTimeOffset(reader.get(), media, stream);
  com_ptr<IMFSinkWriter> writer;
  DWORD output = 0;
  if (FAILED(MFCreateSinkWriterFromURL(out.c_str(), nullptr, nullptr, writer.put())) ||
      FAILED(writer->AddStream(type.get(), &output)) ||
      FAILED(writer->SetInputMediaType(output, type.get(), nullptr)) ||
      FAILED(writer->BeginWriting())) return false;
  bool wrote = false;
  while (generation == g_analysisGeneration.load()) {
    com_ptr<IMFSample> sample;
    DWORD flags = 0;
    LONGLONG time = 0;
    if (FAILED(reader->ReadSample(stream, 0, nullptr, &flags, &time, sample.put()))) return false;
    if (sample && time + offset >= 0) {
      if (FAILED(sample->SetSampleTime(time + offset)) ||
          FAILED(writer->WriteSample(output, sample.get()))) return false;
      wrote = true;
    }
    if (flags & MF_SOURCE_READERF_ENDOFSTREAM) return wrote && SUCCEEDED(writer->Finalize());
  }
  return false;
}

enum class AnalysisKind { Peaks, Spectrum, Mic };
std::mutex g_peakM;
struct AnalysisJob {
  std::wstring media, out;
  AnalysisKind kind;
  uint64_t generation;
};
std::deque<AnalysisJob> g_peakQ;
std::set<std::wstring> g_peakBusy;
bool g_peakThread = false;
}  // namespace

static std::string CacheRequest(const std::wstring& media, AnalysisKind kind) {
  std::wstring path;
  if (kind == AnalysisKind::Mic) {
    WIN32_FILE_ATTRIBUTE_DATA attr{};
    if (!GetFileAttributesExW(media.c_str(), GetFileExInfoStandard, &attr)) return "{\"ok\":false}";
    const auto stamp = (uint64_t(attr.ftLastWriteTime.dwHighDateTime) << 32) | attr.ftLastWriteTime.dwLowDateTime;
    const std::wstring dir = AppDataDir() + L"\\mic-preview";
    CreateDirectoryW(dir.c_str(), nullptr);
    path = dir + L"\\" + std::to_wstring(std::hash<std::wstring>{}(media)) + L"_" + std::to_wstring(stamp) + L".mp4";
  } else {
    path = kind == AnalysisKind::Spectrum ? SpectrumPath(media) : PeaksPath(media);
  }
  if (path.empty()) return "{\"ok\":false,\"error\":\"missing\"}";
  std::lock_guard lk(g_peakM);
  WIN32_FILE_ATTRIBUTE_DATA fa{};
  if (!g_peakBusy.count(path) && GetFileAttributesExW(path.c_str(), GetFileExInfoStandard, &fa)) {
    if (kind == AnalysisKind::Mic && !fa.nFileSizeHigh && !fa.nFileSizeLow) return "{\"ok\":false}";
    if (fa.nFileSizeHigh || fa.nFileSizeLow) {
      TouchCacheFile(path);
      return "{\"ok\":true,\"file\":\"" + JsonEscape(path) + "\"}";
    }
  }
  if (!g_peakBusy.count(path)) {
    g_peakBusy.insert(path);
    AnalysisJob job{media, path, kind, g_analysisGeneration.load()};
    if (kind == AnalysisKind::Mic) g_peakQ.push_front(std::move(job));
    else g_peakQ.push_back(std::move(job));
    if (!g_peakThread) {
      g_peakThread = true;
      std::thread([] {
        CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
        for (;;) {
          AnalysisJob job;
          {
            std::lock_guard lk2(g_peakM);
            if (g_peakQ.empty()) { g_peakThread = false; break; }
            job = std::move(g_peakQ.front());
            g_peakQ.pop_front();
          }
          const auto& out = job.out;
          const bool spec = job.kind == AnalysisKind::Spectrum;
          const bool mic = job.kind == AnalysisKind::Mic;
          const auto temp = out + L".partial.mp4";
          bool built = false;
          try {
            if (mic) built = BuildMicPreview(job.media, temp, job.generation);
            else if (spec) built = BuildSpectrum(job.media, out, job.generation);
            else built = BuildPeaks(job.media, out, job.generation);
          } catch (...) { Log("Audio analysis: %s", DescribeException().c_str()); }
          std::lock_guard lk2(g_peakM);
          if (job.generation == g_analysisGeneration.load()) {
            if (mic && built) MoveFileExW(temp.c_str(), out.c_str(), MOVEFILE_REPLACE_EXISTING);
            if (!built) {
              FILE* f = _wfopen(out.c_str(), L"wb");
              if (f) {
                if (!mic) fputs(spec ? "{\"ok\":true,\"fps\":30,\"bands\":64,\"dur\":0,\"data\":\"\"}" : "{\"ok\":true,\"rate\":50,\"dur\":0,\"streams\":[]}", f);
                fclose(f);
              }
            }
          }
          if (mic) DeleteFileW(temp.c_str());
          g_peakBusy.erase(out);
        }
        CoUninitialize();
      }).detach();
    }
  }
  return "{\"ok\":false,\"pending\":true}";
}

std::string PeaksRequest(const std::wstring& media) { return CacheRequest(media, AnalysisKind::Peaks); }
std::string SpectrumRequest(const std::wstring& media) { return CacheRequest(media, AnalysisKind::Spectrum); }

std::string MicPreviewRequest(const std::wstring& media) { return CacheRequest(media, AnalysisKind::Mic); }

void CancelAudioAnalysis() {
  std::lock_guard lk(g_peakM);
  ++g_analysisGeneration;
  for (const auto& job : g_peakQ) g_peakBusy.erase(job.out);
  g_peakQ.clear();
}

// ---------------- subtitles (whisper.cpp, offline) ----------------
// transcribe\t{"src":..., "stream": -1 (all sound) | n, "model": "small", "lang": "auto"}
// -> {"ok":true,"file":"...json"} when cached, otherwise starts / reports a background job.
namespace {
struct SubJob {
  std::wstring src, model, lang, out;
  int stream = -1;
  std::atomic<int> progress{0};
  std::atomic<bool> done{false};
  std::string error, phase = "queued";
};
std::mutex g_subM;
std::map<std::wstring, std::shared_ptr<SubJob>> g_subJobs;
std::deque<std::shared_ptr<SubJob>> g_subQ;
bool g_subThread = false;

std::wstring ExeDir() {
  wchar_t p[MAX_PATH];
  GetModuleFileNameW(nullptr, p, MAX_PATH);
  std::wstring s = p;
  return s.substr(0, s.find_last_of(L"\\/"));
}
// decode the chosen audio, downmix to 16 kHz mono 16-bit WAV (what whisper wants)
bool MakeWav16k(const std::wstring& src, int stream, const std::wstring& wav, SubJob& job) {
  com_ptr<IMFSourceReader> r;
  if (FAILED(MFCreateSourceReaderFromURL(src.c_str(), nullptr, r.put()))) return false;
  std::vector<DWORD> streams;
  for (DWORD i = 0;; ++i) {
    com_ptr<IMFMediaType> nt;
    HRESULT hr = r->GetNativeMediaType(i, 0, nt.put());
    if (hr == MF_E_INVALIDSTREAMNUMBER) break;
    if (FAILED(hr)) continue;
    GUID major{};
    nt->GetGUID(MF_MT_MAJOR_TYPE, &major);
    if (major == MFMediaType_Audio) streams.push_back(i);
  }
  PROPVARIANT dv;
  double dur = 0;
  if (SUCCEEDED(r->GetPresentationAttribute((DWORD)MF_SOURCE_READER_MEDIASOURCE, MF_PD_DURATION, &dv))) {
    dur = double(dv.uhVal.QuadPart) / 1e7;
    PropVariantClear(&dv);
  }
  r = nullptr;
  if (streams.empty() || dur <= 0) return false;
  std::vector<DWORD> use;
  if (stream >= 0 && size_t(stream) < streams.size()) use.push_back(streams[size_t(stream)]);
  else use = streams;
  std::vector<std::unique_ptr<AudioIn>> ins;
  for (DWORD si : use) {
    auto in = std::make_unique<AudioIn>();
    if (in->Open(src, 0, si)) ins.push_back(std::move(in));
  }
  if (ins.empty()) return false;
  const int64_t n = int64_t(dur * 16000);
  std::vector<int16_t> pcm(size_t(std::max<int64_t>(0, n)));
  for (int64_t i = 0; i < n; ++i) {
    const double t = double(i) / 16000;
    float acc = 0;
    for (auto& in : ins) {
      float l, r2, l2, r3, l3, r4;  // 3-tap average: a little low-pass before dropping to 16 kHz
      in->At(t - 1.0 / 48000, l, r2);
      in->At(t, l2, r3);
      in->At(t + 1.0 / 48000, l3, r4);
      acc += (l + r2 + l2 + r3 + l3 + r4) / 6;
    }
    pcm[size_t(i)] = int16_t(std::clamp(acc, -32768.f, 32767.f));
    if ((i & 0xFFFF) == 0) {
      for (auto& in : ins) in->Drop(int64_t(t * in->rate) - 256);
      job.progress = int(10.0 * i / std::max<int64_t>(1, n));
    }
  }
  FILE* f = _wfopen(wav.c_str(), L"wb");
  if (!f) return false;
  const uint32_t dataBytes = uint32_t(pcm.size() * 2), riff = 36 + dataBytes, fmtLen = 16, rate = 16000, br = 32000;
  const uint16_t pcmFmt = 1, ch = 1, align = 2, bits = 16;
  fwrite("RIFF", 1, 4, f); fwrite(&riff, 4, 1, f); fwrite("WAVEfmt ", 1, 8, f);
  fwrite(&fmtLen, 4, 1, f); fwrite(&pcmFmt, 2, 1, f); fwrite(&ch, 2, 1, f); fwrite(&rate, 4, 1, f);
  fwrite(&br, 4, 1, f); fwrite(&align, 2, 1, f); fwrite(&bits, 2, 1, f);
  fwrite("data", 1, 4, f); fwrite(&dataBytes, 4, 1, f); fwrite(pcm.data(), 2, pcm.size(), f);
  fclose(f);
  return true;
}
// run whisper-cli with one word per segment and turn its JSON into [[t0, t1, "word"], ...]
bool RunWhisper(SubJob& job, const std::wstring& wav, std::string& wordsJson) {
  const std::wstring exe = ExeDir() + L"\\whisper-cli.exe";
  const std::wstring model = AppDataDir() + L"\\models\\ggml-" + job.model + L".bin";
  if (GetFileAttributesW(exe.c_str()) == INVALID_FILE_ATTRIBUTES) { job.error = "whisper-cli.exe is missing - reinstall the clipper"; return false; }
  if (GetFileAttributesW(model.c_str()) == INVALID_FILE_ATTRIBUTES) { job.error = "speech model not downloaded"; return false; }
  const std::wstring base = wav.substr(0, wav.size() - 4);
  const unsigned threads = std::max(2u, std::thread::hardware_concurrency() > 4 ? std::thread::hardware_concurrency() - 2 : 2u);
  std::wstring cmd = L"\"" + exe + L"\" -m \"" + model + L"\" -f \"" + wav + L"\" -l " + (job.lang.empty() ? L"auto" : job.lang) +
                     L" -t " + std::to_wstring(threads) + L" -ml 1 -sow -oj -of \"" + base + L"\" -pp";
  SECURITY_ATTRIBUTES sa{sizeof(sa), nullptr, TRUE};
  HANDLE rd = nullptr, wr = nullptr;
  if (!CreatePipe(&rd, &wr, &sa, 0)) return false;
  SetHandleInformation(rd, HANDLE_FLAG_INHERIT, 0);
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESTDHANDLES;
  si.hStdOutput = wr;
  si.hStdError = wr;
  PROCESS_INFORMATION pi{};
  std::vector<wchar_t> cl(cmd.begin(), cmd.end());
  cl.push_back(0);
  if (!CreateProcessW(nullptr, cl.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS, nullptr, nullptr, &si, &pi)) {
    CloseHandle(rd); CloseHandle(wr);
    job.error = "couldn't start whisper-cli";
    return false;
  }
  CloseHandle(wr);
  std::string acc, tail;
  char buf[4096];
  DWORD n = 0;
  while (ReadFile(rd, buf, sizeof(buf), &n, nullptr) && n > 0) {
    acc.append(buf, n);
    // "... progress =  45%"
    size_t p = acc.rfind("progress =");
    if (p != std::string::npos) {
      const int v = atoi(acc.c_str() + p + 10);
      if (v >= 0 && v <= 100) job.progress = 10 + v * 9 / 10;
    }
    if (acc.size() > 8192) { tail = acc.substr(acc.size() - 2048); acc = tail; }
  }
  CloseHandle(rd);
  WaitForSingleObject(pi.hProcess, INFINITE);
  DWORD code = 1;
  GetExitCodeProcess(pi.hProcess, &code);
  CloseHandle(pi.hProcess);
  CloseHandle(pi.hThread);
  const std::wstring js = base + L".json";
  FILE* f = _wfopen(js.c_str(), L"rb");
  if (!f) { job.error = "whisper failed (code " + std::to_string(code) + ")"; Log("Subtitles: whisper failed: %s", acc.c_str()); return false; }
  std::string text;
  while ((n = DWORD(fread(buf, 1, sizeof(buf), f))) > 0) text.append(buf, n);
  fclose(f);
  DeleteFileW(js.c_str());
  JsonObject root{nullptr};
  if (!JsonObject::TryParse(winrt::to_hstring(text), root) || !root.HasKey(L"transcription")) { job.error = "couldn't read whisper's output"; return false; }
  wordsJson = "[";
  bool first = true;
  for (auto v : root.GetNamedArray(L"transcription")) {
    if (v.ValueType() != JsonValueType::Object) continue;
    auto seg = JsonAsObject(v);
    std::wstring w = Str(seg, L"text");
    while (!w.empty() && iswspace(w.front())) w.erase(w.begin());
    while (!w.empty() && iswspace(w.back())) w.pop_back();
    if (w.empty() || (w.front() == L'[' && w.back() == L']') || (w.front() == L'(' && w.back() == L')')) continue;  // [BLANK_AUDIO], (music)
    double t0 = 0, t1 = 0;
    if (seg.HasKey(L"offsets") && seg.GetNamedValue(L"offsets").ValueType() == JsonValueType::Object) {
      auto off = seg.GetNamedObject(L"offsets");
      t0 = Num(off, L"from", 0) / 1000;
      t1 = Num(off, L"to", 0) / 1000;
    }
    char num[64];
    snprintf(num, sizeof(num), "[%.3f,%.3f,\"", t0, t1);
    wordsJson += (first ? "" : ",");
    wordsJson += num + JsonEscape(w) + "\"]";
    first = false;
  }
  wordsJson += "]";
  return true;
}
void SubWorker() {
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  for (;;) {
    std::shared_ptr<SubJob> job;
    {
      std::lock_guard lk(g_subM);
      if (g_subQ.empty()) { g_subThread = false; break; }
      job = g_subQ.front();
      g_subQ.pop_front();
      job->phase = "audio";
    }
    wchar_t tmp[MAX_PATH];
    GetTempPathW(MAX_PATH, tmp);
    const std::wstring wav = std::wstring(tmp) + L"ezgg_subs_" + std::to_wstring(GetTickCount64()) + L".wav";
    std::string words;
    bool ok = false;
    try {
      ok = MakeWav16k(job->src, job->stream, wav, *job);
      if (!ok && job->error.empty()) job->error = "couldn't read the audio";
      if (ok) {
        { std::lock_guard lk(g_subM); job->phase = "whisper"; }
        ok = RunWhisper(*job, wav, words);
      }
    } catch (...) { ok = false; job->error = DescribeException(); }
    DeleteFileW(wav.c_str());
    if (ok) {
      const std::string json = "{\"ok\":true,\"words\":" + words + "}";
      FILE* f = _wfopen(job->out.c_str(), L"wb");
      if (f) { fwrite(json.data(), 1, json.size(), f); fclose(f); }
      Log("Subtitles: done %s", Utf8(job->src).c_str());
    } else Log("Subtitles: %s (%s)", job->error.c_str(), Utf8(job->src).c_str());
    job->progress = 100;
    job->done = true;
  }
  CoUninitialize();
}
}  // namespace

std::string TranscribeRequest(const std::string& specJson) {
  JsonObject o{nullptr};
  if (!JsonObject::TryParse(winrt::to_hstring(specJson), o)) return "{\"ok\":false,\"error\":\"bad request\"}";
  auto job = std::make_shared<SubJob>();
  job->src = Str(o, L"src");
  job->stream = (int)Num(o, L"stream", -1);
  job->model = Str(o, L"model");
  job->lang = Str(o, L"lang");
  if (job->model.empty()) job->model = L"small";
  for (wchar_t c : job->model + job->lang)
    if (!iswalnum(c) && c != L'-' && c != L'_' && c != L'.') return "{\"ok\":false,\"error\":\"bad model\"}";
  WIN32_FILE_ATTRIBUTE_DATA fa{};
  if (!GetFileAttributesExW(job->src.c_str(), GetFileExInfoStandard, &fa)) return "{\"ok\":false,\"error\":\"clip not found\"}";
  const uint64_t size = (uint64_t(fa.nFileSizeHigh) << 32) | fa.nFileSizeLow;
  std::wstring stem = job->src.substr(job->src.find_last_of(L"\\/") + 1);
  stem = stem.substr(0, stem.find_last_of(L'.'));
  const std::wstring dir = AppDataDir() + L"\\subs";
  CreateDirectoryW(dir.c_str(), nullptr);
  job->out = dir + L"\\" + stem + L"_" + std::to_wstring(size) + L"_s" + std::to_wstring(job->stream) + L"_" + job->model + L"_" +
             (job->lang.empty() ? L"auto" : job->lang) + L".json";
  std::lock_guard lk(g_subM);
  if (GetFileAttributesW(job->out.c_str()) != INVALID_FILE_ATTRIBUTES) {
    g_subJobs.erase(job->out);
    return "{\"ok\":true,\"file\":\"" + JsonEscape(job->out) + "\"}";
  }
  auto it = g_subJobs.find(job->out);
  if (it != g_subJobs.end()) {
    auto& j = it->second;
    if (j->done) {
      std::string e = j->error;
      g_subJobs.erase(it);  // asking again retries
      return "{\"ok\":false,\"error\":\"" + JsonEscape(Wide(e)) + "\"}";
    }
    return "{\"ok\":false,\"pending\":true,\"progress\":" + std::to_string(j->progress.load()) + ",\"phase\":\"" + j->phase + "\"}";
  }
  g_subJobs[job->out] = job;
  g_subQ.push_back(job);
  if (!g_subThread) {
    g_subThread = true;
    std::thread(SubWorker).detach();
  }
  return "{\"ok\":false,\"pending\":true,\"progress\":0,\"phase\":\"queued\"}";
}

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
  auto r = OpenDecoder(mp4, aud, false);
  if (!r) return false;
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
  const std::wstring tmp = jpg + L"." + std::to_wstring(GetCurrentThreadId()) + L".tmp";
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
  if (!ok) DeleteFileW(tmp.c_str());
  return ok;
}

std::string ThumbnailRequest(const std::wstring& media) {
  const auto out = ThumbPath(media);
  if (out.empty()) return "{\"ok\":false}";

  struct WorkerState {
    std::mutex mutex;
    bool busy = false;
    std::deque<std::pair<std::wstring, ULONGLONG>> failures;
  };
  static const auto worker = std::make_shared<WorkerState>();
  std::lock_guard lock(worker->mutex);
  if (GetFileAttributesW(out.c_str()) != INVALID_FILE_ATTRIBUTES) {
    TouchCacheFile(out);
    return "{\"ok\":true,\"thumb\":\"" + JsonEscape(out) + "\"}";
  }

  const auto now = GetTickCount64();
  auto& failures = worker->failures;
  while (!failures.empty() && (failures.size() >= 16 || now - failures.front().second >= 15'000))
    failures.pop_front();
  if (std::any_of(failures.begin(), failures.end(), [&](const auto& entry) { return entry.first == out; }))
    return "{\"ok\":false}";
  if (worker->busy) return "{\"ok\":false,\"pending\":true}";
  worker->busy = true;
  try {
    std::thread([state = worker, media, out] {
      const auto initialized = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
      SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
      const auto started = QpcNow();
      bool ok = false;
      try {
        if (SUCCEEDED(initialized)) ok = MakeThumbnail(media, out);
      } catch (...) { Log("Thumbnail: %s", DescribeException().c_str()); }
      if (SUCCEEDED(initialized)) CoUninitialize();
      Log("Thumbnail generation: %.1f ms (%s)", double(QpcNow() - started) / 10'000, ok ? "saved" : "failed");
      std::lock_guard lock(state->mutex);
      state->busy = false;
      if (!ok) state->failures.emplace_back(out, GetTickCount64());
    }).detach();
  } catch (...) {
    worker->busy = false;
    throw;
  }
  return "{\"ok\":false,\"pending\":true}";
}

std::string Exporter::Start(const std::string& json) {
  if (running_) return "{\"ok\":false,\"error\":\"an export is already running\"}";
  if (th_.joinable()) th_.join();
  Spec spec;
  std::string err;
  bool parsed = false;
  try { parsed = Parse(json, spec, err); } catch (...) { err = "bad export settings: " + DescribeException(); Log("Export: %s", err.c_str()); }
  if (!parsed) return "{\"ok\":false,\"error\":\"" + JsonEscape(Wide(err)) + "\"}";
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
    bool ok = false;
    try {
      if (lossless) {
        std::vector<std::pair<double, double>> ranges;
        for (auto& g : spec.segs) ranges.push_back({g.start, g.end});
        ok = ClipWriter::Concat(spec.segs[0].src, spec.out, ranges, &progress_, &cancel_);
        if (!ok) err = cancel_ ? "cancelled" : "lossless export failed";
      } else {
        ok = ReEncode(spec, progress_, cancel_, err);
      }
    } catch (...) {
      ok = false;
      err = "export crashed: " + DescribeException();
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
    << "\",\"out\":\"" << JsonEscape(out_) << "\",\"renderer\":\"" << [] { std::lock_guard lk(g_rendM); return JsonEscape(Wide(g_renderer)); }()
    << "\",\"stats\":" << [] { std::lock_guard lk(g_rendM); return g_stats; }() << "}";
  return o.str();
}

void Exporter::Cancel() { cancel_ = true; }

Exporter::~Exporter() {
  cancel_ = true;
  if (th_.joinable()) th_.join();
}
