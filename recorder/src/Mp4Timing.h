#pragma once

#include <cstdint>
#include <fstream>
#include <vector>
#include <optional>
#include <filesystem>
#include <cmath>

namespace Mp4Timing {
struct Box {
  uint64_t data = 0, end = 0;
  uint32_t kind = 0;
};

constexpr uint32_t Kind(const char (&name)[5]) {
  return (uint32_t(name[0]) << 24) | (uint32_t(name[1]) << 16) |
         (uint32_t(name[2]) << 8) | uint32_t(name[3]);
}

struct Track {
  uint32_t kind;
  int64_t offset;
};

class Reader {
 public:
  explicit Reader(const std::wstring& path) : file_(std::filesystem::path(path), std::ios::binary | std::ios::ate) {}
  std::vector<Track> Tracks() {
    const auto size = file_.tellg();
    if (size < 8) return {};
    const auto moov = Find({0, uint64_t(size)}, Kind("moov"));
    if (!moov) return {};
    const auto movieScale = Scale(Find(*moov, Kind("mvhd")));
    if (!movieScale) return {};
    std::vector<Track> tracks;
    uint64_t pos = moov->data;
    while (pos < moov->end) {
      const auto box = Next(pos, moov->end);
      if (!box) return {};
      pos = box->end;
      if (box->kind != Kind("trak")) continue;
      const auto media = Find(*box, Kind("mdia"));
      if (!media) continue;
      const auto handler = Find(*media, Kind("hdlr"));
      if (!handler) continue;
      const auto kind = Read(*handler, handler->data + 8, 4);
      if (kind != Kind("vide") && kind != Kind("soun")) continue;
      int64_t offset = 0;
      const auto mediaScale = Scale(Find(*media, Kind("mdhd")));
      const auto edits = Find(*box, Kind("edts"));
      if (mediaScale && edits) {
        const auto list = Find(*edits, Kind("elst"));
        if (list) offset = Offset(*list, movieScale, mediaScale).value_or(0);
      }
      tracks.push_back({uint32_t(*kind), offset});
    }
    return tracks;
  }

 private:
  std::optional<uint64_t> Read(const Box& box, uint64_t pos, unsigned bytes) {
    if (pos > box.end || bytes > box.end - pos) return std::nullopt;
    unsigned char raw[8]{};
    file_.seekg(std::streamoff(pos));
    if (!file_.read(reinterpret_cast<char*>(raw), bytes)) return std::nullopt;
    uint64_t value = 0;
    for (unsigned i = 0; i < bytes; ++i) value = (value << 8) | raw[i];
    return value;
  }

  std::optional<Box> Next(uint64_t pos, uint64_t end) {
    const Box area{pos, end};
    auto size = Read(area, pos, 4);
    const auto kind = Read(area, pos + 4, 4);
    if (!size || !kind) return std::nullopt;
    unsigned header = 8;
    if (*size == 1) {
      size = Read(area, pos + 8, 8);
      header = 16;
    } else if (*size == 0) size = end - pos;
    if (!size || *size < header || *size > end - pos) return std::nullopt;
    return Box{pos + header, pos + *size, uint32_t(*kind)};
  }

  std::optional<Box> Find(const Box& parent, uint32_t kind) {
    for (uint64_t pos = parent.data; pos < parent.end;) {
      const auto box = Next(pos, parent.end);
      if (!box) break;
      if (box->kind == kind) return box;
      pos = box->end;
    }
    return std::nullopt;
  }

  uint32_t Scale(const std::optional<Box>& box) {
    if (!box) return 0;
    const auto version = Read(*box, box->data, 1);
    if (!version || *version > 1) return 0;
    return uint32_t(Read(*box, box->data + (*version ? 20 : 12), 4).value_or(0));
  }

  std::optional<int64_t> Offset(const Box& box, uint32_t movieScale, uint32_t mediaScale) {
    const auto version = Read(box, box.data, 1);
    if (!version || *version > 1) return std::nullopt;
    const unsigned width = *version ? 8 : 4;
    const auto count = Read(box, box.data + 4, 4);
    // A single contiguous media edit may follow a leading empty edit. Piecewise playback
    // needs a different mapping and must not be approximated with a constant shift.
    if (!count || *count < 1 || *count > 2) return std::nullopt;
    double lead = 0;
    uint64_t pos = box.data + 8;
    for (uint64_t i = 0; i < *count; ++i, pos += 2 * width + 4) {
      const auto duration = Read(box, pos, width);
      const auto start = Read(box, pos + width, width);
      const auto rate = Read(box, pos + 2 * width, 4);
      if (!duration || !start || rate != 0x10000u) return std::nullopt;
      if (i + 1 < *count) {
        if (*start != (width == 8 ? UINT64_MAX : UINT32_MAX)) return std::nullopt;
        lead = double(*duration) / movieScale;
      } else {
        if (*start >= (uint64_t(1) << (width * 8 - 1))) return std::nullopt;
        const double seconds = lead - double(*start) / mediaScale;
        // Bound arithmetic on malformed files and unsupported, extreme leading edits.
        if (std::abs(seconds) > 86400) return std::nullopt;
        return std::llround(seconds * 10'000'000);
      }
    }
    return std::nullopt;
  }

  std::ifstream file_;
};
}
