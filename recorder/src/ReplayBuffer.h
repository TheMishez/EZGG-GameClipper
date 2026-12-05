#pragma once
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

// A temporary file on disk holding packet bytes (replay buffer on an SSD). Windows deletes it when the
// last packet in it is dropped (FILE_FLAG_DELETE_ON_CLOSE), even if the recorder crashes.
struct SpoolChunk {
  void* file = nullptr;  // HANDLE
  uint64_t size = 0;
  ~SpoolChunk();
  bool Write(const uint8_t* p, uint32_t n, uint64_t& off);
  bool Read(uint64_t off, uint32_t n, uint8_t* out) const;
};

// One compressed packet (video frame or AAC frame). Timestamps are QPC 100ns.
struct Packet {
  int stream = 0;  // 0 = video, 1 = desktop audio, 2 = mic
  int64_t pts = 0;
  int64_t dur = 0;
  bool key = false;
  std::vector<uint8_t> data;              // the bytes, in RAM...
  std::shared_ptr<SpoolChunk> chunk;      // ...or on disk, at off / size in this chunk
  uint64_t off = 0;
  uint32_t diskSize = 0;
  size_t Size() const { return chunk ? diskSize : data.size(); }
  // the bytes wherever they live (reads from disk into scratch when needed). nullptr if the read failed.
  const uint8_t* Bytes(std::vector<uint8_t>& scratch) const {
    if (!chunk) return data.data();
    scratch.resize(diskSize);
    return chunk->Read(off, diskSize, scratch.data()) ? scratch.data() : nullptr;
  }
};
using PacketPtr = std::shared_ptr<const Packet>;

constexpr int kMaxStreams = 3;

struct ClipSnapshot {
  std::vector<PacketPtr> streams[kMaxStreams];
  int64_t start = 0;
};

// Ring buffer of already-encoded packets. Snapshots copy packet references.
// Disk mode writes asynchronously and retains readable RAM packets until each write succeeds.
class ReplayBuffer {
 public:
  ~ReplayBuffer();
  // diskDir empty = keep everything in RAM (default); otherwise packet bytes go to temp files there
  void Configure(int seconds, size_t maxBytes, const std::wstring& diskDir = L"");
  bool OnDisk();
  std::wstring DiskError();
  void Push(PacketPtr p);
  bool Snapshot(int seconds, ClipSnapshot& out);
  void Clear();
  size_t Bytes();
  double Seconds();

 private:
  void TrimLocked();
  std::mutex m_;
  std::deque<PacketPtr> q_[kMaxStreams];
  std::deque<uint64_t> videoKeyframes_;  // absolute packet indices in q_[0]
  size_t bytes_ = 0;
  int64_t keep_ = 60LL * 10'000'000;
  size_t maxBytes_ = 2048ull << 20;
  // disk mode
  struct DiskJob {
    int stream;
    uint64_t index;
    size_t size;
  };
  uint64_t frontIndex_[kMaxStreams]{};
  std::wstring diskDir_, diskErr_;
  size_t ramMaxBytes_ = 2048ull << 20;
  size_t pendingBytes_ = 0;
  std::deque<DiskJob> diskJobs_;
  std::condition_variable diskReady_;
  std::thread diskThread_;
  uint64_t chunkNo_ = 0;  // only touched by the disk worker
  void WriteDisk(const std::wstring& dir);
  void StopDiskLocked();
  void StopDiskWorker();
  PacketPtr ToDisk(const PacketPtr& p, const std::wstring& dir, std::shared_ptr<SpoolChunk>& chunk);
};
