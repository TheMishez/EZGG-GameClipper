#include "PipeServer.h"
#include "Exporter.h"

void PipeServer::Start(Handler h) {
  h_ = std::move(h);
  running_ = true;
  th_ = std::thread([this] { Loop(); });
}

void PipeServer::Loop() {
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);  // "devices" uses COM
  std::vector<char> buf(64 * 1024);
  while (running_) {
    HANDLE p = CreateNamedPipeW(kPipeName, PIPE_ACCESS_DUPLEX,
                                PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                                PIPE_UNLIMITED_INSTANCES, 64 * 1024, 64 * 1024, 0, nullptr);
    if (p == INVALID_HANDLE_VALUE) {
      Sleep(200);
      continue;
    }
    BOOL ok = ConnectNamedPipe(p, nullptr) || GetLastError() == ERROR_PIPE_CONNECTED;
    if (ok && running_) {
      DWORD n = 0;
      if (ReadFile(p, buf.data(), (DWORD)buf.size() - 1, &n, nullptr) && n > 0) {
        std::string cmd(buf.data(), n);
        while (!cmd.empty() && (cmd.back() == '\n' || cmd.back() == '\r')) cmd.pop_back();
        std::string reply;
        try {
          reply = h_ ? h_(cmd) : "{}";
        } catch (...) {
          const std::string what = DescribeException();
          Log("Command '%s' failed: %s", cmd.substr(0, 40).c_str(), what.c_str());
          reply = "{\"ok\":false,\"error\":\"" + JsonEscape(Wide(what)) + "\"}";
        }
        DWORD w = 0;
        WriteFile(p, reply.data(), (DWORD)reply.size(), &w, nullptr);
        FlushFileBuffers(p);
      }
    }
    DisconnectNamedPipe(p);
    CloseHandle(p);
  }
}

void PipeServer::Stop() {
  if (!running_) return;
  running_ = false;
  // poke the pipe so ConnectNamedPipe returns
  HANDLE c = CreateFileW(kPipeName, GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr);
  if (c != INVALID_HANDLE_VALUE) CloseHandle(c);
  if (th_.joinable()) th_.join();
}
