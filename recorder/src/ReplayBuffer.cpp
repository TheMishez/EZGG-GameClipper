#include "ReplayBuffer.h"
#include <windows.h>

SpoolChunk::~SpoolChunk() {
  if (file) CloseHandle(static_cast<HANDLE>(file));  // DELETE_ON_CLOSE removes the file
}
bool SpoolChunk::Write(const uint8_t* p, uint32_t n, uint64_t& off) {
  OVERLAPPED o{};
  off = size;
  o.Offset = DWORD(off);
  o.OffsetHigh = DWORD(off >> 32);
  DWORD w = 0;
  if (!WriteFile(static_cast<HANDLE>(file), p, n, &w, &o) || w != n) return false;
  size += n;
  return true;
}
bool SpoolChunk::Read(uint64_t off, uint32_t n, uint8_t* out) const {
  OVERLAPPED o{};
  o.Offset = DWORD(off);
  o.OffsetHigh = DWORD(off >> 32);
  DWORD r = 0;
  return ReadFile(static_cast<HANDLE>(file), out, n, &r, &o) && r == n;
}

ReplayBuffer::~ReplayBuffer() { StopDiskWorker(); }

void ReplayBuffer::StopDiskLocked() {
  diskDir_.clear();
  diskJobs_.clear();
  pendingBytes_ = 0;
  maxBytes_ = ramMaxBytes_;
  diskReady_.notify_one();
}

void ReplayBuffer::StopDiskWorker() {
  {
    std::lock_guard lk(m_);
    StopDiskLocked();
  }
  if (diskThread_.joinable()) diskThread_.join();
}

void ReplayBuffer::Configure(int seconds, size_t maxBytes, const std::wstring& diskDir) {
  StopDiskWorker();
  std::lock_guard lk(m_);
  keep_ = int64_t(seconds) * 10'000'000;
  ramMaxBytes_ = maxBytes_ = maxBytes;
  diskErr_.clear();
  if (diskDir.empty()) return;
  CreateDirectoryW(diskDir.c_str(), nullptr);
  const auto attr = GetFileAttributesW(diskDir.c_str());
  if (attr == INVALID_FILE_ATTRIBUTES || !(attr & FILE_ATTRIBUTE_DIRECTORY)) {
    diskErr_ = L"can't use " + diskDir;
    return;
  }

  diskDir_ = diskDir;
  maxBytes_ = 64ull << 30;
  try {
    diskThread_ = std::thread([this, dir = diskDir] { WriteDisk(dir); });
  } catch (...) {
    diskErr_ = L"couldn't start disk writer, using RAM";
    StopDiskLocked();
  }
}
bool ReplayBuffer::OnDisk() { std::lock_guard lk(m_); return !diskDir_.empty(); }
std::wstring ReplayBuffer::DiskError() { std::lock_guard lk(m_); return diskErr_; }

// Copy of p whose bytes live in the current chunk file (new chunk every 128 MB).
PacketPtr ReplayBuffer::ToDisk(const PacketPtr& p, const std::wstring& dir, std::shared_ptr<SpoolChunk>& chunk) {
  if (!chunk || chunk->size > (128ull << 20)) {
    auto c = std::make_shared<SpoolChunk>();
    const std::wstring path = dir + L"\\replay_" + std::to_wstring(GetCurrentProcessId()) + L"_" + std::to_wstring(chunkNo_++) + L".tmp";
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
                           CREATE_ALWAYS, FILE_ATTRIBUTE_TEMPORARY | FILE_ATTRIBUTE_HIDDEN | FILE_FLAG_DELETE_ON_CLOSE, nullptr);
    if (h == INVALID_HANDLE_VALUE) return nullptr;
    c->file = h;
    chunk = std::move(c);
  }

  auto d = std::make_shared<Packet>();
  d->stream = p->stream; d->pts = p->pts; d->dur = p->dur; d->key = p->key;
  if (!chunk->Write(p->data.data(), uint32_t(p->data.size()), d->off)) return nullptr;
  d->chunk = chunk;
  d->diskSize = uint32_t(p->data.size());
  return d;
}

