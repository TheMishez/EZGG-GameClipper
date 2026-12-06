#include "AudioTrack.h"

#include <wmcodecdsp.h>
#include <audioclientactivationparams.h>
#include <functiondiscoverykeys_devpkey.h>
#include <sstream>
#include <algorithm>
#include <cmath>

static com_ptr<IMFMediaType> PcmType() {
  com_ptr<IMFMediaType> t;
  MFCreateMediaType(t.put());
  t->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
  t->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_PCM);
  t->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
  t->SetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, 48000);
  t->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS, 2);
  t->SetUINT32(MF_MT_AUDIO_BLOCK_ALIGNMENT, 4);
  t->SetUINT32(MF_MT_AUDIO_AVG_BYTES_PER_SECOND, 48000 * 4);
  return t;
}

// ---------------- MixBus ----------------
void MixBus::Reset() {
  std::lock_guard lk(m_);
  std::fill(ring_.begin(), ring_.end(), int16_t(0));
  first_ = end_ = -1;
}

void MixBus::Write(int64_t absStart, const int16_t* pcm, uint32_t frames, float gain) {
  std::lock_guard lk(m_);
  if (first_ < 0) first_ = absStart;
  for (uint32_t i = 0; i < frames; ++i) {
    const size_t slot = size_t(((absStart + i) % kFrames + kFrames) % kFrames) * 2;
    for (int c = 0; c < 2; ++c) {
      float v = pcm ? pcm[i * 2 + c] * gain : 0.f;
      ring_[slot + c] = int16_t(std::clamp(v, -32768.f, 32767.f));
    }
  }
  end_ = std::max(end_, absStart + int64_t(frames));
}

void MixBus::MixInto(int64_t absStart, int16_t* dst, uint32_t frames) {
  std::lock_guard lk(m_);
  if (end_ < 0) return;
  const int64_t lo = std::max(first_, end_ - kFrames);
  for (uint32_t i = 0; i < frames; ++i) {
    const int64_t a = absStart + i;
    if (a < lo || a >= end_) continue;  // mic has no audio for this instant
    const size_t slot = size_t((a % kFrames + kFrames) % kFrames) * 2;
    for (int c = 0; c < 2; ++c) {
      int v = int(dst[i * 2 + c]) + ring_[slot + c];
      dst[i * 2 + c] = int16_t(std::clamp(v, -32768, 32767));
    }
  }
}

// ---------------- default-device watcher ----------------
static std::atomic<uint32_t> g_defaultGen{0};

struct DeviceNotifier : winrt::implements<DeviceNotifier, IMMNotificationClient> {
  HRESULT STDMETHODCALLTYPE OnDefaultDeviceChanged(EDataFlow, ERole role, LPCWSTR) override {
    if (role == eConsole) g_defaultGen++;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE OnDeviceStateChanged(LPCWSTR, DWORD) override { return S_OK; }
  HRESULT STDMETHODCALLTYPE OnDeviceAdded(LPCWSTR) override { return S_OK; }
  HRESULT STDMETHODCALLTYPE OnDeviceRemoved(LPCWSTR) override { return S_OK; }
  HRESULT STDMETHODCALLTYPE OnPropertyValueChanged(LPCWSTR, const PROPERTYKEY) override { return S_OK; }
};

void StartAudioDeviceWatcher() {
  static com_ptr<IMMDeviceEnumerator> en;
  static com_ptr<IMMNotificationClient> notifier;
  if (en) return;
  if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(en.put())))) return;
  notifier = winrt::make_self<DeviceNotifier>().as<IMMNotificationClient>();
  en->RegisterEndpointNotificationCallback(notifier.get());
}

// ---------------- process loopback activation ----------------
struct ActivateHandler
    : winrt::implements<ActivateHandler, IActivateAudioInterfaceCompletionHandler, ::IAgileObject> {
  HANDLE done = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  HRESULT hr = E_FAIL;
  com_ptr<IAudioClient> client;
  ~ActivateHandler() { CloseHandle(done); }
  HRESULT STDMETHODCALLTYPE ActivateCompleted(IActivateAudioInterfaceAsyncOperation* op) override {
    com_ptr<::IUnknown> unk;
    HRESULT act = E_FAIL;
    hr = op->GetActivateResult(&act, unk.put());
    if (SUCCEEDED(hr)) hr = act;
    if (SUCCEEDED(hr) && unk) client = unk.as<IAudioClient>();
    SetEvent(done);
    return S_OK;
  }
};

