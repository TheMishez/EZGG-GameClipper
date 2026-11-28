#include "AudioTrack.h"

#include <wmcodecdsp.h>
#include <functiondiscoverykeys_devpkey.h>
#include <sstream>
#include <algorithm>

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

// ---------------- AudioTrack ----------------
bool AudioTrack::Init(bool loopback, const std::wstring& deviceId, int stream, uint32_t kbps, float gain, PacketCb cb,
                      MixBus* writeBus, MixBus* readBus) {
  client_ = nullptr;
  capture_ = nullptr;
  aac_ = nullptr;
  loopback_ = loopback;
  stream_ = stream;
  gain_ = gain;
  cb_ = std::move(cb);
  writeBus_ = writeBus;
  readBus_ = readBus;
  base_ = -1;
  recv_ = fed_ = 0;
  pending_.clear();

  com_ptr<IMMDeviceEnumerator> en;
  HR_CHECK(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(en.put())),
           "MMDeviceEnumerator");
  com_ptr<IMMDevice> dev;
  if (!deviceId.empty() && FAILED(en->GetDevice(deviceId.c_str(), dev.put()))) {
    Log("Chosen %s device is unplugged/missing, using Windows default", loopback ? "output" : "mic");
    dev = nullptr;
  }
  if (!dev)
    HR_CHECK(en->GetDefaultAudioEndpoint(loopback ? eRender : eCapture, eConsole, dev.put()),
             loopback ? "default output device" : "default microphone");
  HR_CHECK(dev->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, client_.put_void()), "IAudioClient");

  // Ask Windows to hand us 48 kHz 16-bit stereo no matter what the device runs at.
  WAVEFORMATEX wf{};
  wf.wFormatTag = WAVE_FORMAT_PCM;
  wf.nChannels = 2;
  wf.nSamplesPerSec = kRate;
  wf.wBitsPerSample = 16;
  wf.nBlockAlign = kBlock;
  wf.nAvgBytesPerSec = kRate * kBlock;
  DWORD flags = AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
  if (loopback) flags |= AUDCLNT_STREAMFLAGS_LOOPBACK;
  HR_CHECK(client_->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 2'000'000, 0, &wf, nullptr), "IAudioClient::Initialize");
  HR_CHECK(client_->GetService(IID_PPV_ARGS(capture_.put())), "IAudioCaptureClient");

  if (writeBus_) {
    Log("Mic (%s) mixing into game audio", deviceId.empty() ? "default" : "chosen device");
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
  Log("Audio track %d (%s) ready, AAC %u kbps%s", stream, loopback ? "desktop" : "mic", kbps,
      readBus_ ? " + mic mixed in" : "");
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
  if (readBus_ && !all) {
    const int64_t nowAbs = (QpcNow() / 10'000'000) * kRate + (QpcNow() % 10'000'000) * kRate / 10'000'000;
    const int64_t cutoff = nowAbs - kRate / 10;
    n = std::min(n, cutoff - AbsPos(fed_));
  }
  if (n <= 0) return;
  if (readBus_) readBus_->MixInto(AbsPos(fed_), pending_.data(), UINT32(n));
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
      Pull();
      aac_->ProcessInput(0, s.get(), 0);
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
  while (true) {
    com_ptr<IMFSample> s;
    com_ptr<IMFMediaBuffer> b;
    MFCreateSample(s.put());
    MFCreateMemoryBuffer(size, b.put());
    s->AddBuffer(b.get());
    MFT_OUTPUT_DATA_BUFFER odb{};
    odb.pSample = s.get();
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
  while (running_) {
    Sleep(10);
    UINT32 next = 0;
    while (SUCCEEDED(capture_->GetNextPacketSize(&next)) && next > 0) {
      BYTE* data = nullptr;
      UINT32 frames = 0;
      DWORD flags = 0;
      UINT64 devpos = 0, qpc = 0;
      if (FAILED(capture_->GetBuffer(&data, &frames, &flags, &devpos, &qpc))) break;
      if (base_ < 0) base_ = (int64_t)qpc;
      // keep A/V in sync: fill holes (device hiccups, loopback silence) with zeros
      const int64_t expected = base_ + recv_ * 10'000'000 / kRate;
      const int64_t gap = (int64_t)qpc - expected;
      if (gap > kGap) Feed(nullptr, UINT32(std::min<int64_t>(gap, 10'000'000) * kRate / 10'000'000));
      Feed((flags & AUDCLNT_BUFFERFLAGS_SILENT) ? nullptr : data, frames);
      capture_->ReleaseBuffer(frames);
    }
    if (loopback_ && base_ >= 0) {
      // nothing playing -> loopback delivers nothing; write silence up to "now - 10ms"
      const int64_t behind = QpcNow() - 100'000 - (base_ + recv_ * 10'000'000 / kRate);
      if (behind > 5 * 100'000) Feed(nullptr, UINT32(std::min<int64_t>(behind, 10'000'000) * kRate / 10'000'000));
    }
    Flush(false);  // releases held-back audio once the mic has caught up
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
  cb_ = nullptr;
  pending_.clear();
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
