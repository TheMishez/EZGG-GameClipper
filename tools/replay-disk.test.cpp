#include "ReplayBuffer.h"

#include <windows.h>
#include <cstdio>

static PacketPtr MakePacket(int stream, int64_t pts, uint8_t byte, bool key = true) {
  auto p = std::make_shared<Packet>();
  p->stream = stream;
  p->pts = pts;
  p->dur = 10'000'000;
  p->key = key;
  p->data.assign(256, byte);
  return p;
}

static bool CheckBytes(const PacketPtr& packet, uint8_t value) {
  std::vector<uint8_t> scratch;
  const auto* bytes = packet->Bytes(scratch);
  return bytes && packet->Size() == 256 && bytes[0] == value && bytes[255] == value;
}

int main() {
  wchar_t root[MAX_PATH]{};
  if (!GetTempPathW(MAX_PATH, root)) return 1;
  const std::wstring dir = std::wstring(root) + L"ezgg-replay-test-" + std::to_wstring(GetCurrentProcessId());
  ReplayBuffer buffer;
  buffer.Configure(4, 1 << 20, dir);
  if (!buffer.OnDisk()) return 2;

  buffer.Push(MakePacket(0, 0, 42));
  buffer.Push(MakePacket(1, 0, 76));
  buffer.Push(MakePacket(0, 10'000'000, 83));
  ClipSnapshot initial, persisted;
  if (!buffer.Snapshot(4, initial) || initial.streams[0].size() != 2 || initial.streams[1].size() != 1 ||
      !CheckBytes(initial.streams[0][0], 42) || !CheckBytes(initial.streams[1][0], 76)) return 3;
  const auto deadline = GetTickCount64() + 5'000;
  do {
    if (!buffer.Snapshot(4, persisted) || !buffer.OnDisk()) return 4;
    if (persisted.streams[0][1]->chunk) break;
    Sleep(5);
  } while (GetTickCount64() < deadline);
  if (!persisted.streams[0][1]->chunk || !CheckBytes(persisted.streams[0][1], 83) ||
      !CheckBytes(persisted.streams[1][0], 76)) return 5;

  buffer.Clear();
  if (buffer.Bytes() != 0 || buffer.OnDisk() || !CheckBytes(persisted.streams[0][0], 42)) return 6;
  initial = {};
  persisted = {};
  if (!RemoveDirectoryW(dir.c_str())) return 7;

  buffer.Configure(4, 1 << 20, dir);
  if (!buffer.OnDisk() || !RemoveDirectoryW(dir.c_str())) return 8;
  buffer.Push(MakePacket(0, 0, 12));
  const auto fallbackDeadline = GetTickCount64() + 5'000;
  while (buffer.OnDisk() && GetTickCount64() < fallbackDeadline) Sleep(5);
  ClipSnapshot fallback;
  if (buffer.OnDisk() || buffer.DiskError().empty() ||
      !buffer.Snapshot(4, fallback) || !CheckBytes(fallback.streams[0][0], 12)) {
    std::fprintf(stderr, "Replay packets should remain readable after a disk failure\n");
    return 9;
  }

  buffer.Clear();
  buffer.Configure(3, 1 << 20);
  for (int second = 0; second <= 7; ++second) {
    const int64_t pts = second * 10'000'000LL;
    buffer.Push(MakePacket(0, pts, uint8_t(second), second % 2 == 0));
    buffer.Push(MakePacket(1, pts, uint8_t(second)));
  }
  ClipSnapshot rolling;
  if (!buffer.Snapshot(10, rolling) || rolling.start != 40'000'000 ||
      rolling.streams[0].size() != 4 || rolling.streams[1].size() != 4) return 10;

  buffer.Clear();
  buffer.Configure(60, 3 * 256);
  for (int second = 0; second <= 4; ++second)
    buffer.Push(MakePacket(0, second * 10'000'000LL, uint8_t(second), second % 2 == 0));
  if (!buffer.Snapshot(60, rolling) || rolling.start != 20'000'000 ||
      rolling.streams[0].size() != 3 || buffer.Bytes() != 3 * 256) return 11;
}
