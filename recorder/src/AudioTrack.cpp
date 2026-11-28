#include "AudioTrack.h"

#include <wmcodecdsp.h>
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

bool AudioTrack::Init(bool loopback, int stream, uint32_t kbps, PacketCb cb) {
  client_ = nullptr; capture_ = nullptr; aac_ = nullptr;
  loopback_ = loopback;
  stream_ = stream;
  cb_ = std::move(cb);
  base_ = -1;
  fed_ = 0;

  com_ptr<IMMDeviceEnumerator> en;
  HR_CHECK(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(en.put())),
           "MMDeviceEnumerator");
  com_ptr<IMMDevice> dev;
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
  zeros_.assign(kRate / 10 * kBlock, 0);  // 100 ms of silence
  Log("Audio track %d (%s) ready, AAC %u kbps", stream, loopback ? "desktop" : "mic", kbps);
  return true;
}

void AudioTrack::Start() {
  if (!client_) return;
  running_ = true;
  if (loopback_) base_ = QpcNow();  // loopback is silent until something plays
  client_->Start();
  th_ = std::thread([this] { Loop(); });
}

void AudioTrack::Feed(const BYTE* pcm, UINT32 frames) {
  while (frames > 0) {
    UINT32 n = std::min<UINT32>(frames, kRate / 10);
    com_ptr<IMFMediaBuffer> buf;
    com_ptr<IMFSample> s;
    MFCreateMemoryBuffer(n * kBlock, buf.put());
    BYTE* dst = nullptr;
    buf->Lock(&dst, nullptr, nullptr);
    if (pcm) memcpy(dst, pcm, n * kBlock);
    else memset(dst, 0, n * kBlock);
    buf->Unlock();
    buf->SetCurrentLength(n * kBlock);
    MFCreateSample(s.put());
    s->AddBuffer(buf.get());
    s->SetSampleTime(base_ + fed_ * 10'000'000 / kRate);
    s->SetSampleDuration(int64_t(n) * 10'000'000 / kRate);
    HRESULT hr = aac_->ProcessInput(0, s.get(), 0);
    if (hr == MF_E_NOTACCEPTING) {
      Pull();
      hr = aac_->ProcessInput(0, s.get(), 0);
    }
    Pull();
    fed_ += n;
    frames -= n;
    if (pcm) pcm += n * kBlock;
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
      const int64_t expected = base_ + fed_ * 10'000'000 / kRate;
      const int64_t gap = (int64_t)qpc - expected;
      if (gap > kGap) Feed(nullptr, UINT32(std::min<int64_t>(gap, 10'000'000) * kRate / 10'000'000));
      Feed((flags & AUDCLNT_BUFFERFLAGS_SILENT) ? nullptr : data, frames);
      capture_->ReleaseBuffer(frames);
    }
    if (loopback_ && base_ >= 0) {
      // nothing playing -> loopback delivers nothing; write silence up to "now - 10ms"
      const int64_t behind = QpcNow() - 100'000 - (base_ + fed_ * 10'000'000 / kRate);
      if (behind > 5 * 100'000) Feed(nullptr, UINT32(std::min<int64_t>(behind, 10'000'000) * kRate / 10'000'000));
    }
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
}
