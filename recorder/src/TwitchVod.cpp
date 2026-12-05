#include "TwitchVod.h"

#include <winhttp.h>

#include <io.h>
#include <propvarutil.h>
#include <algorithm>
#include <cmath>
#include <condition_variable>
#include <fstream>
#include <regex>
#include <sstream>

#include "Exporter.h"  // MakeThumbnail, ThumbPath
#include "JsonUtil.h"
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Collections.h>
#include "Settings.h"  // AppDataDir
#include "Streamer.h"  // AudioLoudnessPerSecond, PickPeaks

using namespace winrt::Windows::Data::Json;

// ---------------------------------------------------------------------------
// HTTP (WinHTTP)
// ---------------------------------------------------------------------------
static HINTERNET HttpSession() {
  static HINTERNET s = [] {
    HINTERNET h = WinHttpOpen(L"Mozilla/5.0 (Windows NT 10.0; Win64; x64) EZGG-Clipper", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                              WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!h) h = WinHttpOpen(L"EZGG-Clipper", WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (h) WinHttpSetTimeouts(h, 10000, 10000, 20000, 30000);
    return h;
  }();
  return s;
}

// GET (body empty) or POST. Response goes to out, or appended to sink. Returns the HTTP status (0 = network error).
static int Http(const std::string& url8, const std::string& body, const std::wstring& headers, std::string* out, FILE* sink,
                const std::atomic<bool>* cancel) {
  const std::wstring url = Wide(url8);
  URL_COMPONENTS uc{};
  uc.dwStructSize = sizeof(uc);
  wchar_t host[256], path[4096];
  uc.lpszHostName = host;
  uc.dwHostNameLength = 256;
  uc.lpszUrlPath = path;
  uc.dwUrlPathLength = 4096;
  uc.dwSchemeLength = (DWORD)-1;
  uc.dwExtraInfoLength = (DWORD)-1;
  if (!WinHttpCrackUrl(url.c_str(), 0, 0, &uc)) return 0;
  std::wstring fullPath(uc.lpszUrlPath, uc.dwUrlPathLength);
  if (uc.lpszExtraInfo) fullPath.append(uc.lpszExtraInfo, uc.dwExtraInfoLength);
  HINTERNET con = WinHttpConnect(HttpSession(), std::wstring(uc.lpszHostName, uc.dwHostNameLength).c_str(), uc.nPort, 0);
  if (!con) return 0;
  HINTERNET req = WinHttpOpenRequest(con, body.empty() ? L"GET" : L"POST", fullPath.c_str(), nullptr, WINHTTP_NO_REFERER,
                                     WINHTTP_DEFAULT_ACCEPT_TYPES, uc.nScheme == INTERNET_SCHEME_HTTPS ? WINHTTP_FLAG_SECURE : 0);
  int status = 0;
  if (req && WinHttpSendRequest(req, headers.empty() ? WINHTTP_NO_ADDITIONAL_HEADERS : headers.c_str(), (DWORD)-1L,
                                body.empty() ? WINHTTP_NO_REQUEST_DATA : (LPVOID)body.data(), (DWORD)body.size(),
                                (DWORD)body.size(), 0) &&
      WinHttpReceiveResponse(req, nullptr)) {
    DWORD code = 0, len = sizeof(code);
    WinHttpQueryHeaders(req, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &code, &len,
                        WINHTTP_NO_HEADER_INDEX);
    status = (int)code;
    std::vector<char> buf(1 << 16);
    for (;;) {
      if (cancel && cancel->load()) { status = 0; break; }
      DWORD n = 0;
      if (!WinHttpReadData(req, buf.data(), (DWORD)buf.size(), &n)) { status = 0; break; }
      if (n == 0) break;
      if (out) out->append(buf.data(), n);
      if (sink && fwrite(buf.data(), 1, n, sink) != n) { status = 0; break; }
    }
  }
  if (req) WinHttpCloseHandle(req);
  WinHttpCloseHandle(con);
  return status;
}

// Twitch's public web client id (the one twitch.tv itself sends)
static const wchar_t* kGqlHeaders = L"Client-Id: kimne78kx3ncx6brgo4mv6wki5h1ko\r\nContent-Type: text/plain;charset=UTF-8\r\n";

static bool Gql(const std::string& body, JsonValue& out) {
  std::string resp;
  for (int attempt = 0; attempt < 3; ++attempt) {
    resp.clear();
    if (Http("https://gql.twitch.tv/gql", body, kGqlHeaders, &resp, nullptr, nullptr) == 200) break;
    Sleep(800 * (attempt + 1));
  }
  return !resp.empty() && JsonValue::TryParse(winrt::to_hstring(resp), out);
}

static IJsonValue At(IJsonValue v, std::initializer_list<const wchar_t*> keys) {
  for (auto k : keys) {
    if (!v || v.ValueType() != JsonValueType::Object) return nullptr;
    auto o = JsonAsObject(v);
    if (!o.HasKey(k)) return nullptr;
    v = o.GetNamedValue(k);
  }
  return v;
}
static std::string S(IJsonValue v) {
  if (!v) return {};
  if (v.ValueType() == JsonValueType::String) return Utf8(std::wstring(v.GetString()));
  if (v.ValueType() == JsonValueType::Number) return std::to_string((long long)v.GetNumber());
  return {};
}
static double N(IJsonValue v) { return v && v.ValueType() == JsonValueType::Number ? v.GetNumber() : 0; }
static std::string Q(const std::string& s) {  // safe inside a GraphQL string literal
  std::string o;
  for (char c : s)
    if (isalnum((unsigned char)c) || c == '_') o += c;
  return o;
}

struct VodInfo {
  std::string id, title, created;
  int length = 0;
};

static bool LatestVod(const std::string& login, VodInfo& v, std::string& err) {
  JsonValue r = nullptr;
  if (!Gql("{\"query\":\"query{user(login:\\\"" + Q(login) +
               "\\\"){videos(first:1,type:ARCHIVE,sort:TIME){edges{node{id title lengthSeconds createdAt}}}}}\"}", r)) {
    err = "Couldn't reach Twitch";
    return false;
  }
  auto edges = At(r, {L"data", L"user", L"videos", L"edges"});
  if (!edges || edges.ValueType() != JsonValueType::Array || JsonAsArray(edges).Size() == 0) {
    err = At(r, {L"data", L"user"}) && At(r, {L"data", L"user"}).ValueType() == JsonValueType::Object
              ? "No past broadcasts on that channel. Turn on \"Store past broadcasts\" in your Twitch settings."
              : "That Twitch channel wasn't found";
    return false;
  }
  auto node = At(JsonAsArray(edges).GetAt(0), {L"node"});
  v.id = S(At(node, {L"id"}));
  v.title = S(At(node, {L"title"}));
  v.created = S(At(node, {L"createdAt"}));
  v.length = (int)N(At(node, {L"lengthSeconds"}));
  return !v.id.empty();
}

static bool VodById(const std::string& id, VodInfo& v, std::string& err) {
  JsonValue r = nullptr;
  if (!Gql("{\"query\":\"query{video(id:\\\"" + Q(id) + "\\\"){id title lengthSeconds createdAt}}\"}", r)) {
    err = "Couldn't reach Twitch";
    return false;
  }
  auto node = At(r, {L"data", L"video"});
  if (!node || node.ValueType() != JsonValueType::Object) {
    err = "That VOD wasn't found (it may be private, subscriber-only or deleted)";
    return false;
  }
  v.id = S(At(node, {L"id"}));
  v.title = S(At(node, {L"title"}));
  v.created = S(At(node, {L"createdAt"}));
  v.length = (int)N(At(node, {L"lengthSeconds"}));
  return true;
}

static bool IsLive(const std::string& login, bool& live) {
  JsonValue r = nullptr;
  if (!Gql("{\"query\":\"query{user(login:\\\"" + Q(login) + "\\\"){stream{id}}}\"}", r)) return false;
  auto st = At(r, {L"data", L"user", L"stream"});
  live = st && st.ValueType() == JsonValueType::Object;
  return true;
}

static std::string UrlEncode(const std::string& s) {
  std::string o;
  char b[4];
  for (unsigned char c : s) {
    if (isalnum(c) || c == '-' || c == '_' || c == '.' || c == '~') o += (char)c;
    else { snprintf(b, sizeof(b), "%%%02X", c); o += b; }
  }
  return o;
}

struct Seg {
  double start = 0, dur = 0;
  std::string url;
};

// want: "chunked" (source), "720p" or "audio_only"
static bool Playlist(const std::string& vodId, const std::string& want, std::vector<Seg>& segs, std::string& err) {
  JsonValue r = nullptr;
  if (!Gql("{\"query\":\"query{videoPlaybackAccessToken(id:\\\"" + Q(vodId) +
               "\\\",params:{platform:\\\"web\\\",playerBackend:\\\"mediaplayer\\\",playerType:\\\"site\\\"}){value signature}}\"}", r)) {
    err = "Couldn't reach Twitch";
    return false;
  }
  const std::string token = S(At(r, {L"data", L"videoPlaybackAccessToken", L"value"}));
  const std::string sig = S(At(r, {L"data", L"videoPlaybackAccessToken", L"signature"}));
  if (token.empty() || sig.empty()) {
    err = "Twitch didn't allow access to that VOD";
    return false;
  }
  std::string master;
  const std::string murl = "https://usher.ttvnw.net/vod/" + Q(vodId) + ".m3u8?sig=" + sig + "&token=" + UrlEncode(token) +
                           "&allow_source=true&allow_audio_only=true&player=twitchweb&playlist_include_framerate=true";
  if (Http(murl, "", L"", &master, nullptr, nullptr) != 200) {
    err = "Twitch didn't send the VOD's video list";
    return false;
  }
  // #EXT-X-STREAM-INF:...,VIDEO="chunked" followed by the variant's URL
  std::string pick, first;
  {
    std::istringstream ss(master);
    std::string line, video;
    bool expectUrl = false;
    while (std::getline(ss, line)) {
      if (!line.empty() && line.back() == '\r') line.pop_back();
      if (line.rfind("#EXT-X-STREAM-INF:", 0) == 0) {
        const size_t p = line.find("VIDEO=\"");
        video = p == std::string::npos ? "" : line.substr(p + 7, line.find('"', p + 7) - p - 7);
        expectUrl = true;
      } else if (expectUrl && !line.empty() && line[0] != '#') {
        expectUrl = false;
        if (first.empty() && video != "audio_only") first = line;
        const bool match = want == "audio_only" ? video == "audio_only" : want == "720p" ? video.rfind("720p", 0) == 0 : video == "chunked";
        if (match && pick.empty()) pick = line;
      }
    }
  }
  if (pick.empty()) pick = first;
  if (pick.empty()) {
    err = "No playable version of that VOD";
    return false;
  }
  std::string media;
  if (Http(pick, "", L"", &media, nullptr, nullptr) != 200) {
    err = "Couldn't load the VOD's playlist";
    return false;
  }
  const std::string base = pick.substr(0, pick.find_last_of('/') + 1);
  std::istringstream ss(media);
  std::string line;
  double t = 0, dur = 0;
  while (std::getline(ss, line)) {
    if (!line.empty() && line.back() == '\r') line.pop_back();
    if (line.rfind("#EXTINF:", 0) == 0) dur = atof(line.c_str() + 8);
    else if (!line.empty() && line[0] != '#') {
      std::string u = line;
      if (auto p = u.find("-unmuted"); p != std::string::npos) u.replace(p, 8, "-muted");  // unmuted parts aren't served
      segs.push_back({t, dur, u.rfind("http", 0) == 0 ? u : base + u});
      t += dur;
    }
  }
  if (segs.empty()) err = "The VOD's playlist was empty";
  return !segs.empty();
}

// Chat replay, second by second. Returns false if Twitch wouldn't give it (the highlights then use sound only).
static bool ChatReplay(const std::string& vodId, int length, const std::function<void(int, const std::string&)>& cb,
                       const std::atomic<bool>& cancel, const std::function<void(float)>& prog) {
  int offset = 0, pages = 0, got = 0;
  while (!cancel && pages++ < 6000) {
    JsonValue r = nullptr;
    const std::string body = "[{\"operationName\":\"VideoCommentsByOffsetOrCursor\",\"variables\":{\"videoID\":\"" + Q(vodId) +
                             "\",\"contentOffsetSeconds\":" + std::to_string(offset) +
                             "},\"extensions\":{\"persistedQuery\":{\"version\":1,\"sha256Hash\":"
                             "\"b70a3591ff0f4e0313d126c6a1502d79a1c02baebb288227c582044aa76adf6a\"}}}]";
    if (!Gql(body, r) || r.ValueType() != JsonValueType::Array || JsonAsArray(r).Size() == 0) return got > 0;
    auto comments = At(JsonAsArray(r).GetAt(0), {L"data", L"video", L"comments"});
    auto edges = At(comments, {L"edges"});
    if (!edges || edges.ValueType() != JsonValueType::Array) return got > 0;
    int last = offset;
    for (auto e : JsonAsArray(edges)) {
      auto node = At(e, {L"node"});
      const int t = (int)N(At(node, {L"contentOffsetSeconds"}));
      std::string text;
      if (auto frags = At(node, {L"message", L"fragments"}); frags && frags.ValueType() == JsonValueType::Array)
        for (auto f : JsonAsArray(frags)) text += S(At(f, {L"text"}));
      if (t >= offset) { cb(t, text); got++; }
      last = std::max(last, t);
    }
    auto more = At(comments, {L"pageInfo", L"hasNextPage"});
    if (!more || more.ValueType() != JsonValueType::Boolean || !more.GetBoolean()) break;
    offset = last + 1;  // next page starts after the newest second we have
    if (length > 0) prog(std::min(1.f, float(offset) / float(length)));
  }
  return got > 0;
}

// ---------------------------------------------------------------------------
// Re-encode a time range of a downloaded .ts into an .mp4 (Twitch's .ts streams
// can't be copied into MP4 as-is, so this decodes and encodes on the GPU).
// ---------------------------------------------------------------------------
static bool TranscodeRange(const std::wstring& in, const std::wstring& out, double a, double b, const std::atomic<bool>& cancel) {
  com_ptr<IMFAttributes> ra;
  MFCreateAttributes(ra.put(), 1);
  ra->SetUINT32(MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING, TRUE);
  com_ptr<IMFSourceReader> r;
  HR_CHECK(MFCreateSourceReaderFromURL(in.c_str(), ra.get(), r.put()), "Open VOD piece");
  const DWORD V = (DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, A = (DWORD)MF_SOURCE_READER_FIRST_AUDIO_STREAM;

  com_ptr<IMFMediaType> nv;
  HR_CHECK(r->GetNativeMediaType(V, 0, nv.put()), "VOD video type");
  UINT32 w = 0, h = 0, fn = 60, fd = 1;
  MFGetAttributeSize(nv.get(), MF_MT_FRAME_SIZE, &w, &h);
  MFGetAttributeRatio(nv.get(), MF_MT_FRAME_RATE, &fn, &fd);
  if (!w || !h) return false;
  w &= ~1u;
  h &= ~1u;
  com_ptr<IMFMediaType> vin;
  MFCreateMediaType(vin.put());
  vin->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
  vin->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
  MFSetAttributeSize(vin.get(), MF_MT_FRAME_SIZE, w, h);
  HR_CHECK(r->SetCurrentMediaType(V, nullptr, vin.get()), "VOD video -> NV12");
  com_ptr<IMFMediaType> vcur;
  r->GetCurrentMediaType(V, vcur.put());

  bool haveAudio = false;
  com_ptr<IMFMediaType> ain, acur;
  MFCreateMediaType(ain.put());
  ain->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
  ain->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_PCM);
  ain->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
  ain->SetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, 48000);
  ain->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS, 2);
  if (SUCCEEDED(r->SetCurrentMediaType(A, nullptr, ain.get())) && SUCCEEDED(r->GetCurrentMediaType(A, acur.put()))) haveAudio = true;
  else r->SetStreamSelection(A, FALSE);

  com_ptr<IMFAttributes> wa;
  MFCreateAttributes(wa.put(), 1);
  wa->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE);
  com_ptr<IMFSinkWriter> wr;
  HR_CHECK(MFCreateSinkWriterFromURL(out.c_str(), nullptr, wa.get(), wr.put()), "Create highlight file");
  // the file exists from here on: no empty or cut-off highlight may stay in the clips folder
  auto fail = [&](const char* what, HRESULT hr) {
    Log("Twitch VOD: %s failed: 0x%08X", what, (unsigned)hr);
    wr = nullptr;
    DeleteFileW(out.c_str());
    return false;
  };
  com_ptr<IMFMediaType> vout;
  MFCreateMediaType(vout.put());
  vout->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
  vout->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264);
  vout->SetUINT32(MF_MT_AVG_BITRATE, h >= 1000 ? 14'000'000 : h >= 700 ? 8'000'000 : 4'000'000);
  vout->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
  MFSetAttributeSize(vout.get(), MF_MT_FRAME_SIZE, w, h);
  MFSetAttributeRatio(vout.get(), MF_MT_FRAME_RATE, fn, fd ? fd : 1);
  MFSetAttributeRatio(vout.get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
  DWORD vs = 0, as = 0;
  if (HRESULT hr = wr->AddStream(vout.get(), &vs); FAILED(hr)) return fail("Add video", hr);
  if (HRESULT hr = wr->SetInputMediaType(vs, vcur.get(), nullptr); FAILED(hr)) return fail("Video encoder input", hr);
  if (haveAudio) {
    com_ptr<IMFMediaType> aout;
    MFCreateMediaType(aout.put());
    aout->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
    aout->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_AAC);
    aout->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
    aout->SetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, 48000);
    aout->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS, 2);
    aout->SetUINT32(MF_MT_AUDIO_AVG_BYTES_PER_SECOND, 24000);
    if (FAILED(wr->AddStream(aout.get(), &as)) || FAILED(wr->SetInputMediaType(as, acur.get(), nullptr))) {
      haveAudio = false;
      r->SetStreamSelection(A, FALSE);
    }
  }
  if (HRESULT hr = wr->BeginWriting(); FAILED(hr)) return fail("BeginWriting(vod)", hr);

  // the piece is only ~30-40 s, so read it from the start: .ts timestamps rarely start at 0
  const int64_t ta = int64_t(a * 1e7), tb = int64_t(b * 1e7);
  bool vDone = false, aDone = !haveAudio;
  int64_t base = -1;  // first timestamp the reader gave us (TS files rarely start at 0)
  bool wroteVideo = false;
  while (!(vDone && aDone)) {
    if (cancel) { wr->Finalize(); wr = nullptr; DeleteFileW(out.c_str()); return false; }
    DWORD si = 0, flags = 0;
    LONGLONG ts = 0;
    com_ptr<IMFSample> s;
    if (HRESULT hr = r->ReadSample((DWORD)MF_SOURCE_READER_ANY_STREAM, 0, &si, &flags, &ts, s.put());
        FAILED(hr) || (flags & MF_SOURCE_READERF_ERROR)) {
      wr->Finalize();
      return fail("Reading the VOD piece", FAILED(hr) ? hr : E_FAIL);
    }
    // the reader numbers streams by the file's order; find out which one this is
    com_ptr<IMFMediaType> mt;
    GUID major{};
    if (SUCCEEDED(r->GetCurrentMediaType(si, mt.put()))) mt->GetGUID(MF_MT_MAJOR_TYPE, &major);
    const bool video = major == MFMediaType_Video;
    if (flags & MF_SOURCE_READERF_ENDOFSTREAM) {
      (video ? vDone : aDone) = true;
      continue;
    }
    if (!s) continue;
    if (base < 0) base = ts;
    const int64_t rel = ts - base;
    if (rel < ta) continue;
    if (rel > tb) {
      (video ? vDone : aDone) = true;
      continue;
    }
    s->SetSampleTime(rel - ta);
    if (HRESULT hr = wr->WriteSample(video ? vs : as, s.get()); FAILED(hr)) {
      wr->Finalize();
      return fail("Writing the highlight", hr);
    }
    if (video) wroteVideo = true;
  }
  if (!wroteVideo) {  // the piece didn't cover the moment: an empty clip is no highlight
    wr->Finalize();
    return fail("Highlight had no video", E_FAIL);
  }
  if (HRESULT hr = wr->Finalize(); FAILED(hr)) return fail("Finalize(vod)", hr);
  return true;
}

