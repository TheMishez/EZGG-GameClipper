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

  for (auto& it : order) {
    auto& pk = tracks[it.t].packets[it.i];
    if (sinkIdx[it.t] == MAXDWORD) continue;
    com_ptr<IMFMediaBuffer> buf;
    com_ptr<IMFSample> s;
    MFCreateMemoryBuffer((DWORD)pk->data.size(), buf.put());
    BYTE* dst = nullptr;
    buf->Lock(&dst, nullptr, nullptr);
    memcpy(dst, pk->data.data(), pk->data.size());
    buf->Unlock();
    buf->SetCurrentLength((DWORD)pk->data.size());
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

  PROPVARIANT pv;
  InitPropVariantFromInt64(int64_t(startSec * 1e7), &pv);
  r->SetCurrentPosition(GUID_NULL, pv);
  PropVariantClear(&pv);

  HR_CHECK(w->BeginWriting(), "BeginWriting(trim)");
  const int64_t end = int64_t(endSec * 1e7);
  std::vector<bool> done(map.size(), false);
  size_t remaining = map.size();
  int64_t base = -1;
  while (remaining > 0) {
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
    smp->SetSampleTime(ts - base);
    w->WriteSample(map[si], smp.get());
  }
  HR_CHECK(w->Finalize(), "Finalize(trim)");
  return true;
}

}  // namespace ClipWriter
