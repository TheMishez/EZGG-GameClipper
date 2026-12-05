#pragma once
#include "Common.h"
#include "ReplayBuffer.h"

namespace ClipWriter {

struct Track {
  com_ptr<IMFMediaType> type;
  std::vector<PacketPtr> packets;
};

// Mux already-encoded packets into an MP4. No re-encode = instant + lossless.
bool Write(const std::wstring& path, std::vector<Track>& tracks, int64_t start, bool webcam = false);

// Lossless trim of an existing clip (cut snaps to the nearest earlier keyframe).
bool Trim(const std::wstring& in, const std::wstring& out, double startSec, double endSec);

// Lossless multi-cut: keeps several ranges of one clip, back to back, no re-encode.
// Each cut snaps to the keyframe at or before its start (1 s keyframes = ~exact).
bool Concat(const std::wstring& in, const std::wstring& out, const std::vector<std::pair<double, double>>& ranges,
            std::atomic<float>* progress = nullptr, const std::atomic<bool>* cancel = nullptr);

// Webcam files saved before the H.264 header fix: check each *_cam.mp4 in the folder once and repair it in place.
void RepairOldWebcamFiles(const std::wstring& dir);

}  // namespace ClipWriter