static bool Download(const std::vector<Seg>& segs, size_t from, size_t to, const std::wstring& file, const std::atomic<bool>& cancel,
                     const std::function<void(float)>& prog) {
  FILE* f = _wfopen(file.c_str(), L"wb");
  if (!f) return false;
  bool ok = true;
  for (size_t i = from; i < to && ok && !cancel; ++i) {
    int st = 0;
    for (int attempt = 0; attempt < 3 && st != 200; ++attempt) {
      const long pos = ftell(f);
      st = Http(segs[i].url, "", L"", nullptr, f, &cancel);
      if (st != 200) { fseek(f, pos, SEEK_SET); _chsize(_fileno(f), pos); Sleep(500); }
    }
    ok = st == 200;
    if (prog) prog(float(i - from + 1) / float(std::max<size_t>(1, to - from)));
  }
  fclose(f);
  return ok && !cancel;
}

// ---------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------
static std::wstring DoneListPath() { return AppDataDir() + L"\\twitch-vods-done.txt"; }
static bool VodDone(const std::string& id) {
  std::ifstream in(DoneListPath());
  std::string l;
  while (std::getline(in, l))
    if (l == id) return true;
  return false;
}
static void MarkVodDone(const std::string& id) {
  std::ofstream o(DoneListPath(), std::ios::app);
  o << id << "\n";
}

