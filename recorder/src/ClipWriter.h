#pragma once
#include "Common.h"
#include "ReplayBuffer.h"

namespace ClipWriter {

struct Track {
  com_ptr<IMFMediaType> type;
  std::vector<PacketPtr> packets;
};

// Mux already-encoded packets into an MP4. No re-encode = instant + lossless.
bool Write(const std::wstring& path, std::vector<Track>& tracks, int64_t start);

// Lossless trim of an existing clip (cut snaps to the nearest earlier keyframe).
bool Trim(const std::wstring& in, const std::wstring& out, double startSec, double endSec);

}  // namespace ClipWriter
