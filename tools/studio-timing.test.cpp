#include "StudioTiming.h"

#include <iostream>

int main() {
  studio::Kf webcam;
  webcam.k["opacity"] = {{0, 0}, {4, 1}};

  // The export stops the overlay after six seconds. Its authored eight-second
  // fade envelope must still be used for the frames we actually export.
  const double unclippedFade = studio::OverlayFade(5.5, 8, 0, 4);
  if (unclippedFade != 0.625 || studio::OverlayOpacity(webcam, 5.5, 0, unclippedFade) != 0.625) {
    std::cerr << "Clipped overlay lost opacity or faded early\n";
    return 1;
  }
  if (studio::OverlayOpacity(webcam, 1, 0, 1) != 0.0625) {
    std::cerr << "Smooth opacity keyframe was not applied over a transparent base\n";
    return 1;
  }
  webcam.linear = true;
  if (studio::OverlayOpacity(webcam, 1, 0, 0.5) != 0.125) {
    std::cerr << "Linear opacity keyframe did not combine with the fade envelope\n";
    return 1;
  }
  return 0;
}