static com_ptr<IAudioClient> ActivateProcessLoopback(DWORD pid, bool include) {
  AUDIOCLIENT_ACTIVATION_PARAMS p{};
  p.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
  p.ProcessLoopbackParams.TargetProcessId = pid;
  p.ProcessLoopbackParams.ProcessLoopbackMode =
      include ? PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE : PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE;
  PROPVARIANT pv{};
  pv.vt = VT_BLOB;
  pv.blob.cbSize = sizeof(p);
  pv.blob.pBlobData = reinterpret_cast<BYTE*>(&p);

  auto handler = winrt::make_self<ActivateHandler>();
  com_ptr<IActivateAudioInterfaceAsyncOperation> op;
  HRESULT hr = ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, __uuidof(IAudioClient), &pv,
                                           handler.get(), op.put());
  if (FAILED(hr)) {
    Log("Process loopback activation failed: 0x%08X (needs Windows 10 2004+)", (unsigned)hr);
    return nullptr;
  }
  WaitForSingleObject(handler->done, 5000);
  if (FAILED(handler->hr)) Log("Process loopback for pid %lu failed: 0x%08X", pid, (unsigned)handler->hr);
  return handler->client;
}

// ---------------- AudioTrack ----------------
bool AudioTrack::OpenClient() {
  client_ = nullptr;
  capture_ = nullptr;
  defaultGen_ = g_defaultGen.load();

  const bool process = src_.kind == AudioSource::ProcessInclude || src_.kind == AudioSource::ProcessExclude;
  if (process) {
    client_ = ActivateProcessLoopback(src_.pid, src_.kind == AudioSource::ProcessInclude);
    if (!client_) return false;
  } else {
    const bool mic = src_.kind == AudioSource::Mic;
    com_ptr<IMMDeviceEnumerator> en;
    HR_CHECK(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(en.put())),
             "MMDeviceEnumerator");
    com_ptr<IMMDevice> dev;
    if (!src_.deviceId.empty() && FAILED(en->GetDevice(src_.deviceId.c_str(), dev.put()))) {
      Log("Chosen %s device is unplugged/missing, using Windows default", src_.label);
      dev = nullptr;
    }
    if (!dev) HR_CHECK(en->GetDefaultAudioEndpoint(mic ? eCapture : eRender, eConsole, dev.put()), src_.label);
    HR_CHECK(dev->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, client_.put_void()), "IAudioClient");
  }

  // Ask Windows for 48 kHz 16-bit stereo no matter what the device runs at.
  WAVEFORMATEX wf{};
  wf.wFormatTag = WAVE_FORMAT_PCM;
  wf.nChannels = 2;
  wf.nSamplesPerSec = kRate;
  wf.wBitsPerSample = 16;
  wf.nBlockAlign = kBlock;
  wf.nAvgBytesPerSec = kRate * kBlock;
  DWORD flags = AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
  if (loopback_) flags |= AUDCLNT_STREAMFLAGS_LOOPBACK;
  if (process) flags |= AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
  HR_CHECK(client_->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 2'000'000, 0, &wf, nullptr), "IAudioClient::Initialize");
  if (process) {
    if (!event_) event_ = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    client_->SetEventHandle(event_);
  }
  HR_CHECK(client_->GetService(IID_PPV_ARGS(capture_.put())), "IAudioCaptureClient");
  return true;
}

bool AudioTrack::Init(const AudioSource& src, int stream, uint32_t kbps, float gain, PacketCb cb, MixBus* writeBus,
                      std::vector<MixBus*> readBuses) {
  aac_ = nullptr;
  outSample_ = nullptr;
  outBuf_ = nullptr;
  outSize_ = 0;
  encodeErrLogged_ = false;
  src_ = src;
  loopback_ = src.kind != AudioSource::Mic;
  stream_ = stream;
  gain_ = gain;
  cb_ = std::move(cb);
  writeBus_ = writeBus;
  readBuses_ = std::move(readBuses);
  base_ = -1;
  recv_ = fed_ = 0;
  pending_.clear();

  if (!OpenClient()) return false;

  if (writeBus_) {
    Log("Audio source '%s' mixing into game audio", src_.label);
    return true;  // bus mode: no encoder, no track
  }

  // AAC encoder
  HR_CHECK(CoCreateInstance(CLSID_AACMFTEncoder, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(aac_.put())),
           "AAC encoder");
  auto in = PcmType();
  com_ptr<IMFMediaType> out;
  MFCreateMediaType(out.put());
  out->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
  out->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_AAC);
  out->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
  out->SetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, 48000);
  out->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS, 2);
  out->SetUINT32(MF_MT_AUDIO_AVG_BYTES_PER_SECOND, kbps * 1000 / 8);
  out->SetUINT32(MF_MT_AAC_PAYLOAD_TYPE, 0);
  out->SetUINT32(MF_MT_AAC_AUDIO_PROFILE_LEVEL_INDICATION, 0x29);
  if (FAILED(aac_->SetInputType(0, in.get(), 0)) || FAILED(aac_->SetOutputType(0, out.get(), 0))) {
    // some Windows builds want output first
    HR_CHECK(aac_->SetOutputType(0, out.get(), 0), "AAC SetOutputType");
    HR_CHECK(aac_->SetInputType(0, in.get(), 0), "AAC SetInputType");
  }
  aac_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
  aac_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
  Log("Audio track %d (%s) ready, AAC %u kbps, %zu source(s) mixed in", stream, src_.label, kbps, readBuses_.size());
  return true;
}

