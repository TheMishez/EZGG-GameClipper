#include "DeadlockHud.h"

#include <array>
#include <cstdio>
#include <iterator>

int main() {
  // One clip per badge, including brief misses during animation.
  constexpr bool samples[] = {false, true, false, true, true, true, false, false, true,
                               false, false, false, false, true, true, true};
  DeadlockHud::BadgeEdge edge;
  for (int i = 0; i < int(std::size(samples)); ++i) {
    if (edge.Update(samples[i]) != (i == 4 || i == 14)) {
      std::fprintf(stderr, "Unexpected Deadlock kill edge at sample %d\n", i);
      return 1;
    }
  }
  // Two new badges can arrive while the first badge is still visible.
  constexpr int counts[] = {0, 1, 1, 3, 3, 2, 3, 2, 2, 1, 1, 1};
  constexpr int added[] = {0, 0, 1, 0, 2, 0, 0, 0, 0, 0, 0, 0};
  DeadlockHud::BadgeEdge stack;
  for (int i = 0; i < int(std::size(counts)); ++i) {
    if (stack.Update(counts[i]) != added[i]) {
      std::fprintf(stderr, "Unexpected stacked badge count at sample %d\n", i);
      return 1;
    }
  }
  // Solid colors do not contain both the badge and its reward amount.
  constexpr int w = 160, h = 170;
  std::array<uint8_t, w * h * 4> pixels{};
  for (int i = 2; i < int(pixels.size()); i += 4) pixels[i] = 255;
  if (DeadlockHud::CountKillBadges(pixels.data(), w * 4, w, h, 720)) {
    std::fprintf(stderr, "Solid red frame detected as a kill\n");
    return 1;
  }
}
