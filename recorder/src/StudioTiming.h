#pragma once

#include <algorithm>
#include <array>
#include <optional>
#include <cmath>
#include <cstddef>
#include <map>
#include <string>
#include <utility>
#include <vector>

namespace studio {

// keyframes: per property, [time, value] pairs (time = seconds from the item's start, clips: source seconds)
struct Kf {
  std::map<std::string, std::vector<std::pair<double, double>>> k;
  bool linear = false;
  std::optional<std::array<double, 4>> bezier;
  static double BezierCoord(double t, double a, double b) {
    return ((1 - t) * (3 * ((1 - t) * a + t * b)) + t * t) * t;
  }
  double Progress(double q) const {
    if (linear || q <= 0 || q >= 1) return q;
    if (!bezier) return q < 0.5 ? 4 * q * q * q : 1 - std::pow(-2 * q + 2, 3) / 2;
    const auto& c = *bezier;
    double lo = 0, hi = 1;
    for (int i = 0; i < 20; ++i) {
      const double mid = (lo + hi) / 2;
      if (BezierCoord(mid, c[0], c[2]) < q) lo = mid;
      else hi = mid;
    }
    return BezierCoord((lo + hi) / 2, c[1], c[3]);
  }
  bool Empty() const { return k.empty(); }
  bool Has(const char* p) const { auto it = k.find(p); return it != k.end() && !it->second.empty(); }
  double At(const char* p, double t, double def) const {
    auto it = k.find(p);
    if (it == k.end() || it->second.empty()) return def;
    const auto& v = it->second;
    if (t <= v.front().first) return v.front().second;
    if (t >= v.back().first) return v.back().second;
    std::size_t i = 1;
    while (v[i].first < t) ++i;
    const double q = Progress((t - v[i - 1].first) / std::max(1e-6, v[i].first - v[i - 1].first));
    return v[i - 1].second + (v[i].second - v[i - 1].second) * q;
  }
};

inline double BlendRegionFilter(double& base, const Kf& keys, const char* property,
                                double time, double fallback, double strength, bool mix) {
  const double amount = std::clamp(keys.At(property, time, fallback), 0.0, 1.0);
  if (amount > 0 || (mix && keys.Has(property))) {
    base = mix ? base + (amount - base) * strength : std::min(1.0, base + amount * strength);
  }
  return amount;
}

// Camera cuts use project time so range exports start on the correct angle.
struct CameraCut { double time; int mode; };
inline int CameraModeAt(const std::vector<CameraCut>& cuts, double time) {
  const auto next = std::upper_bound(cuts.begin(), cuts.end(), time,
    [](double t, const CameraCut& cut) { return t < cut.time; });
  return next == cuts.begin() ? 3 : (next - 1)->mode;
}

inline double VolumeAt(const std::vector<std::pair<double, double>>& points, double time) {
  if (points.empty()) return 1;
  const auto next = std::upper_bound(points.begin(), points.end(), time,
    [](double t, const auto& point) { return t < point.first; });
  const auto from = next == points.begin() ? std::pair{0.0, 1.0} : *(next - 1);
  if (next == points.end() || next->first <= from.first) return from.second;
  const auto mix = std::clamp((time - from.first) / (next->first - from.first), 0.0, 1.0);
  return from.second + (next->second - from.second) * mix;
}

struct AudioCensor {
  double start, end;
  unsigned mask;
  double level;
};
struct AudioCensorFrame { unsigned mask = 0; float tone = 0; };

inline std::vector<AudioCensorFrame> AudioCensorFrames(
    const std::vector<AudioCensor>& regions, double start, unsigned rate, std::size_t frames, unsigned audible) {
  std::vector<AudioCensorFrame> out;
  const double end = start + double(frames) / rate;
  for (const auto& r : regions) {
    if (r.end <= start || r.start >= end) continue;
    if (out.empty()) out.resize(frames);
    const auto index = [&](double time) {
      return std::size_t(std::clamp(std::ceil((time - start) * rate - 1e-8), 0.0, double(frames)));
    };
    const std::size_t first = index(r.start), last = index(r.end);
    for (std::size_t i = first; i < last; ++i) {
      auto& frame = out[i];
      frame.mask |= r.mask;
      if (r.level > 0 && (r.mask & audible)) {
        const double t = start + double(i) / rate;
        const double edge = std::clamp(std::min(t - r.start, r.end - t) / 0.005, 0.0, 1.0);
        frame.tone = std::max(frame.tone, float(r.level * edge));
      }
    }
  }
  return out;
}

struct ExportWindow {
  double start, end;
  double Duration() const { return end - start; }
  double TimelineAt(double outputTime) const { return start + outputTime; }
};

inline ExportWindow ResolveExportWindow(double duration, bool selected, double start, double end) {
  if (!selected) return {0, duration};
  return {std::clamp(start, 0.0, duration), std::clamp(end, 0.0, duration)};
}

inline double OverlayFade(double time, double duration, double fadeIn, double fadeOut) {
  double gain = 1;
  if (fadeIn > 0) gain = std::min(gain, time / fadeIn);
  if (fadeOut > 0) gain = std::min(gain, (duration - time) / fadeOut);
  return std::clamp(gain, 0.0, 1.0);
}

inline double OverlayOpacity(const Kf& keys, double time, double opacity, double fade) {
  return std::clamp(keys.At("opacity", time, opacity), 0.0, 1.0) * fade;
}

}  // namespace studio