void VodJob::SetStage(const std::string& s, float prog) {
  std::lock_guard lk(m_);
  stage_ = s;
  progress_ = prog;
}

std::string VodJob::Start(const VodJobParams& p) {
  if (running_) return "{\"ok\":false,\"error\":\"Already working on a VOD\"}";
  if (th_.joinable()) th_.join();
  cancel_ = false;
  made_ = 0;
  progress_ = 0;
  {
    std::lock_guard lk(m_);
    stage_ = "Starting";
    error_.clear();
    title_.clear();
  }
  running_ = true;
  th_ = std::thread([this, p] { Run(p); });
  return "{\"ok\":true}";
}

std::string VodJob::Status() {
  std::lock_guard lk(m_);
  std::ostringstream o;
  o << "{\"running\":" << (running_ ? "true" : "false") << ",\"progress\":" << progress_.load() << ",\"made\":" << made_.load()
    << ",\"stage\":\"" << JsonEscape(Wide(stage_)) << "\",\"error\":\"" << JsonEscape(Wide(error_)) << "\",\"title\":\""
    << JsonEscape(Wide(title_)) << "\"}";
  return o.str();
}

void VodJob::Run(VodJobParams p) {
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
  auto fail = [&](const std::string& e) {
    std::lock_guard lk(m_);
    error_ = cancel_ ? "Cancelled" : e;
  };
  wchar_t tmp[MAX_PATH];
  GetTempPathW(MAX_PATH, tmp);
  const std::wstring work = std::wstring(tmp) + L"EZGG-vod";
  CreateDirectoryW(work.c_str(), nullptr);
  std::vector<std::wstring> temps;

  do {
    // 1. which VOD
    SetStage("Finding the VOD", 0.01f);
    VodInfo vod;
    std::string err;
    std::smatch m;
    const std::regex idRe("(?:videos/)?(\\d{6,})");
    if (!p.vodOrUrl.empty() && std::regex_search(p.vodOrUrl, m, idRe)) {
      if (!VodById(m[1].str(), vod, err)) { fail(err); break; }
    } else if (!p.channel.empty()) {
      if (!LatestVod(p.channel, vod, err)) { fail(err); break; }
    } else {
      fail("Type your Twitch channel or paste a VOD link");
      break;
    }
    {
      std::lock_guard lk(m_);
      title_ = vod.title;
    }
    if (p.skipIfDone && VodDone(vod.id)) { fail("Already made highlights for this VOD"); break; }
    const int len = std::max(60, vod.length);
    std::vector<double> chat(len + 1, 0), hype(len + 1, 0), cmd(len + 1, 0);

    // 2. chat replay
    SetStage("Reading the chat replay", 0.03f);
    const bool haveChat = ChatReplay(vod.id, len, [&](int t, const std::string& text) {
      if (t < 0 || t > len) return;
      std::string up = text;
      for (auto& c : up) c = (char)toupper((unsigned char)c);
      chat[t] += 1;
      if (!p.command.empty() && up.rfind(p.command, 0) == 0) cmd[t] += 1;
      for (auto& w : p.hypeWords) {
        bool hit = false;
        if (w.find(' ') != std::string::npos) hit = up.find(w) != std::string::npos;
        else {
          std::istringstream ss(up);
          std::string tok;
          while (!hit && ss >> tok) {
            while (!tok.empty() && !isalnum((unsigned char)tok.back())) tok.pop_back();
            hit = tok == w;
          }
        }
        if (hit) { hype[t] += 1; break; }
      }
    }, cancel_, [&](float f) { SetStage("Reading the chat replay", 0.03f + 0.25f * f); });
    if (cancel_) { fail(""); break; }
    if (!haveChat) Log("Twitch VOD %s: no chat replay, using sound only", vod.id.c_str());

    // 3. sound (audio-only version: small)
    SetStage("Listening to the VOD", 0.3f);
    std::vector<float> loud;
    {
      std::vector<Seg> aseg;
      if (Playlist(vod.id, "audio_only", aseg, err)) {
        const std::wstring af = work + L"\\audio_" + Wide(vod.id) + L".ts";
        temps.push_back(af);
        if (Download(aseg, 0, aseg.size(), af, cancel_, [&](float f) { SetStage("Listening to the VOD", 0.3f + 0.35f * f); })) {
          std::atomic<float> ap{0};
          AudioLoudnessPerSecond(af, loud, &ap, &cancel_);
        }
        DeleteFileW(af.c_str());
      } else if (!haveChat) {
        fail(err);
        break;
      }
    }
    if (cancel_) { fail(""); break; }
    if (!haveChat && loud.empty()) { fail("Couldn't read the chat or the sound of that VOD"); break; }

    // 4. score every second, pick the best moments
    SetStage("Picking the best moments", 0.68f);
    auto meanSd = [](const std::vector<double>& v, double& mean, double& sd) {
      mean = 0;
      for (double x : v) mean += x;
      mean /= std::max<size_t>(1, v.size());
      double acc = 0;
      for (double x : v) acc += (x - mean) * (x - mean);
      sd = v.size() > 1 ? std::sqrt(acc / (v.size() - 1)) : 0;
    };
    double cm, csd;
    meanSd(chat, cm, csd);
    double med = 0, mad = 1e-4;
    if (!loud.empty()) {
      std::vector<float> s = loud;
      std::sort(s.begin(), s.end());
      med = s[s.size() / 2];
      std::vector<float> d(loud.size());
      for (size_t i = 0; i < loud.size(); ++i) d[i] = std::fabs(loud[i] - (float)med);
      std::sort(d.begin(), d.end());
      mad = d[d.size() / 2] * 1.4826 + 1e-4;
    }
    std::vector<double> score(len + 1, 0);
    for (int i = 0; i <= len; ++i) {
      double sc = 0;
      if (haveChat) sc += (csd > 0 ? std::max(0.0, (chat[i] - cm) / csd) : 0) + 0.6 * hype[i] + 5.0 * cmd[i];
      if (i < (int)loud.size() && i >= 3) {
        const double lvl = std::max(0.0, (loud[i] - med) / mad), jump = std::max(0.0, (loud[i] - (loud[i - 3] + loud[i - 2]) / 2.0) / mad);
        sc += (haveChat ? 0.25 : 1.0) * (lvl + 1.5 * jump);
      }
      score[i] = sc;
    }
    auto picks = PickPeaks(score, p.count, 45, haveChat ? 4.0 : 25.0);
    if (picks.empty()) { fail("Nothing stood out in that VOD"); break; }

    // 5. download only those moments, and make clips
    std::vector<Seg> vseg;
    if (!Playlist(vod.id, p.quality == "720p" ? "720p" : "chunked", vseg, err)) { fail(err); break; }
    const std::string day = vod.created.size() >= 10 ? vod.created.substr(0, 10) : "";
    int rank = 0;
    for (auto& [sec, sc] : picks) {
      if (cancel_) break;
      ++rank;
      SetStage("Saving highlight " + std::to_string(rank) + " of " + std::to_string(picks.size()), 0.7f + 0.3f * float(rank - 1) / picks.size());
      const double a = std::max(0.0, sec - 20.0), b = std::min<double>(len, sec + 8.0);
      size_t s0 = 0, s1 = 0;
      for (size_t i = 0; i < vseg.size(); ++i) {
        if (vseg[i].start + vseg[i].dur <= a) s0 = i + 1;
        if (vseg[i].start < b) s1 = i + 1;
      }
      if (s0 >= s1) continue;
      const std::wstring piece = work + L"\\piece_" + Wide(vod.id) + L"_" + std::to_wstring(rank) + L".ts";
      temps.push_back(piece);
      if (!Download(vseg, s0, s1, piece, cancel_, nullptr)) { DeleteFileW(piece.c_str()); continue; }
      wchar_t name[200];
      swprintf_s(name, L"EZClip_%s_Twitch_%s_highlight_%d", Wide(day.empty() ? "vod" : day).c_str(), Wide(vod.id).c_str(), rank);
      std::wstring out = p.outDir + L"\\" + name + L".mp4";
      // running the same VOD again must never replace highlights you already have (maybe starred)
      for (int n = 2; GetFileAttributesW(out.c_str()) != INVALID_FILE_ATTRIBUTES && n < 100; ++n)
        out = p.outDir + L"\\" + name + L" (" + std::to_wstring(n) + L").mp4";
      const double off = vseg[s0].start;
      if (TranscodeRange(piece, out, a - off, b - off, cancel_)) {
        std::ostringstream js;
        js << "{\n  \"game\": \"\",\n  \"tag\": \"Twitch highlight\",\n  \"duration\": " << (b - a)
           << ",\n  \"starred\": false,\n  \"highlight\": " << sc << ",\n  \"twitch\": {\"vod\": \"" << vod.id << "\", \"at\": " << a
           << ", \"title\": \"" << JsonEscape(Wide(vod.title)) << "\"},\n  \"events\": [{\"t\": " << (sec - a) << ", \"type\": \"stream\"}]\n}\n";
        const std::string side = js.str();
        if (FILE* f = _wfopen((out.substr(0, out.size() - 4) + L".json").c_str(), L"wb")) {
          fwrite(side.data(), 1, side.size(), f);
          fclose(f);
        }
        MakeThumbnail(out, ThumbPath(out));
        made_++;
      }
      DeleteFileW(piece.c_str());
    }
    if (cancel_) { fail(""); break; }
    if (made_ > 0) MarkVodDone(vod.id);
    else fail("Couldn't download the moments from Twitch");
    Log("Twitch VOD %s: %d highlight(s)", vod.id.c_str(), made_.load());
  } while (false);

  for (auto& t : temps) DeleteFileW(t.c_str());
  SetStage(made_ > 0 ? "Done" : "Stopped", 1.f);
  running_ = false;
  CoUninitialize();
}