void AudioTrack::Start() {
  if (!client_) return;
  running_ = true;
  if (loopback_) base_ = QpcNow();  // loopback is silent until something plays
  client_->Start();
  th_ = std::thread([this] { Loop(); });
}

int64_t AudioTrack::AbsPos(int64_t frameOffset) const {
  return (base_ / 10'000'000) * kRate + (base_ % 10'000'000) * kRate / 10'000'000 + frameOffset;
}

void AudioTrack::Feed(const BYTE* pcm, UINT32 frames) {
  if (frames == 0) return;
  std::vector<int16_t> monoBuf;
  if (src_.kind == AudioSource::Mic && pcm) {
    const bool pttUp = src_.pttVk && !(GetAsyncKeyState((int)src_.pttVk) & 0x8000);
    if (pttUp || (src_.muted && src_.muted->load())) {
      pcm = nullptr;  // silence keeps the timeline intact
    } else if (src_.mono) {
      auto s = reinterpret_cast<const int16_t*>(pcm);
      monoBuf.resize(size_t(frames) * 2);
      for (UINT32 i = 0; i < frames; ++i)
        monoBuf[i * 2] = monoBuf[i * 2 + 1] = int16_t((int(s[i * 2]) + s[i * 2 + 1]) / 2);
      pcm = reinterpret_cast<const BYTE*>(monoBuf.data());
    }
  }
  if (levelCb_) {
    float rms = 0;
    if (pcm) {
      auto sp = reinterpret_cast<const int16_t*>(pcm);
      double acc = 0;
      for (size_t i = 0; i < size_t(frames) * 2; ++i) acc += double(sp[i]) * sp[i];
      rms = float(std::sqrt(acc / (double(frames) * 2)) / 32768.0 * gain_);
    }
    levelCb_(QpcNow(), rms);
  }
  if (writeBus_) {  // mic -> bus, nothing else
    writeBus_->Write(AbsPos(recv_), reinterpret_cast<const int16_t*>(pcm), frames, gain_);
    recv_ += frames;
    fed_ = recv_;
    return;
  }
  const size_t old = pending_.size();
  pending_.resize(old + size_t(frames) * 2);
  int16_t* dst = pending_.data() + old;
  if (!pcm) {
    std::fill(dst, dst + size_t(frames) * 2, int16_t(0));
  } else {
    auto src = reinterpret_cast<const int16_t*>(pcm);
    for (size_t i = 0; i < size_t(frames) * 2; ++i)
      dst[i] = gain_ == 1.0f ? src[i] : int16_t(std::clamp(src[i] * gain_, -32768.f, 32767.f));
  }
  recv_ += frames;
  Flush(false);
}

// Encode pending audio. With a mic bus we hold back the newest 100 ms so the
// mic (which arrives on its own thread) is always there to mix in.
void AudioTrack::Flush(bool all) {
  if (!aac_ || pending_.empty()) return;
  int64_t n = int64_t(pending_.size() / 2);
  if (!readBuses_.empty() && !all) {
    const int64_t nowAbs = (QpcNow() / 10'000'000) * kRate + (QpcNow() % 10'000'000) * kRate / 10'000'000;
    const int64_t cutoff = nowAbs - kRate / 10;
    n = std::min(n, cutoff - AbsPos(fed_));
  }
  if (n <= 0) return;
  for (auto* bus : readBuses_) bus->MixInto(AbsPos(fed_), pending_.data(), UINT32(n));
  Encode(pending_.data(), UINT32(n));
  pending_.erase(pending_.begin(), pending_.begin() + size_t(n) * 2);
}

