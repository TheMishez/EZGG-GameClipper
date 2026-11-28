#include "Sounds.h"

#include "Common.h"

#include <mmsystem.h>

// PlaySound(SND_MEMORY) needs the buffer alive while it plays, so each cue keeps
// its own volume-scaled copy. One cue plays at a time (a new one cuts the old).
void PlayCue(Cue c, uint32_t volume) {
  static std::mutex m;
  static std::vector<uint8_t> bufs[16];
  if (volume == 0) return;
  std::lock_guard lk(m);
  const int id = int(c);
  HRSRC r = FindResourceW(nullptr, MAKEINTRESOURCEW(id), RT_RCDATA);
  if (!r) return;
  HGLOBAL g = LoadResource(nullptr, r);
  const auto* src = static_cast<const uint8_t*>(LockResource(g));
  const DWORD size = SizeofResource(nullptr, r);
  if (!src || size < 44) return;
  auto& b = bufs[(id - 200) & 15];
  PlaySoundW(nullptr, nullptr, 0);  // stop anything still using a buffer
  b.assign(src, src + size);
  // find the "data" chunk and scale 16-bit samples
  for (size_t i = 12; i + 8 <= b.size();) {
    uint32_t len;
    memcpy(&len, &b[i + 4], 4);
    if (!memcmp(&b[i], "data", 4)) {
      auto* s = reinterpret_cast<int16_t*>(&b[i + 8]);
      const size_t n = std::min<size_t>(len, b.size() - i - 8) / 2;
      const float v = std::min(volume, 100u) / 100.f;
      for (size_t k = 0; k < n; ++k) s[k] = int16_t(s[k] * v);
      break;
    }
    i += 8 + len + (len & 1);
  }
  PlaySoundW(reinterpret_cast<LPCWSTR>(b.data()), nullptr, SND_MEMORY | SND_ASYNC | SND_NODEFAULT);
}
