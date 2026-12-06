#include "ClipWriter.h"

#include <propvarutil.h>
#include <algorithm>

#include "H264Fix.h"
#include "Settings.h"

#include <share.h>

namespace ClipWriter {

// Some hardware H.264 encoders hand out a header (SPS) that doesn't match the frames they make, and then no
// player can decode the file. Check the header against the first frames and correct it if needed.
static void FixH264Header(com_ptr<IMFMediaType>& type, const std::vector<PacketPtr>& packets, int64_t start, bool webcam) {
  GUID sub{};
  UINT32 sz = 0;
  if (!type || FAILED(type->GetGUID(MF_MT_SUBTYPE, &sub)) || sub != MFVideoFormat_H264) return;
  if (FAILED(type->GetBlobSize(MF_MT_MPEG_SEQUENCE_HEADER, &sz)) || !sz) return;
  std::vector<uint8_t> hdr(sz);
  if (FAILED(type->GetBlob(MF_MT_MPEG_SEQUENCE_HEADER, hdr.data(), sz, nullptr))) return;
  std::vector<std::pair<const uint8_t*, size_t>> ps, frames;
  h264fix::SplitNals(hdr.data(), hdr.size(), false, ps);
  const uint8_t *sps = nullptr, *pps = nullptr;
  size_t sl = 0, pl = 0;
  for (auto& x : ps) {
    if ((x.first[0] & 31) == 7 && !sps) { sps = x.first; sl = x.second; }
    if ((x.first[0] & 31) == 8 && !pps) { pps = x.first; pl = x.second; }
  }
  if (!sps || !pps) return;
  std::vector<std::vector<uint8_t>> keep;  // copies of the first frames (packets may live on disk)
  keep.reserve(150);
  for (const auto& pk : packets) {
    if (keep.size() >= 150) break;
    if (pk->pts < start || (keep.empty() && !pk->key)) continue;
    std::vector<uint8_t> scratch;
    const uint8_t* b = pk->Bytes(scratch);
    if (!b) continue;
    keep.emplace_back(b, b + pk->Size());
  }
  for (const auto& k : keep) {
    std::vector<std::pair<const uint8_t*, size_t>> nals;
    const bool annexB = k.size() > 4 && k[0] == 0 && k[1] == 0 && (k[2] == 1 || (k[2] == 0 && k[3] == 1));
    h264fix::SplitNals(k.data(), k.size(), !annexB, nals);
    for (auto& x : nals)
      if ((x.first[0] & 31) == 1 || (x.first[0] & 31) == 5) { frames.push_back(x); break; }
  }
  auto fixed = h264fix::FixSps(sps, sl, pps, pl, frames);
  if (webcam) {
    // The generic repair can also arrive at the ambiguous four-bit header.
    auto corrected = h264fix::FixWebcamPocWidth(
        fixed ? fixed->data() : sps, fixed ? fixed->size() : sl, pps, pl, frames);
    if (corrected) fixed = std::move(corrected);
  }
  if (!fixed) return;
  std::vector<uint8_t> out;
  const uint8_t sc[4] = {0, 0, 0, 1};
  out.insert(out.end(), sc, sc + 4);
  out.insert(out.end(), fixed->begin(), fixed->end());
  for (auto& x : ps)
    if ((x.first[0] & 31) != 7) { out.insert(out.end(), sc, sc + 4); out.insert(out.end(), x.first, x.first + x.second); }
  com_ptr<IMFMediaType> t2;
  if (FAILED(MFCreateMediaType(t2.put())) || FAILED(type->CopyAllItems(t2.get()))) return;
  t2->SetBlob(MF_MT_MPEG_SEQUENCE_HEADER, out.data(), UINT32(out.size()));
  type = t2;
  Log("Clip: the encoder's H.264 header didn't match its frames; corrected it");
}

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

bool Write(const std::wstring& path, std::vector<Track>& tracks, int64_t start, bool webcam) {
  auto w = OpenSink(path);
  if (!w) return false;
  // the sink has already created the file: never leave an empty or half-written .mp4 in the library
  auto fail = [&](const char* what, HRESULT hr) {
    if (what) Log("%s failed: 0x%08X", what, (unsigned)hr);
    w = nullptr;
    DeleteFileW(path.c_str());
    return false;
  };

  struct Item { int64_t pts; size_t t, i; };
  std::vector<DWORD> sinkIdx(tracks.size(), MAXDWORD);
  std::vector<Item> order;
  for (size_t t = 0; t < tracks.size(); ++t) {
    auto& tr = tracks[t];
    if (!tr.type || tr.packets.empty()) continue;
    FixH264Header(tr.type, tr.packets, start, webcam);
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
    return fail(nullptr, S_OK);
  }
  std::stable_sort(order.begin(), order.end(), [](const Item& a, const Item& b) { return a.pts < b.pts; });
  if (HRESULT hr = w->BeginWriting(); FAILED(hr)) return fail("BeginWriting", hr);

  std::vector<uint8_t> scratch;
  for (auto& it : order) {
    auto& pk = tracks[it.t].packets[it.i];
    if (sinkIdx[it.t] == MAXDWORD) continue;
    com_ptr<IMFMediaBuffer> buf;
    com_ptr<IMFSample> s;
    const uint8_t* bytes = pk->Bytes(scratch);  // from RAM, or read back from the SSD buffer
    if (!bytes) continue;
    const DWORD n = (DWORD)pk->Size();
    BYTE* dst = nullptr;
    if (FAILED(MFCreateMemoryBuffer(n, buf.put())) || FAILED(buf->Lock(&dst, nullptr, nullptr)))
      return fail("Clip buffer", E_OUTOFMEMORY);
    memcpy(dst, bytes, n);
    buf->Unlock();
    buf->SetCurrentLength(n);
    if (FAILED(MFCreateSample(s.put()))) return fail("Clip sample", E_OUTOFMEMORY);
    s->AddBuffer(buf.get());
    int64_t dur = pk->dur;
    if (it.t == 0 && it.i + 1 < tracks[0].packets.size())  // real frame spacing (VFR safe)
      dur = std::max<int64_t>(1, tracks[0].packets[it.i + 1]->pts - pk->pts);
    s->SetSampleTime(pk->pts - start);
    s->SetSampleDuration(dur);
    if (pk->key) s->SetUINT32(MFSampleExtension_CleanPoint, TRUE);
    HRESULT hr = w->WriteSample(sinkIdx[it.t], s.get());
    if (FAILED(hr)) {
      w->Finalize();
      return fail("WriteSample", hr);
    }
  }
  if (HRESULT hr = w->Finalize(); FAILED(hr)) return fail("Finalize", hr);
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
  auto fail = [&](const char* what, HRESULT hr) {  // no half-written output left behind
    Log("%s failed: 0x%08X", what, (unsigned)hr);
    w = nullptr;
    DeleteFileW(out.c_str());
    return false;
  };

  std::vector<DWORD> map;
  std::vector<bool> selected;
  for (DWORD s = 0;; ++s) {
    com_ptr<IMFMediaType> nt;
    HRESULT hr = r->GetNativeMediaType(s, 0, nt.put());
    if (hr == MF_E_INVALIDSTREAMNUMBER) break;
    if (FAILED(hr)) { map.push_back(MAXDWORD); selected.push_back(false); continue; }
    selected.push_back(true);
    r->SetStreamSelection(s, TRUE);
    r->SetCurrentMediaType(s, nullptr, nt.get());  // native = compressed passthrough
    DWORD o = MAXDWORD;
    if (FAILED(w->AddStream(nt.get(), &o)) || FAILED(w->SetInputMediaType(o, nt.get(), nullptr))) o = MAXDWORD;
    map.push_back(o);
  }
  if (map.empty()) return fail("Concat: no streams", E_FAIL);
  if (HRESULT hr = w->BeginWriting(); FAILED(hr)) return fail("BeginWriting(concat)", hr);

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
    // a stream we couldn't select never sends anything: waiting for it would loop forever
    std::vector<bool> done(map.size(), false);
    size_t remaining = 0;
    for (size_t k = 0; k < map.size(); ++k)
      if (selected[k]) remaining++;
      else done[k] = true;
    int64_t base = -1, lastOut = cursor;
    while (remaining > 0) {
      if (cancel && cancel->load()) { w->Finalize(); w = nullptr; DeleteFileW(out.c_str()); return false; }
      DWORD si = 0, flags = 0;
      LONGLONG ts = 0;
      com_ptr<IMFSample> smp;
      if (FAILED(r->ReadSample(MF_SOURCE_READER_ANY_STREAM, 0, &si, &flags, &ts, smp.put())) ||
          (flags & MF_SOURCE_READERF_ERROR)) {
        w->Finalize();
        return fail("Concat: reading the clip", E_FAIL);
      }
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
      if (HRESULT hr = w->WriteSample(map[si], smp.get()); FAILED(hr)) {
        w->Finalize();
        return fail("WriteSample(concat)", hr);
      }
      if (progress && total > 0) *progress = float((doneSec + double(ts - base) / 1e7) / total);
    }
    cursor = lastOut;
    doneSec += endSec - startSec;
  }
  if (HRESULT hr = w->Finalize(); FAILED(hr)) return fail("Finalize(concat)", hr);
  if (progress) *progress = 1.f;
  return true;
}

