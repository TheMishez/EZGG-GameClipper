#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <winsock2.h>
#include <ws2tcpip.h>

#include "Streamer.h"

#include <algorithm>
#include <cmath>
#include <numeric>
#include <random>

// ===========================================================================
// Twitch chat (anonymous, read-only)
// ===========================================================================
static std::string Lower(std::string s) {
  for (auto& c : s) c = (char)tolower((unsigned char)c);
  return s;
}

void TwitchChat::Start(const std::string& channel, MsgCb cb) {
  Stop();
  std::string c = Lower(channel);
  // accept "name", "#name" or a twitch.tv link
  if (auto p = c.find("twitch.tv/"); p != std::string::npos) c = c.substr(p + 10);
  c.erase(std::remove_if(c.begin(), c.end(), [](char ch) { return !(isalnum((unsigned char)ch) || ch == '_'); }), c.end());
  if (c.empty()) return;
  {
    std::lock_guard lk(chMtx_);
    channel_ = c;
  }
  cb_ = std::move(cb);
  running_ = true;
  th_ = std::thread([this] { Loop(); });
}

void TwitchChat::Stop() {
  running_ = false;
  const uintptr_t s = sock_.exchange(~uintptr_t(0));
  if (s != ~uintptr_t(0)) {
    shutdown((SOCKET)s, SD_BOTH);
    closesocket((SOCKET)s);
  }
  if (th_.joinable()) th_.join();
  connected_ = false;
}

int TwitchChat::MessagesLastMinute() {
  std::lock_guard lk(rateMtx_);
  const int64_t now = QpcNow();
  while (!recent_.empty() && now - recent_.front() > 600'000'000) recent_.pop_front();
  return (int)recent_.size();
}

bool TwitchChat::SendRaw(const std::string& s) {
  const uintptr_t sk = sock_.load();
  if (sk == ~uintptr_t(0)) return false;
  return send((SOCKET)sk, s.data(), (int)s.size(), 0) == (int)s.size();
}

void TwitchChat::Loop() {
  WSADATA wsa;
  WSAStartup(MAKEWORD(2, 2), &wsa);
  std::mt19937 rng((unsigned)GetTickCount64());
  int backoffMs = 2000;
  while (running_) {
    addrinfo hints{}, *res = nullptr;
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    SOCKET s = INVALID_SOCKET;
    if (getaddrinfo("irc.chat.twitch.tv", "6667", &hints, &res) == 0) {
      for (auto* a = res; a && s == INVALID_SOCKET && running_; a = a->ai_next) {
        s = socket(a->ai_family, a->ai_socktype, a->ai_protocol);
        if (s == INVALID_SOCKET) continue;
        // non-blocking connect, so Stop (settings saves, recording start/stop) never waits
        // ~20 s on an unreachable Twitch
        u_long nb = 1;
        ioctlsocket(s, FIONBIO, &nb);
        bool ok = connect(s, a->ai_addr, (int)a->ai_addrlen) == 0;
        if (!ok && WSAGetLastError() == WSAEWOULDBLOCK) {
          for (int waited = 0; running_ && waited < 10000 && !ok; waited += 200) {
            fd_set wr, ex;
            FD_ZERO(&wr);
            FD_ZERO(&ex);
            FD_SET(s, &wr);
            FD_SET(s, &ex);
            timeval tv{0, 200000};
            const int n = select(0, nullptr, &wr, &ex, &tv);
            if (n < 0 || FD_ISSET(s, &ex)) break;
            if (n > 0 && FD_ISSET(s, &wr)) ok = true;
          }
        }
        nb = 0;
        if (ok) ioctlsocket(s, FIONBIO, &nb);
        if (!ok) {
          closesocket(s);
          s = INVALID_SOCKET;
        }
      }
      freeaddrinfo(res);
    }
    if (s != INVALID_SOCKET) sock_ = (uintptr_t)s;
    // Stop may have run between the connect and publishing the socket: then it's ours to close
    if (s != INVALID_SOCKET && running_) {
      const std::string nick = "justinfan" + std::to_string(10000 + rng() % 89999);
      SendRaw("CAP REQ :twitch.tv/tags twitch.tv/commands\r\nPASS SCHMOOPIIE\r\nNICK " + nick + "\r\nJOIN #" + channel_ + "\r\n");
      std::string buf;
      char tmp[4096];
      while (running_) {
        // wake up regularly so a stop is noticed even when chat is quiet
        fd_set rd;
        FD_ZERO(&rd);
        FD_SET(s, &rd);
        timeval tv{0, 250000};
        const int ready = select(0, &rd, nullptr, nullptr, &tv);
        if (ready < 0) break;
        if (ready == 0) continue;
        const int n = recv(s, tmp, sizeof(tmp), 0);
        if (n <= 0) break;
        if (buf.size() > (1 << 20)) buf.clear();  // never a real IRC line
        buf.append(tmp, n);
        size_t p;
        while ((p = buf.find("\r\n")) != std::string::npos) {
          Handle(buf.substr(0, p));
          buf.erase(0, p + 2);
        }
        if (connected_) backoffMs = 2000;
      }
      const uintptr_t mine = sock_.exchange(~uintptr_t(0));
      if (mine != ~uintptr_t(0)) closesocket((SOCKET)mine);
    } else if (s != INVALID_SOCKET) {
      // whoever takes it out of sock_ (this thread or Stop) closes it, exactly once
      const uintptr_t mine = sock_.exchange(~uintptr_t(0));
      if (mine != ~uintptr_t(0)) closesocket((SOCKET)mine);
    }
    if (connected_) Log("Twitch chat disconnected, reconnecting");
    connected_ = false;
    for (int waited = 0; running_ && waited < backoffMs; waited += 100) Sleep(100);
    backoffMs = std::min(backoffMs * 2, 60000);
  }
  WSACleanup();
}

