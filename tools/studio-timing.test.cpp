#include "StudioTiming.h"
#include "StudioLimiter.h"

#include <iostream>

int main() {
  studio::Limiter limiter(0.8, 48000);
  if (std::abs(limiter.Gain(1.6) - 0.5) > 1e-9 || limiter.Gain(0.3) <= 0.5 ||
      studio::Limiter(0, 48000).Gain(1.6) != 1) {
    std::cerr << "Master limiter did not enforce its ceiling and release smoothly\n";
    return 1;
  }
  const auto full = studio::ResolveExportWindow(20, false, 6, 25);
  const auto range = studio::ResolveExportWindow(20, true, 6, 25);
  if (full.Duration() != 20 || full.TimelineAt(0) != 0 ||
      range.Duration() != 14 || range.TimelineAt(0) != 6 || range.TimelineAt(2) != 8) {
    std::cerr << "Selected export window did not preserve the project clock\n";
    return 1;
  }
  studio::Kf region;
  region.linear = true;
  region.k["glitch"] = {{0, 1}, {2, 0}};
  double glitch = 0.8;
  studio::BlendRegionFilter(glitch, region, "glitch", 2, 0, 0.5, true);
  if (std::abs(glitch - 0.4) > 1e-9) {
    std::cerr << "Mix did not animate a filter down to zero\n";
    return 1;
  }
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
  webcam.linear = false;
  webcam.bezier = std::array<double, 4>{0.42, 0, 0.58, 1};
  if (std::abs(webcam.At("opacity", 1, 0) - 0.1291619) > 1e-6 ||
      webcam.At("opacity", -1, 0) != 0 || webcam.At("opacity", 5, 0) != 1) {
    std::cerr << "Custom easing differed from Studio preview or changed an endpoint\n";
    return 1;
  }
  const std::vector<studio::CameraCut> cuts = {{1, 1}, {4, 2}, {7, 3}};
  if (studio::CameraModeAt(cuts, 0) != 3 || studio::CameraModeAt(cuts, 1) != 1 ||
      studio::CameraModeAt(cuts, range.TimelineAt(0)) != 2 || studio::CameraModeAt(cuts, 7) != 3) {
    std::cerr << "Camera cuts did not respect project time and selected-range offsets\n";
    return 1;
  }
  const std::vector<studio::AudioCensor> censors = {{4, 6.2, 2, 0.18}, {6.1, 6.3, 4, 0}};
  const auto frames = studio::AudioCensorFrames(censors, range.TimelineAt(0), 1000, 400, 15);
  if (frames[0].mask != 2 || frames[100].mask != 6 || frames[200].mask != 4 ||
      frames[300].mask != 0 || std::abs(frames[120].tone - 0.18) > 1e-6 || frames[201].tone != 0) {
    std::cerr << "Audio censors did not isolate the buses at selected-range sample boundaries\n";
    return 1;
  }
  const auto mutedMic = studio::AudioCensorFrames(censors, 6, 1000, 400, 13);
  if (mutedMic[120].mask != 6 || mutedMic[120].tone != 0) {
    std::cerr << "A muted mic still produced a bleep\n";
    return 1;
  }
  const std::vector<std::pair<double, double>> volume = {{2, 0.5}, {8, 2}};
  if (studio::VolumeAt({}, 2) != 1 || studio::VolumeAt(volume, 1) != 0.75 ||
      studio::VolumeAt(volume, range.TimelineAt(0)) != 1.5 || studio::VolumeAt(volume, 10) != 2) {
    std::cerr << "Track automation did not interpolate in project time\n";
    return 1;
  }
  return 0;
}
