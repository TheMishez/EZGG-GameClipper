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
  // Solid colors do not contain both the badge and its reward amount.
  constexpr int w = 160, h = 170;
  std::array<uint8_t, w * h * 4> pixels{};
  for (int i = 2; i < int(pixels.size()); i += 4) pixels[i] = 255;
  if (DeadlockHud::HasKillBadge(pixels.data(), w * 4, w, h, 720)) {
    std::fprintf(stderr, "Solid red frame detected as a kill\n");
    return 1;
  }
}