static std::string Tag(const std::string& tags, const char* key) {
  const std::string k = std::string(key) + "=";
  size_t p = 0;
  while (p < tags.size()) {
    size_t e = tags.find(';', p);
    if (e == std::string::npos) e = tags.size();
    if (tags.compare(p, k.size(), k) == 0) return tags.substr(p + k.size(), e - p - k.size());
    p = e + 1;
  }
  return {};
}

void TwitchChat::Handle(const std::string& line) {
  if (line.rfind("PING", 0) == 0) {
    SendRaw("PONG" + line.substr(4) + "\r\n");
    return;
  }
  std::string rest = line, tags;
  if (!rest.empty() && rest[0] == '@') {
    const size_t sp = rest.find(' ');
    if (sp == std::string::npos) return;
    tags = rest.substr(1, sp - 1);
    rest = rest.substr(sp + 1);
  }
  std::string prefix;
  if (!rest.empty() && rest[0] == ':') {
    const size_t sp = rest.find(' ');
    if (sp == std::string::npos) return;
    prefix = rest.substr(1, sp - 1);
    rest = rest.substr(sp + 1);
  }
  if (rest.rfind("001", 0) == 0) return;
  if (rest.rfind("JOIN", 0) == 0) {
    if (!connected_) Log("Twitch chat: reading #%s", channel_.c_str());
    connected_ = true;
    return;
  }
  if (rest.rfind("RECONNECT", 0) == 0) {
    const uintptr_t s = sock_.load();
    if (s != ~uintptr_t(0)) shutdown((SOCKET)s, SD_BOTH);  // Loop reconnects
    return;
  }
  if (rest.rfind("PRIVMSG", 0) != 0) return;
  const size_t colon = rest.find(" :");
  if (colon == std::string::npos) return;
  ChatMsg m;
  m.text = rest.substr(colon + 2);
  m.user = Tag(tags, "display-name");
  if (m.user.empty()) m.user = prefix.substr(0, prefix.find('!'));
  const std::string badges = Tag(tags, "badges");
  m.broadcaster = badges.find("broadcaster/") != std::string::npos;
  m.mod = Tag(tags, "mod") == "1" || m.broadcaster;
  m.vip = badges.find("vip/") != std::string::npos || Tag(tags, "vip") == "1";
  m.sub = Tag(tags, "subscriber") == "1" || badges.find("subscriber/") != std::string::npos;
  m.reward = !Tag(tags, "custom-reward-id").empty();
  {
    std::lock_guard lk(rateMtx_);
    recent_.push_back(QpcNow());
    if (recent_.size() > 5000) recent_.pop_front();
  }
  if (cb_) cb_(m);
}

