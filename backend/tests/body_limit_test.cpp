// HTTP body cap: the 256 MiB upload tier (decision 2026-11-27-200m-import-tier) was
// measured with the perf harness only. This registers the rejection boundary as a
// permanent ctest case: a DECLARED Content-Length over the cap must earn an immediate
// 413 {"code":"payloadTooLarge"} with zero body bytes sent, and the listener must stay
// usable afterwards. The accept side at the exact cap needs a real 256 MiB body and
// stays with the perf harness (work/perf-200m-boundary); chunked accumulation runs
// through the same readRequest cap checks.
//
// The server runs in-process on an ephemeral port (never 37811, where the installed
// service may already be listening). Style follows origin_gate_test.cpp: CHECK
// accumulates, main prints PASS/FAILED and returns non-zero on any failure.
#include <atomic>
#include <chrono>
#include <cstdio>
#include <string>
#include <thread>

#ifdef _WIN32
#  ifndef WIN32_LEAN_AND_MEAN
#    define WIN32_LEAN_AND_MEAN
#  endif
#  ifndef NOMINMAX
#    define NOMINMAX
#  endif
#  include <winsock2.h>
#  include <ws2tcpip.h>
#  define dc_test_close_socket closesocket
#else
#  include <arpa/inet.h>
#  include <netinet/in.h>
#  include <sys/socket.h>
#  include <unistd.h>
#  define dc_test_close_socket close
#endif
#ifndef _WIN32
#  include <csignal>
#endif

#include "http_server.h"
#include "matrix_store.h"
#include "nodes.h"

static int failures = 0;

#define CHECK(cond)                                              \
  do {                                                           \
    if (!(cond)) {                                               \
      std::printf("FAIL %s:%d %s\n", __FILE__, __LINE__, #cond); \
      ++failures;                                                \
    }                                                            \
  } while (0)

namespace {

// Keep in sync with kMaxBodyBytes in src/http_server.cpp (anonymous namespace there,
// so the test pins the number the same way the perf harness does).
constexpr unsigned long long kCap = 256ull * 1024ull * 1024ull;

struct Response {
  int status = 0;
  std::string body;
};

dc::socket_t dialLoopback(int port) {
  const dc::socket_t fd = ::socket(AF_INET, SOCK_STREAM, 0);
  if (fd == static_cast<dc::socket_t>(-1)) return fd;
  sockaddr_in addr{};
  addr.sin_family = AF_INET;
  addr.sin_port = htons(static_cast<unsigned short>(port));
  addr.sin_addr.s_addr = htonl(0x7f000001u);
#ifdef _WIN32
  const int addrLen = static_cast<int>(sizeof addr);
#else
  const socklen_t addrLen = static_cast<socklen_t>(sizeof addr);
#endif
  if (::connect(fd, reinterpret_cast<sockaddr*>(&addr), addrLen) != 0) {
    dc_test_close_socket(fd);
    return static_cast<dc::socket_t>(-1);
  }
  return fd;
}

bool sendAll(dc::socket_t fd, const std::string& data) {
  size_t sent = 0;
  while (sent < data.size()) {
    const int n = static_cast<int>(::send(fd, data.data() + sent, data.size() - sent, 0));
    if (n <= 0) return false;
    sent += static_cast<size_t>(n);
  }
  return true;
}

// One complete request/response on its own connection. A receive timeout turns a
// malformed response into a failed CHECK instead of a hung ctest run.
bool sendRequest(int port, const std::string& raw, Response* out) {
  *out = Response();
  const dc::socket_t fd = dialLoopback(port);
  if (fd == static_cast<dc::socket_t>(-1)) return false;
#ifdef _WIN32
  const DWORD timeoutMs = 5000;
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&timeoutMs),
             static_cast<int>(sizeof timeoutMs));
#else
  timeval timeout{};
  timeout.tv_sec = 5;
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof timeout);
#endif
  bool ok = sendAll(fd, raw);
  std::string buf;
  size_t headEnd = std::string::npos;
  while (ok && headEnd == std::string::npos) {
    char chunk[4096];
    const int n = static_cast<int>(::recv(fd, chunk, sizeof chunk, 0));
    if (n <= 0) {
      ok = false;
      break;
    }
    buf.append(chunk, static_cast<size_t>(n));
    headEnd = buf.find("\r\n\r\n");
    if (headEnd == std::string::npos && buf.size() > (1u << 20)) ok = false;
  }
  if (ok) {
    const std::string head = buf.substr(0, headEnd);
    const size_t sp = head.find(' ');
    int status = 0;
    int digits = 0;
    if (sp != std::string::npos) {
      for (size_t i = sp + 1; i < head.size() && digits < 3; ++i, ++digits) {
        if (head[i] < '0' || head[i] > '9') break;
        status = status * 10 + (head[i] - '0');
      }
    }
    if (digits != 3) {
      ok = false;
    } else {
      out->status = status;
      // sendResponse always emits Content-Length; find it case-insensitively.
      std::string lower;
      lower.reserve(head.size());
      for (const char c : head) {
        lower += (c >= 'A' && c <= 'Z') ? static_cast<char>(c - 'A' + 'a') : c;
      }
      const size_t cl = lower.find("content-length:");
      if (cl == std::string::npos) {
        ok = false;
      } else {
        size_t v = cl + std::string("content-length:").size();
        while (v < lower.size() && (lower[v] == ' ' || lower[v] == '\t')) ++v;
        size_t want = 0;
        bool numeric = v < lower.size();
        for (; v < lower.size() && lower[v] >= '0' && lower[v] <= '9'; ++v) {
          want = want * 10 + static_cast<size_t>(lower[v] - '0');
        }
        const size_t bodyStart = headEnd + 4;
        while (numeric && buf.size() < bodyStart + want) {
          char chunk[4096];
          const int n = static_cast<int>(::recv(fd, chunk, sizeof chunk, 0));
          if (n <= 0) {
            numeric = false;
            break;
          }
          buf.append(chunk, static_cast<size_t>(n));
        }
        if (!numeric) {
          ok = false;
        } else {
          out->body = buf.substr(bodyStart, want);
        }
      }
    }
  }
  dc_test_close_socket(fd);
  return ok;
}