void AudioTrack::Encode(const int16_t* pcm, UINT32 frames) {
  while (frames > 0) {
    UINT32 n = std::min<UINT32>(frames, kRate / 10);
    com_ptr<IMFMediaBuffer> buf;
    com_ptr<IMFSample> s;
    MFCreateMemoryBuffer(n * kBlock, buf.put());
    BYTE* dst = nullptr;
    buf->Lock(&dst, nullptr, nullptr);
    memcpy(dst, pcm, n * kBlock);
    buf->Unlock();
    buf->SetCurrentLength(n * kBlock);
    MFCreateSample(s.put());
    s->AddBuffer(buf.get());
    s->SetSampleTime(base_ + fed_ * 10'000'000 / kRate);
    s->SetSampleDuration(int64_t(n) * 10'000'000 / kRate);
    HRESULT hr = aac_->ProcessInput(0, s.get(), 0);
    if (hr == MF_E_NOTACCEPTING) {
      Pull();  // make room, then try once more
      hr = aac_->ProcessInput(0, s.get(), 0);
    }
    if (FAILED(hr) && !encodeErrLogged_) {  // this chunk is lost: say so once instead of silently drifting
      Log("Audio '%s': encoder refused %u frames (0x%08X)", src_.label, n, (unsigned)hr);
      encodeErrLogged_ = true;
    }
    Pull();
    fed_ += n;
    frames -= n;
    pcm += n * 2;
  }
}

void AudioTrack::Pull() {
  MFT_OUTPUT_STREAM_INFO info{};
  aac_->GetOutputStreamInfo(0, &info);
  const DWORD size = std::max<DWORD>(info.cbSize, 8192);
  // one output sample reused (this runs every 10 ms per track; the bytes are copied into each packet)
  if (!outSample_ || outSize_ < size) {
    outSample_ = nullptr;
    outBuf_ = nullptr;
    if (FAILED(MFCreateSample(outSample_.put())) || FAILED(MFCreateMemoryBuffer(size, outBuf_.put()))) {
      outSample_ = nullptr;
      outBuf_ = nullptr;
      return;
    }
    outSample_->AddBuffer(outBuf_.get());
    outSize_ = size;
  }
  IMFSample* s = outSample_.get();
  IMFMediaBuffer* b = outBuf_.get();
  while (true) {
    b->SetCurrentLength(0);
    MFT_OUTPUT_DATA_BUFFER odb{};
    odb.pSample = s;
    DWORD status = 0;
    HRESULT hr = aac_->ProcessOutput(0, 1, &odb, &status);
    if (odb.pEvents) odb.pEvents->Release();
    if (FAILED(hr)) break;  // MF_E_TRANSFORM_NEED_MORE_INPUT
    auto pkt = std::make_shared<Packet>();
    pkt->stream = stream_;
    pkt->key = true;
    LONGLONG t = 0, d = 0;
    s->GetSampleTime(&t);
    s->GetSampleDuration(&d);
    pkt->pts = t;
    pkt->dur = d > 0 ? d : 1024LL * 10'000'000 / kRate;
    BYTE* p = nullptr;
    DWORD len = 0;
    if (SUCCEEDED(b->Lock(&p, nullptr, &len))) {
      pkt->data.assign(p, p + len);
      b->Unlock();
    }
    if (!pkt->data.empty() && cb_) cb_(pkt);
  }
}

