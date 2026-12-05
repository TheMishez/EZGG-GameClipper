#pragma once
#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <initializer_list>
#include <vector>

namespace DeadlockHud {
// Coordinates are relative to the game window. Use its height as the unit
// because the centered notification scales with the HUD, not the aspect ratio.
inline int CountKillBadges(const uint8_t* bgra, int stride, int width, int height, int frameHeight) {
  struct Offset { int x, y; };
  // Portraits vary by hero. The badge's red sides and lower edge
  // stay in roughly the same positions relative to the reward text.
  constexpr Offset red[] = {{-23,-8}, {23,-8}, {-23,-4}, {23,-4}, {-23,0}, {23,0},
    {-23,5}, {23,5}, {-23,10}, {23,10}, {-19,15}, {19,15},
    {-15,20}, {15,20}, {-8,25}, {8,25}, {0,25}};
  constexpr Offset mint[] = {{-14,5}, {-10,5}, {-6,5}, {-2,5}, {2,5}, {6,5}, {10,5},
    {-14,8}, {-10,8}, {-6,8}, {-2,8}, {2,8}, {6,8}, {10,8},
    {-14,11}, {-10,11}, {-6,11}, {-2,11}, {2,11}, {6,11}, {10,11}};
  const auto pixel = [&](int x, int y) { return bgra + std::ptrdiff_t(y) * stride + x * 4; };
  const auto isRed = [](const uint8_t* p) { return p[2] > 120 && p[2] > p[1] * 2.3 && p[2] > p[0] * 2; };
  const auto isMint = [](const uint8_t* p) { return p[1] > 155 && p[1] > p[2] * 1.22 && p[0] > p[2] * 1.16; };
  const double unit = frameHeight / 720.0;
  const int step = std::max(1, int(2 * unit));
  std::vector<int> scores(width);
  for (double size : {0.75, 0.88, 1.0, 1.16, 1.34, 1.55, 1.8, 2.05}) {
    const double scale = size * unit;
    const int horizontal = int(24 * scale) + 1;
    for (int y = int(9 * scale) + 1; y + int(26 * scale) + 1 < height; y += step) {
      for (int x = horizontal; x + horizontal < width; x += step) {
        if (!isRed(pixel(x + int(23 * scale), y)) && !isRed(pixel(x - int(23 * scale), y))) continue;
        int hits = 0;
        for (const auto [dx, dy] : red) hits += isRed(pixel(x + int(dx * scale), y + int(dy * scale)));
        // Dark hero variants can obscure parts of the red outline.
        if (hits < 7) continue;
        int reward = 0;
        for (const auto [dx, dy] : mint) reward += isMint(pixel(x + int(dx * scale), y + int(dy * scale)));
        if (reward >= 6) scores[x] = std::max(scores[x], hits + reward);
      }
    }
  }
  // A single badge matches at several offsets and scales. Count only
  // spatially separate reward marks in the HUD's horizontal badge strip.
  const int separation = std::max(1, int(45 * unit));
  int count = 0;
  while (count < 6) {
    const auto best = std::max_element(scores.begin(), scores.end());
    if (best == scores.end() || !*best) break;
    const int center = int(best - scores.begin());
    std::fill(scores.begin() + std::max(0, center - separation),
              scores.begin() + std::min(width, center + separation + 1), 0);
    ++count;
  }
  return count;
}

struct BadgeEdge {
  int Update(int count) {
    // Confirm an increase for two samples and a decrease for four. A brief
    // overlap or occlusion should not count an existing badge twice.
    if (count > confirmed) {
      misses = 0;
      const int stable = std::min(previous, count);
      previous = count;
      if (stable > confirmed) {
        const int added = stable - confirmed;
        confirmed = stable;
        return added;
      }
    } else {
      previous = count;
      if (count == confirmed) misses = 0;
      else if (++misses >= 4) { confirmed = count; misses = 0; }
    }
    return 0;
  }
 private:
  int confirmed = 0, previous = 0, misses = 0;
};
}
