// Some hardware H.264 encoders report a sequence header (SPS) at start-up that doesn't match the frames they
// then produce (seen: header says picture-order type 2, frames are written with type 0). Players then can't
// decode a single frame. This checks a header against the first frames by reading their slice headers, and
// if they don't fit, finds the frame-numbering settings that do and rewrites the SPS.
// Plain C++ (no Windows APIs) so it can be tested anywhere.
#pragma once
#include <algorithm>
#include <cstdint>
#include <cstring>
#include <optional>
#include <string>
#include <vector>

namespace h264fix {

using Bytes = std::vector<uint8_t>;

inline Bytes Unescape(const uint8_t* p, size_t n) {  // NAL payload -> RBSP (drop emulation-prevention 03s)
  Bytes r;
  r.reserve(n);
  int z = 0;
  for (size_t i = 0; i < n; ++i) {
    if (z >= 2 && p[i] == 3) { z = 0; continue; }
    r.push_back(p[i]);
    z = p[i] == 0 ? z + 1 : 0;
  }
  return r;
}
inline Bytes Escape(const Bytes& r) {
  Bytes o;
  int z = 0;
  for (uint8_t x : r) {
    if (z >= 2 && x <= 3) { o.push_back(3); z = 0; }
    o.push_back(x);
    z = x == 0 ? z + 1 : 0;
  }
  return o;
}

struct BR {
  const Bytes& d;
  size_t pos = 0;
  bool bad = false;
  explicit BR(const Bytes& b, size_t start = 0) : d(b), pos(start) {}
  uint32_t u(int n) {
    uint32_t v = 0;
    for (int i = 0; i < n; ++i) {
      if (pos >= d.size() * 8) { bad = true; return 0; }
      v = (v << 1) | ((d[pos / 8] >> (7 - pos % 8)) & 1);
      ++pos;
    }
    return v;
  }
  uint32_t ue() {
    int z = 0;
    while (u(1) == 0 && !bad) if (++z > 31) { bad = true; return 0; }
    return z ? ((1u << z) - 1 + u(z)) : 0;
  }
  int32_t se() { const uint32_t k = ue(); return (k & 1) ? int32_t((k + 1) / 2) : -int32_t(k / 2); }
};
struct BW {
  std::vector<uint8_t> bits;
  void u(int n, uint32_t v) { for (int i = n - 1; i >= 0; --i) bits.push_back((v >> i) & 1); }
  void ue(uint32_t v) { ++v; int n = 0; for (uint32_t t = v; t; t >>= 1) ++n; u(n - 1, 0); u(n, v); }
  void copy(BR& r, size_t from, size_t to) { for (size_t i = from; i < to; ++i) bits.push_back((r.d[i / 8] >> (7 - i % 8)) & 1); }
  Bytes bytes() {  // with the stop bit + padding
    bits.push_back(1);
    while (bits.size() % 8) bits.push_back(0);
    Bytes o(bits.size() / 8);
    for (size_t i = 0; i < bits.size(); ++i) o[i / 8] |= uint8_t(bits[i] << (7 - i % 8));
    return o;
  }
};

// what the slice headers depend on
struct Params {
  int fnBits = 4, pocType = 0, lsbBits = 4;  // frame_num bits, picture order count type, its lsb bits (type 0)
  bool deltaAlwaysZero = false;               // (type 1, rare)
  bool frameMbsOnly = true;
};
struct Sps {
  Params p;
  size_t fnFieldStart = 0, pocFieldEnd = 0, stopBit = 0;  // bit positions in the RBSP (byte 0 = NAL header)
  Bytes rbsp;
};
struct Pps {
  bool cabac = false, bottomPoc = false, weighted = false, deblockCtl = false, redundant = false;
  int bipred = 0, initQp = 26, l0 = 1, l1 = 1;
};

inline std::optional<Sps> ParseSps(const uint8_t* nal, size_t n) {
  Sps s;
  s.rbsp = Unescape(nal, n);
  BR r(s.rbsp, 8);
  const int profile = r.u(8);
  r.u(16);  // constraint flags + level
  r.ue();   // sps id
  if (profile == 100 || profile == 110 || profile == 122 || profile == 244 || profile == 44 || profile == 83 ||
      profile == 86 || profile == 118 || profile == 128 || profile == 138 || profile == 139 || profile == 134) {
    const int chroma = r.ue();
    if (chroma == 3) r.u(1);
    r.ue(); r.ue(); r.u(1);
    if (r.u(1)) return std::nullopt;  // scaling matrices: not handled (never seen from these encoders)
  }
  s.fnFieldStart = r.pos;
  s.p.fnBits = int(r.ue()) + 4;
  s.p.pocType = int(r.ue());
  if (s.p.pocType == 0) s.p.lsbBits = int(r.ue()) + 4;
  else if (s.p.pocType == 1) return std::nullopt;  // rare, leave alone
  s.pocFieldEnd = r.pos;
  r.ue();  // max refs
  r.u(1);
  r.ue(); r.ue();
  s.p.frameMbsOnly = r.u(1);
  if (r.bad) return std::nullopt;
  // the RBSP ends with the stop bit: find it (last 1 bit)
  size_t last = s.rbsp.size() * 8;
  while (last > 0 && !((s.rbsp[(last - 1) / 8] >> (7 - (last - 1) % 8)) & 1)) --last;
  if (!last) return std::nullopt;
  s.stopBit = last - 1;
  return s;
}
inline std::optional<Pps> ParsePps(const uint8_t* nal, size_t n) {
  Bytes rb = Unescape(nal, n);
  BR r(rb, 8);
  Pps p;
  r.ue(); r.ue();
  p.cabac = r.u(1);
  p.bottomPoc = r.u(1);
  if (r.ue() != 0) return std::nullopt;  // slice groups: not handled
  p.l0 = int(r.ue()) + 1;
  p.l1 = int(r.ue()) + 1;
  p.weighted = r.u(1);
  p.bipred = int(r.u(2));
  p.initQp = 26 + r.se();
  r.se(); r.se();
  p.deblockCtl = r.u(1);
  r.u(1);
  p.redundant = r.u(1);
  if (r.bad) return std::nullopt;
  return p;
}

// SPS with other frame-numbering settings, everything else copied bit for bit
inline Bytes RewriteSps(const Sps& s, const Params& np) {
  BR r(s.rbsp);
  BW w;
  w.copy(r, 0, s.fnFieldStart);
  w.ue(uint32_t(np.fnBits - 4));
  w.ue(uint32_t(np.pocType));
  if (np.pocType == 0) w.ue(uint32_t(np.lsbBits - 4));
  w.copy(r, s.pocFieldEnd, s.stopBit);
  return Escape(w.bytes());
}

// How many of the frames' slice headers don't make sense with these settings (0 = all fit).
// frames: NAL payloads of slices (type 1 / 5), in decode order.
inline int Misfits(const std::vector<std::pair<const uint8_t*, size_t>>& frames, const Params& sp, const Pps& pp) {
  int bad = 0;
  int64_t prevFn = -1, prevPoc = -1;
  for (auto [p, n] : frames) {
    Bytes rb = Unescape(p, std::min<size_t>(n, 64));  // the header is in the first few bytes
    BR r(rb, 0);
    r.u(1);
    const int refIdc = int(r.u(2)), type = int(r.u(5));
    const bool idr = type == 5;
    bool ok = true;
    r.ue();  // first mb
    const uint32_t st = r.ue();
    ok &= st <= 9;
    const int sliceType = int(st % 5);  // 0 P, 1 B, 2 I
    ok &= r.ue() <= 255;
    const int64_t fn = r.u(sp.fnBits);
    if (!sp.frameMbsOnly && r.u(1)) r.u(1);
    if (idr) { ok &= fn == 0; r.ue(); }
    int64_t poc = -1;
    if (sp.pocType == 0) {
      poc = r.u(sp.lsbBits);
      if (pp.bottomPoc) r.se();
    }
    if (pp.redundant) r.ue();
    if (sliceType == 1) r.u(1);
    int nl0 = pp.l0, nl1 = pp.l1;
    if (sliceType == 0 || sliceType == 1) {
      if (r.u(1)) { nl0 = int(r.ue()) + 1; ok &= nl0 <= 32; if (sliceType == 1) { nl1 = int(r.ue()) + 1; ok &= nl1 <= 32; } }
      for (int l = 0; l < (sliceType == 1 ? 2 : 1); ++l)
        if (r.u(1))
          for (int k = 0;; ++k) {
            const uint32_t op = r.ue();
            if (op == 3) break;
            if (op > 3 || k > 32) { ok = false; break; }
            r.ue();
          }
    }
    if ((pp.weighted && sliceType == 0) || (pp.bipred == 1 && sliceType == 1)) {  // weight table (4:2:0)
      ok &= r.ue() <= 7;
      ok &= r.ue() <= 7;
      for (int l = 0; l < (sliceType == 1 ? 2 : 1) && ok; ++l)
        for (int i = 0; i < std::min(l ? nl1 : nl0, 32); ++i) {
          if (r.u(1)) { r.se(); r.se(); }
          if (r.u(1)) { r.se(); r.se(); r.se(); r.se(); }
        }
    }
    if (refIdc) {
      if (idr) { r.u(1); r.u(1); }
      else if (r.u(1))
        for (int k = 0;; ++k) {
          const uint32_t op = r.ue();
          if (op == 0) break;
          if (op > 6 || k > 32) { ok = false; break; }
          if (op == 1 || op == 3) r.ue();
          if (op == 2) r.ue();
          if (op == 3 || op == 6) r.ue();
          if (op == 4) r.ue();
        }
    }
    if (pp.cabac && sliceType != 2) ok &= r.ue() <= 2;
    const int qp = pp.initQp + r.se();
    ok &= qp >= 0 && qp <= 51;
    if (pp.deblockCtl) {
      const uint32_t dis = r.ue();
      ok &= dis <= 2;
      if (dis != 1) { const int a = r.se(), b = r.se(); ok &= a >= -6 && a <= 6 && b >= -6 && b <= 6; }
    }
    ok &= !r.bad;
    // numbering must run on: frame_num +1 after a reference frame, picture order steps forward
    if (!idr && prevFn >= 0) ok &= fn == prevFn || fn == (prevFn + 1) % (1 << sp.fnBits);
    if (sp.pocType == 0 && !idr && prevPoc >= 0) ok &= poc != prevPoc;
    prevFn = refIdc ? fn : prevFn;
    if (idr) prevFn = 0;
    prevPoc = poc;
    bad += !ok;
  }
  return bad;
}

// Annex-B (00 00 01 / 00 00 00 01) or 4-byte length prefixed -> NAL payloads
inline void SplitNals(const uint8_t* d, size_t n, bool lengthPrefixed, std::vector<std::pair<const uint8_t*, size_t>>& out) {
  if (lengthPrefixed) {
    size_t q = 0;
    while (q + 4 <= n) {
      const size_t L = (size_t(d[q]) << 24) | (size_t(d[q + 1]) << 16) | (size_t(d[q + 2]) << 8) | d[q + 3];
      if (!L || q + 4 + L > n) break;
      out.push_back({d + q + 4, L});
      q += 4 + L;
    }
    return;
  }
  std::vector<size_t> st;  // payload starts
  std::vector<size_t> sc;  // start code positions
  for (size_t i = 0; i + 3 <= n;) {
    if (d[i] == 0 && d[i + 1] == 0 && d[i + 2] == 1) { sc.push_back(i > 0 && d[i - 1] == 0 ? i - 1 : i); st.push_back(i + 3); i += 3; }
    else ++i;
  }
  for (size_t k = 0; k < st.size(); ++k) {
    size_t e = k + 1 < st.size() ? sc[k + 1] : n;
    if (e > st[k]) out.push_back({d + st[k], e - st[k]});
  }
}

// This webcam encoder configuration was verified against a corrupt 1080p60
// recording. The generic slice checks accept both widths, so require the
// exact parameter sets and a full wrap of the five-bit picture order counter.
inline std::optional<Bytes> FixWebcamPocWidth(
    const uint8_t* spsNal, size_t spsLen, const uint8_t* ppsNal, size_t ppsLen,
    const std::vector<std::pair<const uint8_t*, size_t>>& frames) {
  constexpr uint8_t affectedSps[] = {
    0x67, 0x64, 0x04, 0x2a, 0xac, 0xe5, 0x01, 0xe0, 0x08, 0x9f, 0x97, 0xff,
    0x00, 0x01, 0x00, 0x01, 0x42, 0x02, 0x03, 0xfe, 0x80, 0x00, 0x00, 0x03,
    0x00, 0x80, 0x00, 0x00, 0x3c, 0x47, 0x84, 0x42, 0x32, 0xc0,
  };
  constexpr uint8_t affectedPps[] = {0x68, 0xee, 0x3c, 0xb0};
  constexpr size_t framesToCheck = 17;
  if (spsLen != sizeof(affectedSps) || ppsLen != sizeof(affectedPps) ||
      memcmp(spsNal, affectedSps, spsLen) || memcmp(ppsNal, affectedPps, ppsLen) ||
      frames.size() < framesToCheck) return std::nullopt;

  for (size_t i = 0; i < framesToCheck; ++i) {
    const auto [nal, len] = frames[i];
    const Bytes rbsp = Unescape(nal, std::min<size_t>(len, 16));
    BR bits(rbsp);
    const bool idr = i == 0;
    if ((bits.u(8) & 31) != (idr ? 5u : 1u) || bits.ue() != 0 ||
        bits.ue() % 5 != (idr ? 2u : 0u) || bits.ue() != 0 ||
        bits.u(4) != i % 16) return std::nullopt;
    if (idr) bits.ue();
    if (bits.u(5) != (i * 2) % 32 || bits.bad) return std::nullopt;
  }
  auto sps = ParseSps(spsNal, spsLen);
  if (!sps) return std::nullopt;
  Params corrected = sps->p;
  corrected.lsbBits = 5;
  return RewriteSps(*sps, corrected);
}

// Checks the SPS against the frames; returns a corrected SPS NAL (payload, no start code) if it needed one.
inline std::optional<Bytes> FixSps(const uint8_t* spsNal, size_t spsLen, const uint8_t* ppsNal, size_t ppsLen,
                                   const std::vector<std::pair<const uint8_t*, size_t>>& frames) {
  auto sps = ParseSps(spsNal, spsLen);
  auto pps = ParsePps(ppsNal, ppsLen);
  if (!sps || !pps || frames.size() < 8) return std::nullopt;
  const int now = Misfits(frames, sps->p, *pps);
  if (now == 0) return std::nullopt;
  Params best = sps->p;
  int bestBad = now;
  for (int fn = 4; fn <= 16 && bestBad; ++fn)
    for (int poc : {0, 2}) {
      for (int lsb = 4; lsb <= (poc == 0 ? 16 : 4); ++lsb) {
        Params t = sps->p;
        t.fnBits = fn; t.pocType = poc; t.lsbBits = lsb;
        const int b = Misfits(frames, t, *pps);
        if (b < bestBad) { bestBad = b; best = t; }
      }
    }
  // only take it if it's clearly right: (almost) every frame fits
  if (bestBad > int(frames.size()) / 20) return std::nullopt;
  return RewriteSps(*sps, best);
}

}  // namespace h264fix

