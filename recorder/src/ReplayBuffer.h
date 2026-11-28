#pragma once
#include <cstdint>
#include <deque>
#include <memory>
#include <mutex>
#include <vector>

// One compressed packet (video frame or AAC frame). Timestamps are QPC 100ns.
struct Packet {
  int stream = 0;  // 0 = video, 1 = desktop audio, 2 = mic
  int64_t pts = 0;
  int64_t dur = 0;
  bool key = false;
  std::vector<uint8_t> data;
};
using PacketPtr = std::shared_ptr<const Packet>;

constexpr int kMaxStreams = 3;

struct ClipSnapshot {
  std::vector<PacketPtr> streams[kMaxStreams];
  int64_t start = 0;
};

// RAM ring buffer of already-encoded packets. Saving a clip copies pointers,
// so the hotkey never re-encodes and never stalls capture.
class ReplayBuffer {
 public:
  void Configure(int seconds, size_t maxBytes);
  void Push(PacketPtr p);
  bool Snapshot(int seconds, ClipSnapshot& out);
  void Clear();
  size_t Bytes();
  double Seconds();

 private:
  void TrimLocked();
  std::mutex m_;
  std::deque<PacketPtr> q_[kMaxStreams];
  size_t bytes_ = 0;
  int64_t keep_ = 60LL * 10'000'000;
  size_t maxBytes_ = 2048ull << 20;
};