// ---------------------------------------------------------------------------
void LiveWatcher::Start(const std::string& channel, std::function<void()> onEnded) {
  Stop();
  if (channel.empty()) return;
  auto st = std::make_shared<State>();
  {
    std::lock_guard lk(stMtx_);
    st_ = st;
  }
  // detached: a Twitch request can take a minute to time out, and stopping (settings saves,
  // recording start/stop) must not wait for it. The thread only touches its own State.
  std::thread([st, channel, onEnded = std::move(onEnded)] {
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    bool wasLive = false;
    int64_t endedAt = 0;
    for (;;) {
      bool live = false;
      if (IsLive(channel, live)) {
        st->live = live;
        if (live) { wasLive = true; endedAt = 0; }
        else if (wasLive && !endedAt) endedAt = QpcNow();
      }
      std::unique_lock lk(st->m);
      if (!st->running) break;
      // Twitch needs a few minutes to finish the VOD after you go offline
      if (endedAt && QpcNow() - endedAt > 4 * 60 * 10'000'000LL) {
        wasLive = false;
        endedAt = 0;
        Log("Twitch: %s's stream ended, making highlights from the VOD", channel.c_str());
        onEnded();  // under the lock, so it can't run once Stop has returned
      }
      if (st->cv.wait_for(lk, std::chrono::seconds(60), [&] { return !st->running; })) break;
    }
    st->live = false;
    CoUninitialize();
  }).detach();
}

void LiveWatcher::Stop() {
  std::shared_ptr<State> st;
  {
    std::lock_guard lk(stMtx_);
    st.swap(st_);
  }
  if (!st) return;
  {
    std::lock_guard lk(st->m);
    st->running = false;
  }
  st->cv.notify_all();
}