void AudioTrack::Loop() {
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);
  constexpr int64_t kGap = 200'000;  // 20 ms
  const bool followsDefault =
      src_.deviceId.empty() && (src_.kind == AudioSource::Device || src_.kind == AudioSource::Mic);
  int64_t retryAt = 0;
  while (running_) {
    if (event_ && capture_) WaitForSingleObject(event_, 10);
    else Sleep(10);

    // headset swapped / default changed / device unplugged -> reopen, keep the timeline
    if (capture_ && followsDefault && g_defaultGen.load() != defaultGen_) {
      Log("Default %s device changed, switching", src_.label);
      client_->Stop();
      capture_ = nullptr;
    }
    if (!capture_ && QpcNow() >= retryAt) {
      if (OpenClient() && SUCCEEDED(client_->Start())) Log("Audio source '%s' reopened", src_.label);
      else { capture_ = nullptr; retryAt = QpcNow() + 20'000'000; }  // try again in 2 s
    }

    UINT32 next = 0;
    HRESULT hr = capture_ ? capture_->GetNextPacketSize(&next) : E_FAIL;
    if (hr == AUDCLNT_E_DEVICE_INVALIDATED) {
      Log("Audio device for '%s' went away", src_.label);
      capture_ = nullptr;
    }
    while (capture_ && SUCCEEDED(hr) && next > 0) {
      BYTE* data = nullptr;
      UINT32 frames = 0;
      DWORD flags = 0;
      UINT64 devpos = 0, qpc = 0;
      if (FAILED(capture_->GetBuffer(&data, &frames, &flags, &devpos, &qpc))) break;
      if (qpc == 0) qpc = QpcNow() - int64_t(frames) * 10'000'000 / kRate;  // some virtual devices omit it
      if (base_ < 0) base_ = (int64_t)qpc;
      // keep A/V in sync: fill holes (device hiccups, loopback silence) with zeros
      const int64_t expected = base_ + recv_ * 10'000'000 / kRate;
      const int64_t gap = (int64_t)qpc - expected;
      if (gap > kGap) Feed(nullptr, UINT32(std::min<int64_t>(gap, 10'000'000) * kRate / 10'000'000));
      Feed((flags & AUDCLNT_BUFFERFLAGS_SILENT) ? nullptr : data, frames);
      capture_->ReleaseBuffer(frames);
      hr = capture_->GetNextPacketSize(&next);
    }
    if (loopback_ && base_ >= 0) {
      // nothing playing (or device gone) -> write silence up to "now - 10ms"
      const int64_t behind = QpcNow() - 100'000 - (base_ + recv_ * 10'000'000 / kRate);
      if (behind > 5 * 100'000) Feed(nullptr, UINT32(std::min<int64_t>(behind, 10'000'000) * kRate / 10'000'000));
    }
    Flush(false);  // releases held-back audio once the mixed-in sources have caught up
  }
  CoUninitialize();
}

com_ptr<IMFMediaType> AudioTrack::OutputType() {
  if (!aac_) return nullptr;
  com_ptr<IMFMediaType> cur, copy;
  if (FAILED(aac_->GetOutputCurrentType(0, cur.put()))) return nullptr;
  MFCreateMediaType(copy.put());
  cur->CopyAllItems(copy.get());
  return copy;
}

void AudioTrack::Stop() {
  running_ = false;
  if (th_.joinable()) th_.join();
  if (client_) client_->Stop();
  capture_ = nullptr;
  client_ = nullptr;
  aac_ = nullptr;
  outSample_ = nullptr;
  outBuf_ = nullptr;
  outSize_ = 0;
  cb_ = nullptr;
  pending_.clear();
  if (event_) { CloseHandle(event_); event_ = nullptr; }
}

static void AppendDevices(IMMDeviceEnumerator* en, EDataFlow flow, std::ostringstream& o) {
  std::wstring defId;
  {
    com_ptr<IMMDevice> d;
    LPWSTR id = nullptr;
    if (SUCCEEDED(en->GetDefaultAudioEndpoint(flow, eConsole, d.put())) && SUCCEEDED(d->GetId(&id))) {
      defId = id;
      CoTaskMemFree(id);
    }
  }
  o << "[";
  com_ptr<IMMDeviceCollection> col;
  UINT n = 0;
  if (SUCCEEDED(en->EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE, col.put()))) col->GetCount(&n);
  bool first = true;
  for (UINT i = 0; i < n; ++i) {
    com_ptr<IMMDevice> d;
    LPWSTR id = nullptr;
    if (FAILED(col->Item(i, d.put())) || FAILED(d->GetId(&id))) continue;
    std::wstring wid = id;
    CoTaskMemFree(id);
    std::wstring name = L"Unknown device";
    com_ptr<IPropertyStore> ps;
    if (SUCCEEDED(d->OpenPropertyStore(STGM_READ, ps.put()))) {
      PROPVARIANT pv;
      PropVariantInit(&pv);
      if (SUCCEEDED(ps->GetValue(PKEY_Device_FriendlyName, &pv)) && pv.vt == VT_LPWSTR) name = pv.pwszVal;
      PropVariantClear(&pv);
    }
    o << (first ? "" : ",") << "{\"id\":\"" << JsonEscape(wid) << "\",\"name\":\"" << JsonEscape(name)
      << "\",\"default\":" << (wid == defId ? "true" : "false") << "}";
    first = false;
  }
  o << "]";
}

std::string ListAudioDevicesJson() {
  com_ptr<IMMDeviceEnumerator> en;
  if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(en.put()))))
    return "{\"outputs\":[],\"inputs\":[]}";
  std::ostringstream o;
  o << "{\"outputs\":";
  AppendDevices(en.get(), eRender, o);
  o << ",\"inputs\":";
  AppendDevices(en.get(), eCapture, o);
  o << "}";
  return o.str();
}
