#pragma once
#include "Common.h"

// Local control channel for the UI: \\.\pipe\ezgg-clipper
// One UTF-8 command per connection, one JSON reply.
class PipeServer {
 public:
  using Handler = std::function<std::string(const std::string&)>;
  void Start(Handler h);
  void Stop();

 private:
  void Loop();
  Handler h_;
  std::thread th_;
  std::atomic<bool> running_{false};
};

inline constexpr wchar_t kPipeName[] = L"\\\\.\\pipe\\ezgg-clipper";
