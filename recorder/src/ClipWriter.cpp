#include "ClipWriter.h"

#include <propvarutil.h>
#include <algorithm>

namespace ClipWriter {

static com_ptr<IMFSinkWriter> OpenSink(const std::wstring& path) {
  com_ptr<IMFAttributes> a;
  MFCreateAttributes(a.put(), 2);
  a->SetUINT32(MF_SINK_WRITER_DISABLE_THROTTLING, TRUE);
  a->SetUINT32(MF_READWRITE_DISABLE_CONVERTERS, TRUE);
  com_ptr<IMFSinkWriter> w;
  HRESULT hr = MFCreateSinkWriterFromURL(path.c_str(), nullptr, a.get(), w.put());
  if (FAILED(hr)) Log("MFCreateSinkWriterFromURL failed: 0x%08X", (unsigned)hr);
  return w;
}

bool Write(const std::wstring& path, std::vector<Track>& tracks, int64_t start) {
  auto w = OpenSink(path);
  if (!w) return false;

  struct Item { int64_t pts; size_t t, i; };
  std::vector<DWORD> sinkIdx(tracks.size(), MAXDWORD);
  std::vector<Item> order;
  for (size_t t = 0; t < tracks.size(); ++t) {
    auto& tr = tracks[t];
    if (!tr.type || tr.packets.empty()) continue;
    DWORD idx = 0;
    if (FAILED(w->AddStream(tr.type.get(), &idx)) || FAILED(w->SetInputMediaType(idx, tr.type.get(), nullptr))) {
      Log("Track %zu rejected by MP4 muxer, skipping it", t);
      continue;
    }
    sinkIdx[t] = idx;
    for (size_t i = 0; i < tr.packets.size(); ++i)
      if (tr.packets[i]->pts >= start) order.push_back({tr.packets[i]->pts, t, i});
  }
  if (order.empty() || sinkIdx[0] == MAXDWORD) {
    Log("Nothing to write");
    return false;
  }
  std::stable_sort(order.begin(), order.end(), [](const Item& a, const Item& b) { return a.pts < b.pts; });
  HR_CHECK(w->BeginWriting(), "BeginWriting");

  std::vector<uint8_t> scratch;
  for (auto& it : order) {
    auto& pk = tracks[it.t].packets[it.i];
    if (sinkIdx[it.t] == MAXDWORD) continue;
    com_ptr<IMFMediaBuffer> buf;
    com_ptr<IMFSample> s;
    const uint8_t* bytes = pk->Bytes(scratch);  // from RAM, or read back from the SSD buffer
    if (!bytes) continue;
    const DWORD n = (DWORD)pk->Size();
    MFCreateMemoryBuffer(n, buf.put());
    BYTE* dst = nullptr;
    buf->Lock(&dst, nullptr, nullptr);
    memcpy(dst, bytes, n);
    buf->Unlock();
    buf->SetCurrentLength(n);
    MFCreateSample(s.put());
    s->AddBuffer(buf.get());
    int64_t dur = pk->dur;
    if (it.t == 0 && it.i + 1 < tracks[0].packets.size())  // real frame spacing (VFR safe)
      dur = std::max<int64_t>(1, tracks[0].packets[it.i + 1]->pts - pk->pts);
    s->SetSampleTime(pk->pts - start);
    s->SetSampleDuration(dur);
    if (pk->key) s->SetUINT32(MFSampleExtension_CleanPoint, TRUE);
    HRESULT hr = w->WriteSample(sinkIdx[it.t], s.get());
    if (FAILED(hr)) {
      Log("WriteSample failed: 0x%08X", (unsigned)hr);
      w->Finalize();
      DeleteFileW(path.c_str());
      return false;
    }
  }
  HR_CHECK(w->Finalize(), "Finalize");
  return true;
}

bool Trim(const std::wstring& in, const std::wstring& out, double startSec, double endSec) {
  if (endSec <= startSec) return false;
  return Concat(in, out, {{startSec, endSec}});
}

bool Concat(const std::wstring& in, const std::wstring& out, const std::vector<std::pair<double, double>>& ranges,
            std::atomic<float>* progress, const std::atomic<bool>* cancel) {
  if (ranges.empty()) return false;
  com_ptr<IMFSourceReader> r;
  HR_CHECK(MFCreateSourceReaderFromURL(in.c_str(), nullptr, r.put()), "Open clip");
  auto w = OpenSink(out);
  if (!w) return false;

  std::vector<DWORD> map;
  for (DWORD s = 0;; ++s) {
    com_ptr<IMFMediaType> nt;
    HRESULT hr = r->GetNativeMediaType(s, 0, nt.put());
    if (hr == MF_E_INVALIDSTREAMNUMBER) break;
    if (FAILED(hr)) { map.push_back(MAXDWORD); continue; }
    r->SetStreamSelection(s, TRUE);
    r->SetCurrentMediaType(s, nullptr, nt.get());  // native = compressed passthrough
    DWORD o = MAXDWORD;
    if (FAILED(w->AddStream(nt.get(), &o)) || FAILED(w->SetInputMediaType(o, nt.get(), nullptr))) o = MAXDWORD;
    map.push_back(o);
  }
  if (map.empty()) return false;
  HR_CHECK(w->BeginWriting(), "BeginWriting(concat)");

  double total = 0, doneSec = 0;
  for (auto& [a, b] : ranges) total += std::max(0.0, b - a);
  int64_t cursor = 0;  // output time where the next range starts
  for (auto& [startSec, endSec] : ranges) {
    if (endSec <= startSec) continue;
    PROPVARIANT pv;
    InitPropVariantFromInt64(int64_t(startSec * 1e7), &pv);
    r->SetCurrentPosition(GUID_NULL, pv);
    PropVariantClear(&pv);
    const int64_t end = int64_t(endSec * 1e7);
    std::vector<bool> done(map.size(), false);
    size_t remaining = map.size();
    int64_t base = -1, lastOut = cursor;
    while (remaining > 0) {
      if (cancel && cancel->load()) { w->Finalize(); DeleteFileW(out.c_str()); return false; }
      DWORD si = 0, flags = 0;
      LONGLONG ts = 0;
      com_ptr<IMFSample> smp;
      if (FAILED(r->ReadSample(MF_SOURCE_READER_ANY_STREAM, 0, &si, &flags, &ts, smp.put()))) break;
      if (si >= map.size()) continue;
      if ((flags & MF_SOURCE_READERF_ENDOFSTREAM) || ts > end) {
        if (!done[si]) { done[si] = true; remaining--; }
        continue;
      }
      if (!smp || done[si] || map[si] == MAXDWORD) continue;
      if (base < 0) base = ts;
      if (ts < base) continue;
      const int64_t outTs = cursor + (ts - base);
      smp->SetSampleTime(outTs);
      LONGLONG d = 0;
      smp->GetSampleDuration(&d);
      lastOut = std::max<int64_t>(lastOut, outTs + d);
      w->WriteSample(map[si], smp.get());
      if (progress && total > 0) *progress = float((doneSec + double(ts - base) / 1e7) / total);
    }
    cursor = lastOut;
    doneSec += endSec - startSec;
  }
  HR_CHECK(w->Finalize(), "Finalize(concat)");
  if (progress) *progress = 1.f;
  return true;
}

}  // namespace ClipWriter
