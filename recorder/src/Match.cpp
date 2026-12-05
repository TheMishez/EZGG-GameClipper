#include "Match.h"

#include <algorithm>
#include <ctime>
#include <exception>
#include <sstream>

// ======================= MatchWriter =======================
bool MatchWriter::Open(const std::wstring& path, const std::vector<com_ptr<IMFMediaType>>& types) {
  com_ptr<IMFAttributes> a;
  MFCreateAttributes(a.put(), 2);
  a->SetUINT32(MF_SINK_WRITER_DISABLE_THROTTLING, TRUE);
  a->SetUINT32(MF_READWRITE_DISABLE_CONVERTERS, TRUE);
  w_ = nullptr;
  HR_CHECK(MFCreateSinkWriterFromURL(path.c_str(), nullptr, a.get(), w_.put()), "Match: create file");
  for (auto& m : map_) m = MAXDWORD;
  for (size_t i = 0; i < types.size() && i < kMaxStreams; ++i) {
    if (!types[i]) continue;
    DWORD idx = 0;
    const HRESULT ha = w_->AddStream(types[i].get(), &idx);
    const HRESULT hs = SUCCEEDED(ha) ? w_->SetInputMediaType(idx, types[i].get(), nullptr) : ha;
    if (SUCCEEDED(hs)) map_[i] = idx;
    else Log("Recording file: stream %zu not added (AddStream 0x%08X, SetInputMediaType 0x%08X)", i, (unsigned)ha, (unsigned)hs);
  }
  if (map_[0] == MAXDWORD) {
    Log("Recording file: no video stream, can't record %s", Utf8(path).c_str());
    w_ = nullptr;
    return false;
  }
  HR_CHECK(w_->BeginWriting(), "Match: BeginWriting");
  path_ = path;
  base_ = -1;
  {
    std::lock_guard lk(m_);
    stop_ = false;
    writeError_ = S_OK;
    cutShort_ = false;
    queuedBytes_ = 0;
    q_.clear();
    active_ = true;
  }
  th_ = std::thread([this] { Loop(); });
  Log("Match recording started: %s", Utf8(path).c_str());
  return true;
}

void MatchWriter::Push(const PacketPtr& p) {
  if (!active_ || !p || p->stream < 0 || p->stream >= kMaxStreams) return;
  {
    std::lock_guard lk(m_);
    if (!active_ || stop_ || map_[p->stream] == MAXDWORD) return;
    if (base_ < 0) {
      if (p->stream != 0 || !p->key) return;  // start on a keyframe
      base_ = p->pts;
    }
    if (p->pts < base_) return;
    // ~90 s at the default 45 Mbps, ~27 s at 150 Mbps: rides out an antivirus scan or a busy hard drive
    constexpr size_t maxQueuedBytes = 512ull << 20;
    const size_t size = p->Size();
    if (size > maxQueuedBytes - queuedBytes_) {
      // Finish the queued recording without growing memory indefinitely on a stalled drive.
      writeError_ = HRESULT_FROM_WIN32(ERROR_BUFFER_OVERFLOW);
      cutShort_ = true;
      stop_ = true;
    } else {
      q_.push_back(p);
      queuedBytes_ += size;
    }
  }
  cv_.notify_one();
}

