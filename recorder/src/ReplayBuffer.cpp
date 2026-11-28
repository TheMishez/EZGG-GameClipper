#include "ReplayBuffer.h"

void ReplayBuffer::Configure(int seconds, size_t maxBytes) {
  std::lock_guard lk(m_);
  keep_ = int64_t(seconds) * 10'000'000;
  maxBytes_ = maxBytes;
}

void ReplayBuffer::Push(PacketPtr p) {
  if (!p || p->stream < 0 || p->stream >= kMaxStreams) return;
  std::lock_guard lk(m_);
  // never start the video queue on a non-keyframe
  if (p->stream == 0 && q_[0].empty() && !p->key) return;
  bytes_ += p->data.size();
  q_[p->stream].push_back(std::move(p));
  TrimLocked();
}

void ReplayBuffer::TrimLocked() {
  auto& v = q_[0];
  if (!v.empty()) {
    const int64_t horizon = v.back()->pts - keep_;
    // Drop whole GOPs from the front while they're older than the horizon
    // (or we're over the RAM cap). Always keep at least the newest GOP.
    while (v.size() > 1 && (v.front()->pts < horizon || bytes_ > maxBytes_)) {
      size_t next = 0;
      for (size_t i = 1; i < v.size(); ++i)
        if (v[i]->key) { next = i; break; }
      if (next == 0) break;
      // only drop if the GOP after it still covers the horizon, or we're over the cap
      if (bytes_ <= maxBytes_ && v[next]->pts > horizon) break;
      for (size_t i = 0; i < next; ++i) {
        bytes_ -= v.front()->data.size();
        v.pop_front();
      }
    }
  }
  const int64_t cut = v.empty() ? INT64_MIN : v.front()->pts;
  for (int s = 1; s < kMaxStreams; ++s) {
    auto& a = q_[s];
    while (!a.empty() && (a.front()->pts + a.front()->dur < cut || (v.empty() && a.size() > 4096))) {
      bytes_ -= a.front()->data.size();
      a.pop_front();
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
  std::lock_guard lk(m_);
  for (auto& q : q_) q.clear();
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