// ===========================================================================
// Stream signals
// ===========================================================================
void StreamSignals::Reset(int64_t base) {
  std::lock_guard lk(m_);
  base_ = base;
  s_.clear();
  s_.reserve(4 * 3600);
  micAvg_ = 0.02f;
  chatAvg_ = 0.2f;
  lastCur_ = -1;
}

StreamSignals::Sec& StreamSignals::At(int64_t t) {
  int64_t i = (t - base_) / 10'000'000;
  i = std::clamp<int64_t>(i, 0, 12 * 3600);  // 12 h cap
  if ((size_t)i >= s_.size()) s_.resize(size_t(i) + 1);
  return s_[size_t(i)];
}

void StreamSignals::Chat(int64_t t, bool hype, bool cmd) {
  std::lock_guard lk(m_);
  auto& s = At(t);
  s.chat += 1;
  if (hype) s.hype += 1;
  if (cmd) s.cmd += 1;
}

void StreamSignals::Level(int64_t t, float rms) {
  std::lock_guard lk(m_);
  auto& s = At(t);
  s.mic = std::max(s.mic, rms);
}

void StreamSignals::Event(int64_t t, const std::string& type) {
  std::lock_guard lk(m_);
  auto& s = At(t);
  if (type == "kill") s.kills += 1;
  else if (type != "mark") s.other += 1;
  else s.cmd += 1;  // your own marks count like a !clip
}

std::string StreamSignals::LiveTrigger(int64_t now, const StreamTuning& tu, bool useChat, bool useHype, bool useMic) {
  std::lock_guard lk(m_);
  const int64_t cur = (now - base_) / 10'000'000 - 1;  // last finished second
  if (cur < 6 || cur == lastCur_) return {};
  if ((size_t)cur >= s_.size()) s_.resize(size_t(cur) + 1);
  lastCur_ = cur;
  const int cs = std::clamp(tu.chatSens, 1, 3) - 1, ms = std::clamp(tu.micSens, 1, 3) - 1;
  float c5 = 0, h5 = 0;
  for (int64_t i = cur - 4; i <= cur; ++i) { c5 += s_[size_t(i)].chat; h5 += s_[size_t(i)].hype; }
  const float m1 = s_[size_t(cur)].mic, m0 = s_[size_t(cur - 1)].mic;
  std::string out;
  static const float kChatFactor[] = {5.f, 3.5f, 2.5f}, kChatMin[] = {12.f, 7.f, 4.f}, kHypeMin[] = {8.f, 5.f, 3.f};
  static const float kMicAbs[] = {0.40f, 0.28f, 0.18f}, kMicRel[] = {7.f, 5.f, 3.5f};
  if (useChat && c5 >= std::max(kChatMin[cs], chatAvg_ * 5 * kChatFactor[cs])) out = "chat";
  else if (useHype && h5 >= kHypeMin[cs]) out = "hype";
  else if (useMic && m1 >= kMicAbs[ms] && m0 >= kMicAbs[ms] * 0.8f && m1 >= micAvg_ * kMicRel[ms]) out = "loud";
  // slow-moving "normal" levels for this stream
  chatAvg_ = chatAvg_ * 0.98f + s_[size_t(cur)].chat * 0.02f;
  if (m1 > 0.004f) micAvg_ = std::max(0.005f, micAvg_ * 0.99f + m1 * 0.01f);
  return out;
}

