#pragma once

#include <algorithm>
#include <cmath>

namespace studio {

// Linked stereo peak limiter. The preview worklet uses the same instantaneous
// attack and 80 ms release. Ceiling and peak use the same units.
class Limiter {
 public:
  Limiter(double ceiling, double sampleRate)
      : ceiling_(ceiling), release_(1 - std::exp(-1 / (sampleRate * 0.08))) {}

  double Gain(double peak) {
    if (ceiling_ <= 0) return 1;
    const double target = peak > ceiling_ ? ceiling_ / peak : 1;
    gain_ = std::min(target, gain_ + (1 - gain_) * release_);
    return gain_;
  }

 private:
  double ceiling_, release_, gain_ = 1;
};

}  // namespace studio
