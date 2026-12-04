#pragma once

#include <algorithm>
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
    double q = (t - v[i - 1].first) / std::max(1e-6, v[i].first - v[i - 1].first);
    if (!linear) q = q < 0.5 ? 4 * q * q * q : 1 - std::pow(-2 * q + 2, 3) / 2;  // same ease as the Studio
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