HRESULT MatchWriter::WritePacket(const Packet& packet, std::vector<uint8_t>& scratch) {
  const auto* bytes = packet.Bytes(scratch);
  if (!bytes) return HRESULT_FROM_WIN32(ERROR_READ_FAULT);
  const DWORD size = DWORD(packet.Size());
  com_ptr<IMFMediaBuffer> buffer;
  HRESULT hr = MFCreateMemoryBuffer(size, buffer.put());
  if (FAILED(hr)) return hr;
  BYTE* data = nullptr;
  hr = buffer->Lock(&data, nullptr, nullptr);
  if (FAILED(hr)) return hr;
  memcpy(data, bytes, size);
  hr = buffer->Unlock();
  if (FAILED(hr)) return hr;
  hr = buffer->SetCurrentLength(size);
  if (FAILED(hr)) return hr;

  com_ptr<IMFSample> sample;
  hr = MFCreateSample(sample.put());
  if (FAILED(hr)) return hr;
  hr = sample->AddBuffer(buffer.get());
  if (FAILED(hr)) return hr;
  hr = sample->SetSampleTime(packet.pts - base_);
  if (FAILED(hr)) return hr;
  hr = sample->SetSampleDuration(packet.dur);
  if (FAILED(hr)) return hr;
  if (packet.key) sample->SetUINT32(MFSampleExtension_CleanPoint, TRUE);
  return w_->WriteSample(map_[packet.stream], sample.get());
}

void MatchWriter::Loop() {
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
  std::vector<uint8_t> scratch;
  for (;;) {
    PacketPtr packet;
    {
      std::unique_lock lk(m_);
      cv_.wait(lk, [&] { return stop_ || !q_.empty(); });
      if (q_.empty() && stop_) break;
      packet = std::move(q_.front());
      q_.pop_front();
      queuedBytes_ -= packet->Size();
    }
    HRESULT hr = E_FAIL;
    try { hr = WritePacket(*packet, scratch); }
    catch (const std::exception& error) { Log("Recording write: %s", error.what()); }
    if (FAILED(hr)) {
      std::deque<PacketPtr> abandoned;
      {
        std::lock_guard lk(m_);
        writeError_ = hr;
        cutShort_ = true;
        stop_ = true;
        queuedBytes_ = 0;
        abandoned.swap(q_);
      }
      break;
    }
  }
  if (FAILED(writeError_))
    Log("Recording stopped accepting packets (0x%08X): %s", (unsigned)writeError_, Utf8(path_).c_str());
  CoUninitialize();
}

bool MatchWriter::Close() {
  if (!active_.exchange(false)) return false;  // only one caller finalizes
  {
    std::lock_guard lk(m_);
    stop_ = true;
  }
  cv_.notify_one();
  if (th_.joinable()) th_.join();
  const HRESULT finalized = w_->Finalize();
  // A cut-short file is still finalized and plays up to where it stopped: report it as saved (callers check
  // CutShort()) so the match / recording keeps its sidecar and shows in the app.
  const bool ok = SUCCEEDED(finalized);
  w_ = nullptr;
  Log("Match recording %s: %s", !ok ? "FAILED" : cutShort_ ? "saved (cut short)" : "saved", Utf8(path_).c_str());
  return ok;
}

// ======================= MatchTracker =======================
MatchTracker::Action MatchTracker::Update(const Cs2State& s, int64_t now, bool modeAllowed) {
  if (!active_) {
    const bool started = s.inMap && (s.phase == L"warmup" || s.phase == L"live");
    if (!started || !modeAllowed) return Action::None;
    Reset();
    active_ = true;
    map_ = s.map;
    mode_ = s.mode;
    return Action::Begin;
  }
  if (!s.inMap) return Action::End;  // left the server
  if (s.map != map_) return Action::End;

  ct_ = s.ctScore;
  t_ = s.tScore;
  if (s.me) {
    name_ = s.name;
    if (!s.team.empty()) {
      team_ = s.team;
      if (startSide_.empty() && s.phase == L"live") startSide_ = s.team;
    }
    kills_ = s.kills;
    assists_ = s.assists;
    deaths_ = s.deaths;
    mvps_ = s.mvps;
    score_ = s.score;
  }
  // rounds: freezetime -> live -> over
  if (s.phase == L"live" && s.roundPhase == L"live" && !inRound_) {
    inRound_ = true;
    cur_ = RoundInfo{};
    cur_.n = s.round + 1;
    cur_.start = now;
  }
  if (inRound_ && s.me) {
    cur_.kills = std::max(cur_.kills, s.roundKills);
    cur_.hs = std::max(cur_.hs, s.roundHs);
    cur_.dmg = std::max(cur_.dmg, s.roundDmg);
  }
  if (inRound_ && s.roundPhase == L"over") {
    inRound_ = false;
    cur_.end = now;
    cur_.winner = s.winTeam;
    rounds_.push_back(cur_);
  }
  if (s.phase == L"gameover" && !endAt_) endAt_ = now + 8 * 10'000'000LL;  // keep the scoreboard
  return Action::None;
}

