// Mic clean-up: removes steady background noise (fans, PC hum, mains buzz, hiss) and quiets the gaps between
// words (keyboard / mouse clicks there). Streams: push stereo samples in, get cleaned ones out in the same order
// (Latency() samples later). Plain C++ so it can be tested anywhere.
//
// How: short-time FFT (1024 / 75% overlap). The noise level of every frequency is learned on the fly as the
// quietest the mic has been there over the last ~1.5 s (minimum statistics), then each frequency is turned down
// by how much of it is noise (Wiener gain with decision-directed smoothing, which avoids "musical" warbling).
// A voice detector on the speech band closes a soft gate when nobody is talking.
#pragma once
#include <algorithm>
#include <cmath>
#include <complex>
#include <cstdint>
#include <vector>

class Denoise {
 public:
  // strength 0..1: 0.35 light, 0.6 normal, 1 strong
  Denoise(int rate, double strength) : rate_(rate) {
    s_ = std::clamp(strength, 0.0, 1.0);
    n_ = rate > 30000 ? 1024 : 512;
    hop_ = n_ / 4;
    bins_ = n_ / 2 + 1;
    win_.resize(n_);
    for (int i = 0; i < n_; ++i) win_[i] = float(0.5 - 0.5 * std::cos(2 * kPi * i / n_));
    for (auto* c : {&inL_, &inR_}) c->assign(n_, 0.f);
    for (auto* c : {&olaL_, &olaR_}) c->assign(n_ + hop_, 0.f);
    pSm_.assign(bins_, 0.f);
    noise_.assign(bins_, 0.f);
    gPrev_.assign(bins_, 1.f);
    pPrev_.assign(bins_, 0.f);
    sub_.assign(kSubs, std::vector<float>(bins_, 1e30f));
    subMin_.assign(bins_, 1e30f);
    floor_ = float(std::pow(10.0, -(8 + 22 * s_) / 20));        // most a noise-only frequency is turned down: 8..30 dB
    gateFloor_ = float(std::pow(10.0, -(4 + 20 * s_) / 20));    // gaps between words: 4..24 dB quieter
    over_ = float(1.0 + 1.2 * s_);                               // a bit of over-subtraction when stronger
    framesPerSub_ = std::max(4, int(1.5 * rate / hop_ / kSubs));
    hpBin_ = int(75.0 * n_ / rate);                               // rumble below ~75 Hz goes
    v0_ = std::max(1, int(250.0 * n_ / rate));                    // speech band for the voice detector
    v1_ = std::min(bins_ - 1, int(4000.0 * n_ / rate));
    fill_ = n_ - hop_;  // start as if a frame's worth of silence came before
  }
  int Latency() const { return n_ - hop_ + kLook * hop_; }  // output sample i is input sample i - Latency()

  // one stereo sample in; any cleaned samples that are ready are appended to out (interleaved L R)
  void Push(float l, float r, std::vector<float>& out) {
    inL_[fill_] = l;
    inR_[fill_] = r;
    if (++fill_ < n_) return;
    Frame(out);
    std::copy(inL_.begin() + hop_, inL_.end(), inL_.begin());
    std::copy(inR_.begin() + hop_, inR_.end(), inR_.begin());
    fill_ = n_ - hop_;
  }
  // end of the sound: let the last samples out
  void Flush(std::vector<float>& out) {
    for (int i = 0, e = Latency() + hop_; i < e; ++i) Push(0, 0, out);
  }

 private:
  static constexpr double kPi = 3.14159265358979323846;
  static constexpr int kSubs = 6;
  static constexpr int kLook = 10, kRun = 9;  // look-ahead frames, frames of steady sound that count as voice
  using C = std::complex<float>;

