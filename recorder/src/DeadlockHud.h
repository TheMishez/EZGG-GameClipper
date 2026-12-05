#pragma once
#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <initializer_list>

namespace DeadlockHud {
// Coordinates are relative to the game window. Use its height as the unit
// because the centered notification scales with the HUD, not the aspect ratio.
inline bool HasKillBadge(const uint8_t* bgra, int stride, int width, int height, int frameHeight) {
  struct Offset { int x, y; };
  constexpr Offset red[] = {{-8,-34}, {-12,-26}, {-4,-26}, {-12,-16}, {12,-16},
    {-20,-8}, {20,-8}, {-20,0}, {20,0}, {-20,8}, {20,8},
    {-12,16}, {12,16}, {-8,24}, {8,24}, {0,25}};
  constexpr Offset mint[] = {{-14,5}, {-10,5}, {-6,5}, {-2,5}, {2,5}, {6,5}, {10,5},
    {-14,8}, {-10,8}, {-6,8}, {-2,8}, {2,8}, {6,8}, {10,8},
    {-14,11}, {-10,11}, {-6,11}, {-2,11}, {2,11}, {6,11}, {10,11}};
  const auto pixel = [&](int x, int y) { return bgra + std::ptrdiff_t(y) * stride + x * 4; };
  const auto isRed = [](const uint8_t* p) { return p[2] > 120 && p[2] > p[1] * 2.3 && p[2] > p[0] * 2; };
  const auto isMint = [](const uint8_t* p) { return p[1] > 155 && p[1] > p[2] * 1.22 && p[0] > p[2] * 1.16; };
  const double unit = frameHeight / 720.0;
  const int step = std::max(1, int(2 * unit));
  for (double size : {0.75, 0.88, 1.0, 1.16, 1.34, 1.55, 1.8, 2.05}) {
    const double scale = size * unit;
    const int horizontal = int(21 * scale) + 1;
    for (int y = int(35 * scale) + 1; y + int(26 * scale) + 1 < height; y += step) {
      for (int x = horizontal; x + horizontal < width; x += step) {
        if (!isRed(pixel(x + int(20 * scale), y)) || !isRed(pixel(x - int(20 * scale), y))) continue;
        int hits = 0;
        for (const auto [dx, dy] : red) hits += isRed(pixel(x + int(dx * scale), y + int(dy * scale)));
        if (hits < 13) continue;
        hits = 0;
        for (const auto [dx, dy] : mint) hits += isMint(pixel(x + int(dx * scale), y + int(dy * scale)));
        if (hits >= 6) return true;
      }
    }
  }
  return false;
}

struct BadgeEdge {
  bool Update(bool visible) {
    if (visible) {
      misses = 0;
      if (!latched && ++hits >= 2) { latched = true; return true; }
    } else {
      hits = 0;
      if (latched && ++misses >= 4) { latched = false; misses = 0; }
    }
    return false;
  }
 private:
  int hits = 0, misses = 0;
  bool latched = false;
};
}
