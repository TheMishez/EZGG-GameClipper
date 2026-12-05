#include "H264Fix.h"

#include <iostream>

int main() {
  using namespace h264fix;
  const Bytes sps{
    0x67, 0x64, 0x04, 0x2a, 0xac, 0xe5, 0x01, 0xe0, 0x08, 0x9f, 0x97, 0xff,
    0x00, 0x01, 0x00, 0x01, 0x42, 0x02, 0x03, 0xfe, 0x80, 0x00, 0x00, 0x03,
    0x00, 0x80, 0x00, 0x00, 0x3c, 0x47, 0x84, 0x42, 0x32, 0xc0,
  };
  const Bytes pps{0x68, 0xee, 0x3c, 0xb0};
  const Bytes expected{
    0x67, 0x64, 0x04, 0x2a, 0xac, 0xd1, 0x40, 0x78, 0x02, 0x27, 0xe5, 0xff,
    0xc0, 0x00, 0x40, 0x00, 0x50, 0x80, 0x80, 0xff, 0xa0, 0x00, 0x00, 0x03,
    0x00, 0x20, 0x00, 0x00, 0x0f, 0x11, 0xe1, 0x10, 0x8c, 0xb0,
  };

  const auto makeSlices = [](int pocBits) {
    std::vector<Bytes> slices;
    for (uint32_t i = 0; i <= 16; ++i) {
      BW bits;
      bits.u(8, i == 0 ? 0x65 : 0x41);
      bits.ue(0);                  // first macroblock
      bits.ue(i == 0 ? 7 : 5);      // I or P
      bits.ue(0);                  // PPS id
      bits.u(4, i % 16);
      if (i == 0) bits.ue(0);
      bits.u(pocBits, (i * 2) % (1u << pocBits));
      slices.push_back(Escape(bits.bytes()));
    }
    return slices;
  };
  const auto check = [&](const Bytes& header, const std::vector<Bytes>& slices) {
    std::vector<std::pair<const uint8_t*, size_t>> frames;
    for (const auto& slice : slices) frames.emplace_back(slice.data(), slice.size());
    return FixWebcamPocWidth(header.data(), header.size(), pps.data(), pps.size(), frames);
  };

  auto broken = makeSlices(5);
  if (check(sps, broken) != std::optional<Bytes>(expected) ||
      check(expected, broken) || check(sps, makeSlices(4))) {
    std::cerr << "Incorrect webcam SPS repair decision\n";
    return 1;
  }
  broken.pop_back();
  if (check(sps, broken)) {
    std::cerr << "Webcam SPS repair accepted an incomplete counter wrap\n";
    return 1;
  }
}