int pickEphemeralPort() {
  const dc::socket_t fd = ::socket(AF_INET, SOCK_STREAM, 0);
  if (fd == static_cast<dc::socket_t>(-1)) return 0;
  sockaddr_in addr{};
  addr.sin_family = AF_INET;
  addr.sin_port = 0;
  addr.sin_addr.s_addr = htonl(0x7f000001u);
#ifdef _WIN32
  int addrLen = static_cast<int>(sizeof addr);
#else
  socklen_t addrLen = static_cast<socklen_t>(sizeof addr);
#endif
  int port = 0;
  if (::bind(fd, reinterpret_cast<sockaddr*>(&addr), addrLen) == 0 &&
      ::getsockname(fd, reinterpret_cast<sockaddr*>(&addr), &addrLen) == 0) {
    port = static_cast<int>(ntohs(addr.sin_port));
  }
  dc_test_close_socket(fd);
  return port;
}

bool waitForListen(int port, const std::atomic<bool>& bindFailed) {
  for (int attempt = 0; attempt < 300; ++attempt) {
    if (bindFailed.load()) return false;
    const dc::socket_t fd = dialLoopback(port);
    if (fd != static_cast<dc::socket_t>(-1)) {
      dc_test_close_socket(fd);
      return true;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
  }
  return false;
}

// A request with an explicit declared length; `body` may be empty even when the
// declaration is huge — the cap decision happens on the header, before any body read.
std::string rawRequest(const std::string& method, const std::string& path,
                       unsigned long long declared, const std::string& body) {
  std::string raw = method + " " + path + " HTTP/1.1\r\nHost: 127.0.0.1\r\n";
  raw += "Content-Length: " + std::to_string(declared) + "\r\n\r\n";
  raw += body;
  return raw;
}

}  // namespace

int main() {
#ifdef _WIN32
  WSADATA wsa;
  if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
    std::printf("FAILED: body_limit (winsock init)\n");
    return 1;
  }
#else
#  ifdef SIGPIPE
  std::signal(SIGPIPE, SIG_IGN);
#  endif
#endif
  const int port = pickEphemeralPort();
  if (port == 0) {
    std::printf("FAILED: body_limit (no free port)\n");
    return 1;
  }

  // Leaked on purpose: the detached accept loop answers until the process exits, so the
  // server and everything it dereferences must outlive main()'s stack (same rationale as
  // origin_gate_test.cpp).
  auto* store = new dc::MatrixStore();
  auto* bus = new dc::EventBus();
  auto* nodes = new dc::NodeRegistry(store, bus);
  auto* server = new dc::HttpServer(port, store, nodes, bus);
  std::atomic<bool> bindFailed{false};
  std::thread([server, &bindFailed] {
    if (!server->serve()) bindFailed.store(true);
  }).detach();
  if (!waitForListen(port, bindFailed)) {
    std::printf("FAILED: body_limit (server did not listen)\n");
    return 1;
  }

  // Over the cap by one declared byte, zero body bytes sent → immediate 413 with the
  // frozen error code. The old 32 MiB cap would have rejected this too; the number is
  // pinned here so a silent cap change fails a registered test, not just a perf run.
  {
    Response res;
    CHECK(sendRequest(port, rawRequest("POST", "/api/matrices", kCap + 1, ""), &res));
    CHECK(res.status == 413);
    CHECK(res.body.find("payloadTooLarge") != std::string::npos);
  }

  // Far over the cap → same rejection path; the declared size is never allocated.
  {
    Response res;
    CHECK(sendRequest(port, rawRequest("POST", "/api/matrices", kCap * 2, ""), &res));
    CHECK(res.status == 413);
  }

  // A small declared body passes the cap gate and gets a normal answer (the gate must
  // not turn into a blanket refusal).
  {
    Response res;
    CHECK(sendRequest(port, rawRequest("GET", "/api/hello", 5, "hello"), &res));
    CHECK(res.status == 200);
    CHECK(res.body.find("\"protocol\"") != std::string::npos);
  }

  // The listener stays usable after a rejection.
  {
    Response res;
    CHECK(sendRequest(port, rawRequest("GET", "/api/hello", 0, ""), &res));
    CHECK(res.status == 200);
  }

  std::printf("%s: body_limit (%d failures)\n", failures == 0 ? "PASS" : "FAILED", failures);
  return failures == 0 ? 0 : 1;
}