static void MeanStd(const std::vector<double>& v, double& mean, double& sd) {
  mean = v.empty() ? 0 : std::accumulate(v.begin(), v.end(), 0.0) / v.size();
  double acc = 0;
  for (double x : v) acc += (x - mean) * (x - mean);
  sd = v.size() > 1 ? std::sqrt(acc / (v.size() - 1)) : 0;
}

bool StreamSignals::Candidate(int64_t now) {
  std::lock_guard lk(m_);
  const int64_t cur = (now - base_) / 10'000'000 - 1;
  if (cur < 6 || cur == lastCand_ || (size_t)cur >= s_.size()) return false;
  lastCand_ = cur;
  const auto& c = s_[size_t(cur)];
  if (c.kills > 0 || c.other > 0 || c.cmd > 0) return true;
  float c5 = 0, h5 = 0;
  for (int64_t i = cur - 4; i <= cur; ++i) { c5 += s_[size_t(i)].chat; h5 += s_[size_t(i)].hype; }
  // a lower bar than live clips: these are only candidates, the best ones win at the end
  if (c5 >= std::max(4.f, chatAvg_ * 5 * 2.2f) || h5 >= 3) return true;
  return c.mic >= 0.16f && s_[size_t(cur - 1)].mic >= 0.12f && c.mic >= micAvg_ * 3.2f;
}

std::vector<double> StreamSignals::SmoothedScores() const {
  std::lock_guard lk(m_);
  const auto raw = RawScores();
  const int n = (int)raw.size();
  std::vector<double> sm(n, 0);
  for (int i = 0; i < n; ++i)
    for (int j = std::max(0, i - 2); j <= std::min(n - 1, i + 6); ++j) sm[i] += raw[j];
  return sm;
}

std::vector<std::pair<int, double>> StreamSignals::Highlights(int count, int minGapSec) const {
  std::vector<double> score;
  {
    std::lock_guard lk(m_);
    if (s_.size() < 30) return {};
    score = RawScores();
  }
  return PickPeaks(score, count, minGapSec, 4.0);
}

std::vector<double> StreamSignals::RawScores() const {
  const auto& s = s_;
  if (s.empty()) return {};
  std::vector<double> chat(s.size()), mic(s.size());
  for (size_t i = 0; i < s.size(); ++i) { chat[i] = s[i].chat; mic[i] = s[i].mic; }
  double cm, csd, mm, msd;
  MeanStd(chat, cm, csd);
  MeanStd(mic, mm, msd);
  std::vector<double> score(s.size());
  for (size_t i = 0; i < s.size(); ++i) {
    const double zc = csd > 0 ? std::max(0.0, (chat[i] - cm) / csd) : 0;
    const double zm = msd > 0 ? std::max(0.0, (mic[i] - mm) / msd) : 0;
    score[i] = 1.0 * zc + 0.6 * s[i].hype + 0.8 * zm + 2.5 * s[i].kills + 1.0 * s[i].other + 5.0 * s[i].cmd;
  }
  return score;
}

std::vector<std::pair<int, double>> PickPeaks(const std::vector<double>& score, int count, int minGapSec, double minScore) {
  const int n = (int)score.size();
  // chat and voice react a few seconds after the play, so look a bit behind each second
  std::vector<double> sm(n, 0);
  for (int i = 0; i < n; ++i)
    for (int j = std::max(0, i - 2); j <= std::min(n - 1, i + 6); ++j) sm[i] += score[j];
  std::vector<int> idx(n);
  std::iota(idx.begin(), idx.end(), 0);
  std::sort(idx.begin(), idx.end(), [&](int a, int b) { return sm[a] > sm[b]; });
  std::vector<std::pair<int, double>> out;
  for (int i : idx) {
    if ((int)out.size() >= count || sm[i] < minScore) break;
    bool tooClose = false;
    for (auto& [p, sc] : out)
      if (std::abs(p - i) < minGapSec) { tooClose = true; break; }
    if (!tooClose) out.push_back({i, sm[i]});
  }
  return out;
}