namespace h264fix {

// Repair an MP4 file's H.264 header in place (same-size SPS only). Returns true if the bytes were changed.
// Reads the sample tables to find the first frames, checks them against the header, rewrites the SPS.
inline bool RepairMp4(std::vector<uint8_t>& f, std::string* why = nullptr) {
  auto be = [&](size_t p, int n) { uint64_t v = 0; for (int i = 0; i < n; ++i) v = (v << 8) | f[p + i]; return v; };
  struct Box { size_t body, end; };
  // find a child box of [from, to) by type
  auto child = [&](size_t from, size_t to, const char* t, Box& out) {
    for (size_t p = from; p + 8 <= to;) {
      uint64_t sz = be(p, 4);
      size_t hdr = 8;
      if (sz == 1 && p + 16 <= to) { sz = be(p + 8, 8); hdr = 16; }
      else if (sz == 0) sz = to - p;
      if (sz < hdr || p + sz > to) return false;
      if (!memcmp(&f[p + 4], t, 4)) { out = {p + hdr, size_t(p + sz)}; return true; }
      p += size_t(sz);
    }
    return false;
  };
  auto say = [&](const char* m) { if (why) *why = m; return false; };
  Box moov;
  if (!child(0, f.size(), "moov", moov)) return say("no moov");
  for (size_t p = moov.body; p + 8 <= moov.end;) {  // every trak
    Box trak;
    if (!child(p, moov.end, "trak", trak)) break;
    p = trak.end;
    Box mdia, minf, stbl, stsd, stsz, stsc, stco;
    if (!child(trak.body, trak.end, "mdia", mdia) || !child(mdia.body, mdia.end, "minf", minf) ||
        !child(minf.body, minf.end, "stbl", stbl) || !child(stbl.body, stbl.end, "stsd", stsd))
      continue;
    // avcC inside the sample description
    size_t a = 0;
    for (size_t q = stsd.body; q + 4 <= stsd.end; ++q)
      if (!memcmp(&f[q], "avcC", 4)) { a = q + 4; break; }
    if (!a || a + 8 > stsd.end) continue;
    if ((f[a + 4] & 3) != 3) return say("length size not 4");
    if ((f[a + 5] & 31) < 1) return say("no SPS");
    const size_t spsLen = size_t(be(a + 6, 2)), spsAt = a + 8;
    if (spsAt + spsLen + 3 > stsd.end) return say("bad avcC");
    const size_t ppsLen = size_t(be(spsAt + spsLen + 1, 2)), ppsAt = spsAt + spsLen + 3;
    if (ppsAt + ppsLen > stsd.end) return say("bad avcC");
    // first frames: sample sizes, chunk offsets, samples per chunk
    const bool co64 = !child(stbl.body, stbl.end, "stco", stco) && child(stbl.body, stbl.end, "co64", stco);
    if (!stco.end || !child(stbl.body, stbl.end, "stsz", stsz) || !child(stbl.body, stbl.end, "stsc", stsc)) return say("no sample tables");
    const uint32_t fixedSize = uint32_t(be(stsz.body + 4, 4)), count = uint32_t(be(stsz.body + 8, 4));
    const uint32_t chunks = uint32_t(be(stco.body + 4, 4)), scN = uint32_t(be(stsc.body + 4, 4));
    std::vector<std::pair<const uint8_t*, size_t>> frames;
    uint32_t s = 0;
    for (uint32_t c = 0; c < chunks && frames.size() < 150 && s < count; ++c) {
      uint32_t per = 1;
      for (uint32_t k = 0; k < scN; ++k)
        if (be(stsc.body + 8 + k * 12, 4) <= c + 1) per = uint32_t(be(stsc.body + 12 + k * 12, 4));
      size_t off = co64 ? size_t(be(stco.body + 8 + c * 8, 8)) : size_t(be(stco.body + 8 + c * 4, 4));
      for (uint32_t k = 0; k < per && s < count && frames.size() < 150; ++k, ++s) {
        const size_t sz = fixedSize ? fixedSize : size_t(be(stsz.body + 12 + size_t(s) * 4, 4));
        if (off + sz > f.size()) return say("sample past end of file");
        std::vector<std::pair<const uint8_t*, size_t>> nals;
        SplitNals(&f[off], sz, true, nals);
        for (auto& x : nals)
          if ((x.first[0] & 31) == 1 || (x.first[0] & 31) == 5) { frames.push_back(x); break; }
        off += sz;
      }
    }
    auto fixed = FixSps(&f[spsAt], spsLen, &f[ppsAt], ppsLen, frames);
    if (!fixed) return say("header fits the frames");
    if (fixed->size() != spsLen) return say("fixed header is a different size");
    std::copy(fixed->begin(), fixed->end(), f.begin() + spsAt);
    return true;
  }
  return say("no H.264 track");
}

}  // namespace h264fix