  static void Fft(std::vector<C>& a, bool inv) {
    const size_t n = a.size();
    for (size_t i = 1, j = 0; i < n; ++i) {
      size_t bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) std::swap(a[i], a[j]);
    }
    for (size_t len = 2; len <= n; len <<= 1) {
      const double ang = 2 * kPi / double(len) * (inv ? 1 : -1);
      const C wl(float(std::cos(ang)), float(std::sin(ang)));
      for (size_t i = 0; i < n; i += len) {
        C w(1, 0);
        for (size_t k = 0; k < len / 2; ++k) {
          const C u = a[i + k], v = a[i + k + len / 2] * w;
          a[i + k] = u + v;
          a[i + k + len / 2] = u - v;
          w *= wl;
        }
      }
    }
    if (inv) for (auto& x : a) x /= float(n);
  }

  void Frame(std::vector<float>& out) {
    // left + right together in one complex FFT (L real, R imaginary), split afterwards
    std::vector<C> z(n_);
    for (int i = 0; i < n_; ++i) z[i] = C(inL_[i] * win_[i], inR_[i] * win_[i]);
    Fft(z, false);
    std::vector<C> L(bins_), R(bins_);
    std::vector<float> P(bins_);
    for (int k = 0; k < bins_; ++k) {
      const C a = z[k], b = std::conj(z[(n_ - k) % n_]);
      L[k] = (a + b) * 0.5f;
      R[k] = (a - b) * C(0, -0.5f);
      P[k] = 0.5f * (std::norm(L[k]) + std::norm(R[k]));
    }
    // learn the noise: smoothed power, minimum over the last few sub-windows
    // (the first few frames still hold the silent padding from before the sound: don't learn from those)
    const int pad = n_ / hop_;
    for (int k = 0; k < bins_; ++k) {
      pSm_[k] = frames_ > pad ? 0.85f * pSm_[k] + 0.15f * P[k] : P[k];
      if (frames_ >= pad) subMin_[k] = std::min(subMin_[k], pSm_[k]);
    }
    if (++subCount_ >= framesPerSub_) {
      sub_[subIdx_] = subMin_;
      subIdx_ = (subIdx_ + 1) % kSubs;
      subCount_ = 0;
      std::fill(subMin_.begin(), subMin_.end(), 1e30f);
    }
    for (int k = 0; k < bins_; ++k) {
      float m = subMin_[k];
      for (const auto& sw : sub_) m = std::min(m, sw[k]);
      // the minimum sits below the average noise: lift it (~1.5x); at the very start use what we have
      const float est = 1.6f * m;
      noise_[k] = frames_ < pad + 2 ? std::max(noise_[k], 0.7f * P[k]) : est;
    }
    // a lone frequency read too low (common while still learning) leaves a whistle: lift it toward its neighbours
    {
      std::vector<float> sm(bins_);
      for (int k = 0; k < bins_; ++k) {
        float a = 0; int c = 0;
        for (int j = std::max(0, k - 3); j <= std::min(bins_ - 1, k + 3); ++j) { a += noise_[j]; ++c; }
        sm[k] = std::max(noise_[k], 0.7f * a / c);
      }
      noise_.swap(sm);
    }
    ++frames_;
    // voice detector: speech-band power vs speech-band noise
    double sp = 0, sn = 0;
    for (int k = v0_; k <= v1_; ++k) { sp += P[k]; sn += noise_[k]; }
    const double snrDb = 10 * std::log10((sp + 1e-9) / (sn + 1e-9));
    // only sound that lasts like speech counts as voice (a key click is over in ~12 ms): a run of loud frames
    // ~45 ms long, judged with ~55 ms of look-ahead so the start of a word still gets through
    const int t = frames_;
    ring(conf_, t) = 0;
    if (snrDb > 6.0) {
      // (opens a few frames before the loud run starts, so soft word beginnings aren't clipped)
      if (++run_ >= kRun) for (int j = std::max(0, t - std::min(run_ + 3, kLook)); j <= t; ++j) ring(conf_, j) = 1;
    } else run_ = 0;
    // Wiener gain per frequency (decision-directed a-priori SNR)
    std::vector<float> G(bins_);
    for (int k = 0; k < bins_; ++k) {
      const float N = std::max(noise_[k] * over_, 1e-6f);
      const float post = P[k] / N;
      const float prio = 0.96f * gPrev_[k] * gPrev_[k] * pPrev_[k] / N + 0.04f * std::max(post - 1.f, 0.f);
      G[k] = prio / (1 + prio);
    }
    // smooth across neighbouring frequencies (less warble), then apply the floor and the rumble cut
    for (int k = 0; k < bins_; ++k) {
      const float a = G[std::max(0, k - 1)], b = G[k], c = G[std::min(bins_ - 1, k + 1)];
      float g = 0.25f * a + 0.5f * b + 0.25f * c;
      g = std::max(g, floor_);
      if (k <= hpBin_) g *= float(k) / float(hpBin_ + 1);
      gPrev_[k] = b;
      pPrev_[k] = P[k];
      L[k] *= g;
      R[k] *= g;
    }
    // look-ahead: this frame waits kLook frames; the one leaving now gets its gate from what came after it
    specL_[t % (kLook + 1)] = L;
    specR_[t % (kLook + 1)] = R;
    // when nobody's talking, nothing may stick out above the background: caps clicks and bumps per frequency
    auto& cap = cap_[t % (kLook + 1)];
    cap.resize(bins_);
    for (int k = 0; k < bins_; ++k) cap[k] = std::min(1.f, std::sqrt(noise_[k] / std::max(P[k], 1e-9f)));
    const int u = t - kLook;
    if (u < 1) { EmitSilence(out); return; }  // (frames count from 1)
    if (ring(conf_, u)) hold_ = int(0.12 * rate_ / hop_);
    const float target = ring(conf_, u) || hold_-- > 0 ? 1.f : gateFloor_;
    const float sec = float(hop_) / rate_;
    gate_ += (target - gate_) * (target > gate_ ? std::min(1.f, sec / 0.008f) : std::min(1.f, sec / 0.15f));
    L = specL_[u % (kLook + 1)];
    R = specR_[u % (kLook + 1)];
    const auto& cu = cap_[u % (kLook + 1)];
    const float closed = std::clamp((1.f - gate_) / std::max(1e-3f, 1.f - gateFloor_), 0.f, 1.f);  // 0 talking .. 1 gap
    for (int k = 0; k < bins_; ++k) {
      const float g = gate_ * (1.f - closed + closed * cu[k]);
      L[k] *= g; R[k] *= g;
    }
    // back to sound (rebuild the full spectrum from the two halves), overlap-add
    for (int k = 0; k < n_; ++k) {
      const int m = k < bins_ ? k : n_ - k;
      const C l = k < bins_ ? L[m] : std::conj(L[m]);
      const C r = k < bins_ ? R[m] : std::conj(R[m]);
      z[k] = l + C(0, 1) * r;
    }
    Fft(z, true);
    const float norm = 1.f / 1.5f;  // Hann x Hann at 75% overlap adds up to 1.5
    for (int i = 0; i < n_; ++i) {
      olaL_[i] += z[i].real() * win_[i] * norm;
      olaR_[i] += z[i].imag() * win_[i] * norm;
    }
    Emit(out);
  }
  void EmitSilence(std::vector<float>& out) {
    // nothing has left the look-ahead yet: keep the timeline moving with silence
    for (int i = 0; i < hop_; ++i) { out.push_back(0); out.push_back(0); }
  }
  void Emit(std::vector<float>& out) {
    for (int i = 0; i < hop_; ++i) { out.push_back(olaL_[i]); out.push_back(olaR_[i]); }
    std::copy(olaL_.begin() + hop_, olaL_.end(), olaL_.begin());
    std::copy(olaR_.begin() + hop_, olaR_.end(), olaR_.begin());
    std::fill(olaL_.end() - hop_, olaL_.end(), 0.f);
    std::fill(olaR_.end() - hop_, olaR_.end(), 0.f);
  }

  int rate_, n_, hop_, bins_, fill_;
  double s_;
  std::vector<float> win_, inL_, inR_, olaL_, olaR_, pSm_, noise_, gPrev_, pPrev_, subMin_;
  std::vector<std::vector<float>> sub_;
  std::vector<std::vector<C>> specL_ = std::vector<std::vector<C>>(kLook + 1), specR_ = std::vector<std::vector<C>>(kLook + 1);
  std::vector<char> conf_ = std::vector<char>(64);
  std::vector<std::vector<float>> cap_ = std::vector<std::vector<float>>(kLook + 1);
  char& ring(std::vector<char>& v, int i) { return v[size_t(i) % v.size()]; }
  int run_ = 0;
  int subIdx_ = 0, subCount_ = 0, framesPerSub_ = 16, frames_ = 0, hpBin_ = 1, v0_ = 1, v1_ = 2, hold_ = 0;
  float floor_ = 0.1f, gateFloor_ = 0.3f, over_ = 1.f, gate_ = 1.f;
};