// ===========================================================================
// Loudness of any video's sound, one value per second
// ===========================================================================
bool AudioLoudnessPerSecond(const std::wstring& path, std::vector<float>& out, std::atomic<float>* progress,
                            const std::atomic<bool>* cancel) {
  out.clear();
  com_ptr<IMFSourceReader> r;
  if (FAILED(MFCreateSourceReaderFromURL(path.c_str(), nullptr, r.put()))) return false;
  r->SetStreamSelection((DWORD)MF_SOURCE_READER_ALL_STREAMS, FALSE);
  if (FAILED(r->SetStreamSelection((DWORD)MF_SOURCE_READER_FIRST_AUDIO_STREAM, TRUE))) return false;
  com_ptr<IMFMediaType> t;
  MFCreateMediaType(t.put());
  t->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
  t->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_PCM);
  t->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
  if (FAILED(r->SetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_AUDIO_STREAM, nullptr, t.get()))) return false;
  com_ptr<IMFMediaType> cur;
  r->GetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_AUDIO_STREAM, cur.put());
  const UINT32 ch = std::max<UINT32>(1, MFGetAttributeUINT32(cur.get(), MF_MT_AUDIO_NUM_CHANNELS, 2));
  const UINT32 rate = std::max<UINT32>(8000, MFGetAttributeUINT32(cur.get(), MF_MT_AUDIO_SAMPLES_PER_SECOND, 48000));
  double total = 0;
  PROPVARIANT pv;
  PropVariantInit(&pv);
  if (SUCCEEDED(r->GetPresentationAttribute((DWORD)MF_SOURCE_READER_MEDIASOURCE, MF_PD_DURATION, &pv))) total = pv.uhVal.QuadPart / 1e7;
  PropVariantClear(&pv);

  std::vector<double> sum;
  std::vector<uint32_t> cnt;
  for (;;) {
    if (cancel && cancel->load()) return false;
    DWORD si = 0, flags = 0;
    LONGLONG ts = 0;
    com_ptr<IMFSample> s;
    if (FAILED(r->ReadSample((DWORD)MF_SOURCE_READER_FIRST_AUDIO_STREAM, 0, &si, &flags, &ts, s.put()))) break;
    if (flags & MF_SOURCE_READERF_ENDOFSTREAM) break;
    if (!s) continue;
    com_ptr<IMFMediaBuffer> b;
    if (FAILED(s->ConvertToContiguousBuffer(b.put()))) continue;
    BYTE* p = nullptr;
    DWORD len = 0;
    if (FAILED(b->Lock(&p, nullptr, &len))) continue;
    const auto* pcm = reinterpret_cast<const int16_t*>(p);
    const size_t frames = len / (2 * ch);
    for (size_t f = 0; f < frames; ++f) {
      // AAC priming can put the first samples slightly before 0; a bad timestamp mustn't allocate gigabytes
      const double at = ts / 1e7 + double(f) / rate;
      if (!(at >= 0) || at > 48 * 3600.0) continue;
      const size_t sec = size_t(at);
      if (sec >= sum.size()) { sum.resize(sec + 1, 0); cnt.resize(sec + 1, 0); }
      double v = 0;
      for (UINT32 c = 0; c < ch; ++c) v += pcm[f * ch + c];
      v /= (32768.0 * ch);
      sum[sec] += v * v;
      cnt[sec]++;
    }
    b->Unlock();
    if (progress && total > 0) *progress = float(std::min(1.0, ts / 1e7 / total));
  }
  out.resize(sum.size());
  for (size_t i = 0; i < sum.size(); ++i) out[i] = cnt[i] ? float(std::sqrt(sum[i] / cnt[i])) : 0.f;
  if (progress) *progress = 1.f;
  return !out.empty();
}
