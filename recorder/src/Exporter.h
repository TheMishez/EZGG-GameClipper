#pragma once
#include "Common.h"

// Clip editor export. Runs on its own low-priority thread, one job at a time.
//
//  Lossless path: one source, only cuts -> packets copied, no re-encode (instant).
//  Re-encode path: crop / speed / text / volume / resize / size target / montage ->
//    decode (Media Foundation) -> crop+scale+text (GDI, CPU) -> H.264 + AAC (GPU encoder).
//
// Job spec (JSON from the app):
// { "out": "C:\\...\\clip_edit.mp4",
//   "segments": [ {"src": "...mp4", "start": 1.5, "end": 9.0, "speed": 1}, ... ],
//   "aspect": "original" | "16:9" | "9:16" | "1:1", "cropX": 0.5,
//   "text": "ACE on Mirage", "textPos": "top" | "center" | "bottom", "textSize": 7,
//   "gameVolume": 100, "micVolume": 100,
//   "size": 0 | 720 | 1080 | 1440  (short side; 0 = keep), "maxFps": 0 | 30 | 60,
//   "targetMB": 0 | 10 | 50 | 500,  "bitrateKbps": 0 (auto) }
// Small JPEG preview for the clip library: %APPDATA%\EZGGClipper\thumbs\<name>_<bytes>.jpg
std::wstring ThumbPath(const std::wstring& mp4);
bool MakeThumbnail(const std::wstring& mp4, const std::wstring& jpg);
std::string ThumbnailRequest(const std::wstring& media);
// Waveform peaks for the editor timeline. Returns {"ok":true,"file":"...json"}, or {"ok":false,"pending":true}
// while it's being built in the background (ask again in a moment).
void CancelAudioAnalysis();
std::string MicPreviewRequest(const std::wstring& media);
std::string PeaksRequest(const std::wstring& media);
std::string SpectrumRequest(const std::wstring& media);  // sound visualizer bands, cached like the waveforms
// Offline speech-to-text with the bundled whisper-cli.exe (see Exporter.cpp).
std::string TranscribeRequest(const std::string& specJson);

// Text for the exception currently being handled (call inside a catch block).
std::string DescribeException();

class Exporter {
 public:
  std::string Start(const std::string& specJson);
  std::string Status();
  void Cancel();
  ~Exporter();

 private:
  std::thread th_;
  std::atomic<bool> running_{false}, cancel_{false};
  std::atomic<float> progress_{0};
  std::mutex m_;
  std::string error_;
  std::wstring out_;
  bool lossless_ = false;
};
