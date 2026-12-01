// Motion between two video frames, and what it's used for:
//  - smooth slow-mo: in-between frames (motion-compensated), so slowed clips don't stutter
//  - motion blur: smear each pixel along its motion, like a real camera shutter
// Plain C++ (no Windows APIs) so it can be tested anywhere. Frames are BGRA, 4 bytes a pixel.
#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <functional>
#include <vector>

namespace motion {

// runs f(y0, y1) over [0, n) rows, maybe on several threads
using Par = std::function<void(int n, const std::function<void(int, int)>& f)>;
inline void Serial(int n, const std::function<void(int, int)>& f) { f(0, n); }

struct Grey {
  int w = 0, h = 0;
  std::vector<uint8_t> px;
  uint8_t at(int x, int y) const { return px[size_t(std::clamp(y, 0, h - 1)) * w + std::clamp(x, 0, w - 1)]; }
};

// brightness, shrunk by `f` (box average)
inline void Shrink(const uint8_t* bgra, int pitch, int w, int h, int f, Grey& g, const Par& par) {
  g.w = std::max(1, w / f);
  g.h = std::max(1, h / f);
  g.px.resize(size_t(g.w) * g.h);
  par(g.h, [&](int y0, int y1) {
    for (int y = y0; y < y1; ++y)
      for (int x = 0; x < g.w; ++x) {
        int s = 0;
        for (int dy = 0; dy < f; ++dy) {
          const uint8_t* p = bgra + size_t(y * f + dy) * pitch + size_t(x * f) * 4;
          for (int dx = 0; dx < f; ++dx, p += 4) s += p[0] * 29 + p[1] * 150 + p[2] * 77;  // BGR luma
        }
        g.px[size_t(y) * g.w + x] = uint8_t(s / (f * f * 256));
      }
  });
}
inline void Half(const Grey& a, Grey& b) {
  b.w = std::max(1, a.w / 2);
  b.h = std::max(1, a.h / 2);
  b.px.resize(size_t(b.w) * b.h);
  for (int y = 0; y < b.h; ++y)
    for (int x = 0; x < b.w; ++x)
      b.px[size_t(y) * b.w + x] = uint8_t((a.at(2 * x, 2 * y) + a.at(2 * x + 1, 2 * y) + a.at(2 * x, 2 * y + 1) + a.at(2 * x + 1, 2 * y + 1) + 2) / 4);
}

// Motion of each block of the picture from frame A to frame B, in full-size pixels:
// what is at x in A is at x + v in B.
struct Flow {
  int bw = 0, bh = 0, bs = 0;   // blocks across / down, block size in full-size pixels
  std::vector<float> vx, vy, ok;  // ok: how well the block matched (1 good .. 0 bad)
  float maxLen = 0;
  bool Valid() const { return bw > 0; }
};

namespace detail {
inline int Sad(const Grey& A, const Grey& B, int ax, int ay, int bx, int by, int n, int limit) {
  int s = 0;
  const bool inside = bx >= 0 && by >= 0 && bx + n <= B.w && by + n <= B.h && ax + n <= A.w && ay + n <= A.h;
  for (int y = 0; y < n && s < limit; ++y) {
    if (inside) {
      const uint8_t* pa = &A.px[size_t(ay + y) * A.w + ax];
      const uint8_t* pb = &B.px[size_t(by + y) * B.w + bx];
      for (int x = 0; x < n; ++x) s += std::abs(int(pa[x]) - int(pb[x]));
    } else
      for (int x = 0; x < n; ++x) s += std::abs(int(A.at(ax + x, ay + y)) - int(B.at(bx + x, by + y)));
  }
  return s;
}
}  // namespace detail

// Two levels: a wide search on a 1/8 picture, then a fine one (with sub-pixel fit) on the 1/4 picture.
inline void Estimate(const uint8_t* A, int pa, const uint8_t* B, int pb, int w, int h, Flow& fl, const Par& par = Serial) {
  constexpr int F1 = 4, BS1 = 8, R2 = 12;  // 1/4 picture, 8px blocks there (32 full px), search +-12 px at 1/8 (+-96 full px)
  Grey a1, b1, a2, b2;
  Shrink(A, pa, w, h, F1, a1, par);
  Shrink(B, pb, w, h, F1, b1, par);
  Half(a1, a2);
  Half(b1, b2);
  fl.bs = BS1 * F1;
  fl.bw = (a1.w + BS1 - 1) / BS1;
  fl.bh = (a1.h + BS1 - 1) / BS1;
  const size_t nb = size_t(fl.bw) * fl.bh;
  std::vector<float> vx(nb), vy(nb), ok(nb);
  std::vector<char> flat(nb);
  par(fl.bh, [&](int r0, int r1) {
    for (int by = r0; by < r1; ++by)
      for (int bx = 0; bx < fl.bw; ++bx) {
        const int x1 = std::min(bx * BS1, a1.w - BS1), y1 = std::min(by * BS1, a1.h - BS1);
        const int x2 = x1 / 2, y2 = y1 / 2, n2 = BS1 / 2;
        // coarse
        int best = detail::Sad(a2, b2, x2, y2, x2, y2, n2, 1 << 30), cx = 0, cy = 0;
        const int still = best;
        for (int dy = -R2; dy <= R2; ++dy)
          for (int dx = -R2; dx <= R2; ++dx) {
            if (!dx && !dy) continue;
            const int s = detail::Sad(a2, b2, x2, y2, x2 + dx, y2 + dy, n2, best);
            if (s < best) { best = s; cx = dx; cy = dy; }
          }
        if (best * 100 >= still * 97) { cx = 0; cy = 0; }  // nearly as good standing still: it is still (HUD, sky)
        // fine
        int fx = cx * 2, fy = cy * 2;
        int fbest = detail::Sad(a1, b1, x1, y1, x1 + fx, y1 + fy, BS1, 1 << 30);
        const int sx0 = fx, sy0 = fy;
        for (int dy = -2; dy <= 2; ++dy)
          for (int dx = -2; dx <= 2; ++dx) {
            if (!dx && !dy) continue;
            const int s = detail::Sad(a1, b1, x1, y1, x1 + sx0 + dx, y1 + sy0 + dy, BS1, fbest);
            if (s < fbest) { fbest = s; fx = sx0 + dx; fy = sy0 + dy; }
          }
        // sub-pixel: fit a parabola through the neighbours
        auto sub = [&](int ex, int ey) {
          const double m = detail::Sad(a1, b1, x1, y1, x1 + fx - ex, y1 + fy - ey, BS1, 1 << 30);
          const double p = detail::Sad(a1, b1, x1, y1, x1 + fx + ex, y1 + fy + ey, BS1, 1 << 30);
          const double d = m + p - 2.0 * fbest;
          return d > 1e-6 ? std::clamp(0.5 * (m - p) / d, -0.5, 0.5) : 0.0;
        };
        const double sx = sub(1, 0), sy = sub(0, 1);
        const size_t i = size_t(by) * fl.bw + bx;
        // flat blocks (sky, walls) match anywhere: their motion is borrowed from textured neighbours below
        int sum = 0, sum2 = 0;
        for (int y = 0; y < BS1; ++y)
          for (int x = 0; x < BS1; ++x) { const int v = a1.at(x1 + x, y1 + y); sum += v; sum2 += v * v; }
        const double var = double(sum2) / (BS1 * BS1) - std::pow(double(sum) / (BS1 * BS1), 2);
        flat[i] = var < 12;
        vx[i] = float((fx + sx) * F1);
        vy[i] = float((fy + sy) * F1);
        // match quality: mean difference per pixel (0 perfect .. ~25+ poor), vs how textured the block is
        const double err = double(fbest) / (BS1 * BS1);
        ok[i] = float(std::clamp(1.0 - (err - 6.0) / 18.0, 0.0, 1.0));
      }
  });
  // second look: things move together, so each block also tries its neighbours' motion and prefers one close to
  // theirs (stops repeating patterns - fences, stripes, text - from locking onto the wrong copy)
  {
    std::vector<float> nx = vx, ny = vy;
    par(fl.bh, [&](int r0, int r1) {
      for (int by = r0; by < r1; ++by)
        for (int bx = 0; bx < fl.bw; ++bx) {
          const size_t i = size_t(by) * fl.bw + bx;
          if (flat[i]) continue;
          float xs[9], ys[9];
          int n = 0;
          for (int dy = -1; dy <= 1; ++dy)
            for (int dx = -1; dx <= 1; ++dx) {
              const int qx = bx + dx, qy = by + dy;
              if (qx < 0 || qy < 0 || qx >= fl.bw || qy >= fl.bh || flat[size_t(qy) * fl.bw + qx]) continue;
              xs[n] = vx[size_t(qy) * fl.bw + qx]; ys[n] = vy[size_t(qy) * fl.bw + qx]; ++n;
            }
          float mx[9], my[9];
          std::copy(xs, xs + n, mx); std::copy(ys, ys + n, my);
          std::nth_element(mx, mx + n / 2, mx + n); std::nth_element(my, my + n / 2, my + n);
          const float medX = mx[n / 2], medY = my[n / 2];
          const int x1 = std::min(bx * BS1, a1.w - BS1), y1 = std::min(by * BS1, a1.h - BS1);
          double bestC = 1e18;
          for (int k = 0; k < n; ++k) {
            const int cx = int(std::lround(xs[k] / F1)), cy = int(std::lround(ys[k] / F1));
            const double sad = detail::Sad(a1, b1, x1, y1, x1 + cx, y1 + cy, BS1, 1 << 30);
            const double c = sad + 2.0 * BS1 * BS1 * std::hypot(xs[k] - medX, ys[k] - medY) / F1;
            if (c < bestC) { bestC = c; nx[i] = xs[k]; ny[i] = ys[k]; }
          }
        }
    });
    vx.swap(nx);
    vy.swap(ny);
  }
  // flat blocks: take the median motion of the textured blocks nearby (or stay still if there are none)
  {
    std::vector<float> nx = vx, ny = vy;
    for (int by = 0; by < fl.bh; ++by)
      for (int bx = 0; bx < fl.bw; ++bx) {
        const size_t i = size_t(by) * fl.bw + bx;
        if (!flat[i]) continue;
        std::vector<float> xs, ys;
        for (int r = 1; r <= 4 && xs.size() < 3; ++r) {
          xs.clear(); ys.clear();
          for (int dy = -r; dy <= r; ++dy)
            for (int dx = -r; dx <= r; ++dx) {
              const int qx = bx + dx, qy = by + dy;
              if (qx < 0 || qy < 0 || qx >= fl.bw || qy >= fl.bh) continue;
              const size_t j = size_t(qy) * fl.bw + qx;
              if (!flat[j]) { xs.push_back(vx[j]); ys.push_back(vy[j]); }
            }
        }
        if (xs.empty()) { nx[i] = ny[i] = 0; continue; }
        std::nth_element(xs.begin(), xs.begin() + xs.size() / 2, xs.end());
        std::nth_element(ys.begin(), ys.begin() + ys.size() / 2, ys.end());
        nx[i] = xs[xs.size() / 2];
        ny[i] = ys[ys.size() / 2];
      }
    vx.swap(nx);
    vy.swap(ny);
  }
  // tidy: median of each 3x3 neighbourhood throws out the odd wrong block
  fl.vx.assign(nb, 0);
  fl.vy.assign(nb, 0);
  fl.ok = ok;
  fl.maxLen = 0;
  for (int by = 0; by < fl.bh; ++by)
    for (int bx = 0; bx < fl.bw; ++bx) {
      float xs[9], ys[9];
      int n = 0;
      for (int dy = -1; dy <= 1; ++dy)
        for (int dx = -1; dx <= 1; ++dx) {
          const int qx = std::clamp(bx + dx, 0, fl.bw - 1), qy = std::clamp(by + dy, 0, fl.bh - 1);
          xs[n] = vx[size_t(qy) * fl.bw + qx];
          ys[n] = vy[size_t(qy) * fl.bw + qx];
          ++n;
        }
      std::nth_element(xs, xs + 4, xs + 9);
      std::nth_element(ys, ys + 4, ys + 9);
      const size_t i = size_t(by) * fl.bw + bx;
      fl.vx[i] = xs[4];
      fl.vy[i] = ys[4];
      fl.maxLen = std::max(fl.maxLen, std::hypot(xs[4], ys[4]));
    }
}

namespace detail {
// flow at a full-size pixel (bilinear between block centres)
struct FlowAt {
  const Flow& f;
  float inv;
  explicit FlowAt(const Flow& fl) : f(fl), inv(1.f / fl.bs) {}
  void operator()(float x, float y, float& vx, float& vy, float& ok) const {
    const float gx = std::clamp(x * inv - 0.5f, 0.f, float(f.bw - 1)), gy = std::clamp(y * inv - 0.5f, 0.f, float(f.bh - 1));
    const int x0 = int(gx), y0 = int(gy), x1 = std::min(x0 + 1, f.bw - 1), y1 = std::min(y0 + 1, f.bh - 1);
    const float fx = gx - x0, fy = gy - y0;
    auto L = [&](const std::vector<float>& v) {
      const float a = v[size_t(y0) * f.bw + x0] * (1 - fx) + v[size_t(y0) * f.bw + x1] * fx;
      const float b = v[size_t(y1) * f.bw + x0] * (1 - fx) + v[size_t(y1) * f.bw + x1] * fx;
      return a * (1 - fy) + b * fy;
    };
    vx = L(f.vx);
    vy = L(f.vy);
    ok = L(f.ok);
  }
};
// bilinear BGRA sample, edges clamped
inline void Sample(const uint8_t* img, int pitch, int w, int h, float x, float y, float out[4]) {
  x = std::clamp(x, 0.f, float(w - 1));
  y = std::clamp(y, 0.f, float(h - 1));
  const int x0 = int(x), y0 = int(y), x1 = std::min(x0 + 1, w - 1), y1 = std::min(y0 + 1, h - 1);
  const float fx = x - x0, fy = y - y0;
  const uint8_t *a = img + size_t(y0) * pitch + size_t(x0) * 4, *b = img + size_t(y0) * pitch + size_t(x1) * 4;
  const uint8_t *c = img + size_t(y1) * pitch + size_t(x0) * 4, *d = img + size_t(y1) * pitch + size_t(x1) * 4;
  for (int k = 0; k < 4; ++k) out[k] = (a[k] * (1 - fx) + b[k] * fx) * (1 - fy) + (c[k] * (1 - fx) + d[k] * fx) * fy;
}
}  // namespace detail

// The picture at fraction t (0 = A, 1 = B) between two frames. Where the motion couldn't be read
// reliably it falls back to a plain cross-fade, which looks softer but never tears.
inline void Between(const uint8_t* A, int pa, const uint8_t* B, int pb, int w, int h, const Flow& fl, double t,
                    uint8_t* out, int po, const Par& par = Serial) {
  const float f = float(std::clamp(t, 0.0, 1.0));
  const float inv = 1.f / fl.bs;
  par(h, [&](int y0, int y1) {
    float a[4], b[4], ba[4], bb[4];
    for (int y = y0; y < y1; ++y) {
      uint8_t* o = out + size_t(y) * po;
      const uint8_t *ra = A + size_t(y) * pa, *rb = B + size_t(y) * pb;
      const float gy = std::clamp(y * inv - 0.5f, 0.f, float(fl.bh - 1));
      const int y0b = int(gy), y1b = std::min(y0b + 1, fl.bh - 1);
      for (int x = 0; x < w; ++x, o += 4) {
        // candidates: the motion of the 4 nearest blocks. At the edge of a moving thing they disagree;
        // the right one is the one that makes the two frames line up here.
        const float gx = std::clamp(x * inv - 0.5f, 0.f, float(fl.bw - 1));
        const int x0b = int(gx), x1b = std::min(x0b + 1, fl.bw - 1);
        const size_t c[4] = {size_t(y0b) * fl.bw + x0b, size_t(y0b) * fl.bw + x1b, size_t(y1b) * fl.bw + x0b, size_t(y1b) * fl.bw + x1b};
        float best = 1e9f, okB = 0;
        bool any = false;
        for (int k = 0; k < 4; ++k) {
          const float vx = fl.vx[c[k]], vy = fl.vy[c[k]];
          bool dup = false;
          for (int j = 0; j < k; ++j) dup |= fl.vx[c[j]] == vx && fl.vy[c[j]] == vy;
          if (dup) continue;
          detail::Sample(A, pa, w, h, x - f * vx, y - f * vy, a);
          detail::Sample(B, pb, w, h, x + (1 - f) * vx, y + (1 - f) * vy, b);
          const float d = std::abs(a[0] - b[0]) + std::abs(a[1] - b[1]) + std::abs(a[2] - b[2]);
          if (d < best) { best = d; okB = fl.ok[c[k]]; memcpy(ba, a, sizeof a); memcpy(bb, b, sizeof b); any = true; }
        }
        // trust: how well the two frames agree along the chosen motion, and how well the block matched
        const float ok = any ? std::clamp(1.f - (best - 40.f) / 80.f, 0.f, 1.f) * (0.5f + 0.5f * okB) : 0.f;
        for (int k = 0; k < 4; ++k) {
          // can't line it up (something uncovered / changed): the nearer real frame, not a double image
          const float plain = f < 0.5f ? ra[x * 4 + k] : rb[x * 4 + k];
          const float warped = ba[k] * (1 - f) + bb[k] * f;
          o[k] = uint8_t(std::clamp(warped * ok + plain * (1 - ok) + 0.5f, 0.f, 255.f));
        }
      }
    }
  });
}

// Smear each pixel along its motion. `scale` = how much of one frame's motion the shutter sees
// (0.5 = a normal 180 degree shutter; bigger for sped-up clips, which skip frames).
inline void Blur(const uint8_t* src, int ps, int w, int h, const Flow& fl, double scale, uint8_t* out, int po, const Par& par = Serial) {
  const detail::FlowAt flow(fl);
  const float s = float(scale);
  par(h, [&](int y0, int y1) {
    float px[4];
    for (int y = y0; y < y1; ++y) {
      uint8_t* o = out + size_t(y) * po;
      const uint8_t* r = src + size_t(y) * ps;
      for (int x = 0; x < w; ++x, o += 4) {
        float vx, vy, ok;
        flow(float(x), float(y), vx, vy, ok);
        vx *= s * ok;
        vy *= s * ok;
        const float len = std::sqrt(vx * vx + vy * vy);
        const int n = std::clamp(int(len / 1.5f) + 1, 1, 24);
        if (n == 1) { memcpy(o, r + size_t(x) * 4, 4); continue; }
        float acc[4] = {0, 0, 0, 0};
        for (int k = 0; k < n; ++k) {
          const float q = float(k) / (n - 1) - 0.5f;
          detail::Sample(src, ps, w, h, x + vx * q, y + vy * q, px);
          for (int c = 0; c < 4; ++c) acc[c] += px[c];
        }
        for (int c = 0; c < 4; ++c) o[c] = uint8_t(std::clamp(acc[c] / n + 0.5f, 0.f, 255.f));
      }
    }
  });
}

}  // namespace motion
