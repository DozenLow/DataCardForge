// Tiny blocking HTTP/1.1 server on raw POSIX sockets — no third-party deps; the backend
// build stays at g++ + Eigen + std. One thread per connection; fine for a
// local single-user tool. Protocol: docs/architecture/backend-protocol-v1.md.
#pragma once

#include <functional>
#include <map>
#include <string>
#include <utility>

#include "json.h"
#include "matrix_store.h"
#include "nodes.h"
#include "trust_store.h"

namespace dc {

// Platform-portable socket handle type.
#ifdef _WIN32
using socket_t = unsigned long long;  // matches SOCKET (UINT_PTR) on 64-bit Windows
#else
using socket_t = int;
#endif

struct HttpRequest {
  std::string method;
  std::string path;                       // without query
  std::map<std::string, std::string> query;
  std::string body;                       // already fully read
};

struct HttpResponse {
  int status = 200;
  std::string contentType = "application/json";
  std::string body;
  // When set, body is ignored and this binary frame is written after headers.
  const std::string* binary = nullptr;
};

// A fresh value per server process. The client compares it across handshakes to tell a
// still-running backend (a short network hiccup) from a replacement process whose node and
// matrix state is gone. It is deliberately not the build SHA: rebuilding and restarting the
// same build must still invalidate the client's live bindings.
std::string makeServerBootId();

class HttpServer {
 public:
  using Handler = std::function<HttpResponse(const HttpRequest&)>;

  HttpServer(int port, MatrixStore* store, NodeRegistry* nodes, EventBus* bus,
             std::string webRoot = std::string(), TrustStore* trust = nullptr)
      : port_(port),
        store_(store),
        nodes_(nodes),
        bus_(bus),
        webRoot_(std::move(webRoot)),
        trust_(trust),
        bootId_(makeServerBootId()) {}

  // Blocks forever. Returns false with an error string logged if bind fails.
  bool serve();

  // Called once the listening socket is ready — used to open the UI in a browser.
  void setOnReady(std::function<void()> cb) { onReady_ = std::move(cb); }

 private:
  HttpResponse route(const HttpRequest& req);
  void handleConnection(socket_t fd);
  // Serves the built front end (index + assets) from webRoot_, with SPA fallback.
  bool serveStatic(const HttpRequest& req, HttpResponse* res);

  int port_;
  MatrixStore* store_;
  NodeRegistry* nodes_;
  EventBus* bus_;
  std::string webRoot_;                 // empty = API only
  TrustStore* trust_ = nullptr;         // workspace trust records (null = unavailable)
  std::string bootId_;                  // this process, never this build
  std::function<void()> onReady_;
};

// Encode one matrix window as a DCM2 binary frame (see backend-protocol-v1.md).
//
// The frame IS the dense-matrix display protocol: it carries the window (`rows` × `cols`)
// AND the full matrix shape (`totalRows` × `totalCols`), so a client that only asked for
// the first 100 rows still knows how tall the table is — without a second request and
// without pulling the whole matrix down.
std::string encodeMatrixFrame(const std::vector<std::vector<double>>& columns,
                              const std::vector<std::string>& names, size_t rows,
                              size_t totalRows, size_t totalCols);

}  // namespace dc