void RepairOldWebcamFiles(const std::wstring& dir) {
  if (dir.empty()) return;
  const std::wstring listPath = AppDataDir() + L"\\cam-checked.txt";
  std::wstring done;
  if (FILE* f = _wfsopen(listPath.c_str(), L"rb", _SH_DENYNO)) {
    std::string a;
    char b[4096];
    size_t n;
    while ((n = fread(b, 1, sizeof b, f)) > 0) a.append(b, n);
    fclose(f);
    done = Wide(a);
  }
  WIN32_FIND_DATAW fd{};
  HANDLE h = FindFirstFileW((dir + L"\\*_cam.mp4").c_str(), &fd);
  if (h == INVALID_HANDLE_VALUE) return;
  int checked = 0, repaired = 0;
  do {
    const uint64_t size = (uint64_t(fd.nFileSizeHigh) << 32) | fd.nFileSizeLow;
    const uint64_t when = (uint64_t(fd.ftLastWriteTime.dwHighDateTime) << 32) | fd.ftLastWriteTime.dwLowDateTime;
    const std::wstring key = std::wstring(fd.cFileName) + L"|" + std::to_wstring(size) + L"|" + std::to_wstring(when) + L"\n";
    if (done.find(key) != std::wstring::npos || size > (1ull << 30) || size < 1024) continue;
    const std::wstring path = dir + L"\\" + fd.cFileName;
    std::vector<uint8_t> data(static_cast<size_t>(size));
    bool readOk = false;
    if (FILE* f = _wfsopen(path.c_str(), L"rb", _SH_DENYNO)) {
      readOk = fread(data.data(), 1, data.size(), f) == data.size();
      fclose(f);
    }
    if (!readOk) continue;  // in use / gone: try again next start
    ++checked;
    std::string why;
    std::wstring rec = key;
    if (h264fix::RepairMp4(data, &why)) {
      const std::wstring tmp = path + L".fixing";
      bool ok = false;
      if (FILE* f = _wfsopen(tmp.c_str(), L"wb", _SH_DENYWR)) {
        ok = fwrite(data.data(), 1, data.size(), f) == data.size();
        ok = (fclose(f) == 0) && ok;
      }
      if (ok && MoveFileExW(tmp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING)) {
        ++repaired;
        Log("Webcam file repaired (header didn't match its frames): %s", Utf8(fd.cFileName).c_str());
        WIN32_FILE_ATTRIBUTE_DATA fa{};  // remember it as it is now
        if (GetFileAttributesExW(path.c_str(), GetFileExInfoStandard, &fa)) {
          const uint64_t w2 = (uint64_t(fa.ftLastWriteTime.dwHighDateTime) << 32) | fa.ftLastWriteTime.dwLowDateTime;
          rec = std::wstring(fd.cFileName) + L"|" + std::to_wstring(size) + L"|" + std::to_wstring(w2) + L"\n";
        }
      } else {
        DeleteFileW(tmp.c_str());
        continue;  // try again next start
      }
    }
    if (FILE* f = _wfsopen(listPath.c_str(), L"ab", _SH_DENYNO)) {
      const std::string u = Utf8(rec);
      fwrite(u.data(), 1, u.size(), f);
      fclose(f);
    }
  } while (FindNextFileW(h, &fd));
  FindClose(h);
  if (checked) Log("Webcam files: checked %d, repaired %d", checked, repaired);
}

}  // namespace ClipWriter