void ReplayBuffer::WriteDisk(const std::wstring& dir) {
  SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
  std::shared_ptr<SpoolChunk> chunk;
  for (;;) {
    DiskJob job;
    PacketPtr packet;
    {
      std::unique_lock lk(m_);
      diskReady_.wait(lk, [this] { return diskDir_.empty() || !diskJobs_.empty(); });
      if (diskDir_.empty()) return;
      job = std::move(diskJobs_.front());
      diskJobs_.pop_front();
      const auto& queue = q_[job.stream];
      const uint64_t first = frontIndex_[job.stream];
      if (job.index < first || job.index - first >= queue.size()) {
        pendingBytes_ -= job.size;
        continue;
      }
      packet = queue[job.index - first];
    }

    PacketPtr diskPacket;
    try { diskPacket = ToDisk(packet, dir, chunk); }
    catch (...) { /* The original packet stays readable in RAM. */ }
    {
      std::lock_guard lk(m_);
      if (diskDir_.empty()) return;
      pendingBytes_ -= job.size;
      if (!diskPacket) {
        diskErr_ = L"couldn't write to " + dir + L", using RAM";
        StopDiskLocked();
        TrimLocked();
        return;
      }
      const int stream = packet->stream;
      // Trimming can remove the packet during the write. Replace only its original slot.
      auto& queue = q_[stream];
      const uint64_t first = frontIndex_[stream];
      if (job.index >= first && job.index - first < queue.size() && queue[job.index - first] == packet)
        queue[job.index - first] = std::move(diskPacket);
    }
  }
}

void ReplayBuffer::Push(PacketPtr p) {
  if (!p || p->stream < 0 || p->stream >= kMaxStreams) return;
  std::lock_guard lk(m_);
  const int stream = p->stream;
  auto& queue = q_[stream];
  // Never start the video queue on a non-keyframe.
  if (stream == 0 && queue.empty() && !p->key) return;
  const size_t size = p->Size();
  if (!diskDir_.empty() && !p->data.empty()) {
    constexpr size_t maxPendingBytes = 64ull << 20;
    constexpr size_t maxPendingPackets = 8192;
    if (size > maxPendingBytes - pendingBytes_ || diskJobs_.size() >= maxPendingPackets) {
      diskErr_ = L"disk writer couldn't keep up, using RAM";
      StopDiskLocked();
    } else {
      diskJobs_.push_back({stream, frontIndex_[stream] + queue.size(), size});
      pendingBytes_ += size;
      diskReady_.notify_one();
    }
  }
  if (stream == 0 && p->key) videoKeyframes_.push_back(frontIndex_[0] + queue.size());
  bytes_ += size;
  queue.push_back(std::move(p));
  TrimLocked();
}

void ReplayBuffer::TrimLocked() {
  auto& v = q_[0];
  if (!v.empty()) {
    const int64_t horizon = v.back()->pts - keep_;
    // Drop whole GOPs from the front while they're older than the horizon
    // (or we're over the RAM cap). Always keep at least the newest GOP.
    while (videoKeyframes_.size() > 1 && (v.front()->pts < horizon || bytes_ > maxBytes_)) {
      const auto next = size_t(videoKeyframes_[1] - frontIndex_[0]);
      // only drop if the GOP after it still covers the horizon, or we're over the cap
      if (bytes_ <= maxBytes_ && v[next]->pts > horizon) break;
      for (size_t i = 0; i < next; ++i) {
        bytes_ -= v.front()->Size();
        v.pop_front();
        ++frontIndex_[0];
      }
      videoKeyframes_.pop_front();
    }
  }
  const int64_t cut = v.empty() ? INT64_MIN : v.front()->pts;
  for (int s = 1; s < kMaxStreams; ++s) {
    auto& a = q_[s];
    while (!a.empty() && (a.front()->pts + a.front()->dur < cut || (v.empty() && a.size() > 4096))) {
      bytes_ -= a.front()->Size();
      a.pop_front();
      ++frontIndex_[s];
    }
  }
}

bool ReplayBuffer::Snapshot(int seconds, ClipSnapshot& out) {
  std::lock_guard lk(m_);
  auto& v = q_[0];
  if (v.empty()) return false;
  const int64_t end = v.back()->pts + v.back()->dur;
  const int64_t want = end - int64_t(seconds) * 10'000'000;
  size_t si = 0;
  for (size_t i = 0; i < v.size(); ++i) {
    if (v[i]->pts > want) break;
    if (v[i]->key) si = i;
  }
  out.start = v[si]->pts;
  out.streams[0].assign(v.begin() + si, v.end());
  for (int s = 1; s < kMaxStreams; ++s) {
    out.streams[s].clear();
    for (auto& p : q_[s])
      if (p->pts >= out.start && p->pts < end) out.streams[s].push_back(p);
  }
  return true;
}

void ReplayBuffer::Clear() {
  StopDiskWorker();
  std::lock_guard lk(m_);
  for (int stream = 0; stream < kMaxStreams; ++stream) {
    q_[stream].clear();
    frontIndex_[stream] = 0;
  }
  videoKeyframes_.clear();
  bytes_ = 0;
}

size_t ReplayBuffer::Bytes() {
  std::lock_guard lk(m_);
  return bytes_;
}

double ReplayBuffer::Seconds() {
  std::lock_guard lk(m_);
  if (q_[0].size() < 2) return 0;
  return double(q_[0].back()->pts - q_[0].front()->pts) / 1e7;
}