std::string MatchTracker::Json(int64_t base, int64_t end, const std::vector<std::pair<int64_t, std::string>>& events) const {
  auto rel = [&](int64_t t) { return std::max(0.0, double(t - base) / 1e7); };
  const bool ct = team_ == L"CT";
  const int mine = ct ? ct_ : t_, theirs = ct ? t_ : ct_;
  const char* result = team_.empty() ? "unknown" : mine > theirs ? "win" : mine < theirs ? "loss" : "tie";
  const int nRounds = std::max(1, ct_ + t_);
  int hs = 0, dmg = 0, k1 = 0, k2 = 0, k3 = 0, k4 = 0, k5 = 0;
  for (auto& r : rounds_) {
    hs += r.hs;
    dmg += r.dmg;
    if (r.kills == 1) k1++; else if (r.kills == 2) k2++; else if (r.kills == 3) k3++; else if (r.kills == 4) k4++; else if (r.kills >= 5) k5++;
  }
  // HLTV 1.0-style rating from what GSI gives us
  const double kpr = double(kills_) / nRounds;
  const double surv = double(nRounds - std::min(deaths_, nRounds)) / nRounds;
  const double rmk = double(k1 + 4 * k2 + 9 * k3 + 16 * k4 + 25 * k5) / nRounds;
  const double rating = (kpr / 0.679 + 0.7 * surv / 0.317 + rmk / 1.277) / 2.7;

  std::ostringstream o;
  o.setf(std::ios::fixed);
  o.precision(2);
  o << "{\n  \"type\": \"match\",\n  \"game\": \"cs2\",\n  \"map\": \"" << JsonEscape(map_) << "\",\n  \"mode\": \""
    << JsonEscape(mode_) << "\",\n  \"result\": \"" << result << "\",\n  \"myScore\": " << mine << ",\n  \"theirScore\": " << theirs
    << ",\n  \"startSide\": \"" << JsonEscape(startSide_) << "\",\n  \"player\": \"" << JsonEscape(name_) << "\",\n  \"kills\": "
    << kills_ << ",\n  \"assists\": " << assists_ << ",\n  \"deaths\": " << deaths_ << ",\n  \"mvps\": " << mvps_
    << ",\n  \"score\": " << score_ << ",\n  \"hs\": " << hs << ",\n  \"adr\": " << double(dmg) / nRounds
    << ",\n  \"rating\": " << rating << ",\n  \"duration\": " << rel(end) << ",\n  \"recordedAt\": " << (long long)time(nullptr)
    << ",\n  \"starred\": false,\n  \"rounds\": [";
  for (size_t i = 0; i < rounds_.size(); ++i) {
    auto& r = rounds_[i];
    o << (i ? "," : "") << "\n    {\"n\": " << r.n << ", \"start\": " << rel(r.start) << ", \"end\": " << rel(r.end)
      << ", \"winner\": \"" << JsonEscape(r.winner) << "\", \"won\": " << (r.winner == team_ ? "true" : "false")
      << ", \"kills\": " << r.kills << ", \"hs\": " << r.hs << ", \"dmg\": " << r.dmg << "}";
  }
  o << "\n  ],\n  \"events\": [";
  bool first = true;
  for (auto& [t, type] : events) {
    if (t < base || t > end) continue;
    o << (first ? "" : ",") << "\n    {\"t\": " << rel(t) << ", \"type\": \"" << type << "\"}";
    first = false;
  }
  o << "\n  ]\n}\n";
  return o.str();
}
