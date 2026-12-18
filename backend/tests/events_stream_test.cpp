// /api/events and the event stream behind it.
//
// The event log is the only channel that tells the browser a card changed state, and since
// 2026-11-17 the front end also decides *automatic runs* from its `dirty` events. That makes
// two properties load-bearing and neither had a gate:
//
//   1. the sequence is a monotonic cursor — `since=<seq>` never replays an older event and
//      never drops a newer one, because a dropped terminal event leaves a card "computing"
//      forever;
//   2. a repeat of the same upstream change announces nothing the second time. A re-announced
//      dirty is what made the front end re-run an already-dirty card in a loop (the backend
//      pushed `dirty` on every pass; the fix was this dedupe plus a client-side filter). The
//      dedupe is asserted HERE, at the source, so the client-side filter is not the only
//      line of defence.
//
// Part A drives the registry + bus directly (no sockets) so the ordering claims are about
// the code that publishes, not about the transport. Part B then proves the HTTP route hands
// that same log to a client, in order, with `seq` attached.
//
// The log is bounded (4096) by design: this is a "what changed since my cursor" stream, not
// a durable queue — a client that has been away re-reads state from GET /api/nodes/{id}.
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "http_harness.h"

#include "http_server.h"
#include "json.h"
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

using Events = std::vector<std::pair<int64_t, dc::Json>>;

std::string strField(const dc::Json& event, const char* key) {
  const dc::Json* field = event.find(key);
  return (field != nullptr && field->isString()) ? field->asString() : std::string();
}

double numField(const dc::Json& event, const char* key, double fallback) {
  const dc::Json* field = event.find(key);
  return (field != nullptr && field->isNumber()) ? field->asNumber() : fallback;
}

dc::PortBinding bindMatrix(int64_t matrixId, const char* port) {
  dc::PortBinding binding;
  binding.portId = port;
  binding.varName = port;
  binding.mode = "matrix";
  binding.sourceMatrixId = matrixId;
  return binding;
}

}  // namespace

int main() {
  if (!dctest::initSockets()) {
    std::printf("FAILED: events_stream (winsock init)\n");
    return 1;
  }
  dctest::ignoreSigpipe();

  // Leaked on purpose: part B's accept loop is a detached thread that may still be serving
  // when main() returns, so the objects it dereferences must outlive the stack frame.
  auto* store = new dc::MatrixStore();
  auto* bus = new dc::EventBus();
  auto* nodes = new dc::NodeRegistry(store, bus);

  dc::Column a;
  a.posName = "Pos.1";
  a.data = {1, 2, 3};
  const int64_t source = store->insert(dc::Matrix({a}));

  // ── A1. creation is not news; the first compute is ─────────────────────────
  const auto created = nodes->create({bindMatrix(source, "src")}, "Pos.1 * 2");
  CHECK(created.nodeId > 0);
  CHECK(bus->wait(0, 0).empty());

  nodes->recomputeSubtree(created.nodeId);
  const Events computed = bus->wait(0, 0);
  CHECK(computed.size() == 2);
  if (computed.size() == 2) {
    CHECK(strField(computed[0].second, "state") == "computing");
    CHECK(strField(computed[1].second, "state") == "done");
    CHECK(computed[0].first < computed[1].first);  // the cursor is strictly monotonic
    CHECK(numField(computed[1].second, "nodeId", -1) == static_cast<double>(created.nodeId));
    // `done` must name the slot the client will read: a state without a handle is a dead end.
    const auto node = nodes->get(created.nodeId);
    CHECK(node.has_value());
    if (node) {
      CHECK(numField(computed[1].second, "matrixId", -1) ==
            static_cast<double>(node->resultMatrixIds[0]));
    }
  }

  // ── A2. the cursor never replays: since=<last> is empty, since=0 is the log ─
  int64_t cursor = computed.empty() ? 0 : computed.back().first;
  CHECK(bus->wait(cursor, 10).empty());
  const Events all = bus->wait(0, 0);
  CHECK(all.size() == computed.size());  // a cursor filters; it does not mutate the log

  // ── A3. a lazy signature: an upstream change is announced ONCE ────────────
  dc::Column sa;
  sa.posName = "Pos.1";
  sa.data = {1, 2, 3, 4};
  const int64_t summarySource = store->insert(dc::Matrix({sa}));
  const auto summary = nodes->createV2("builtin:summary", {bindMatrix(summarySource, "src")},
                                       dc::Json::object());
  CHECK(summary.nodeId > 0);
  // Creation spends no compute (the signature is `explicitCompute`), so this pass only
  // settles the node; whatever it publishes, the count below is measured from `cursor`.
  nodes->recomputeSubtree(summary.nodeId);

  nodes->computeNow(summary.nodeId);
  const Events summaryRan = bus->wait(cursor, 0);
  CHECK(summaryRan.size() == 2);
  if (summaryRan.size() == 2) {
    CHECK(strField(summaryRan[0].second, "state") == "computing");
    CHECK(strField(summaryRan[1].second, "state") == "done");
    cursor = summaryRan[1].first;
  }

  {
    // The upstream change. A lazy card cannot refresh itself, so the honest announcement is
    // `dirty` + the reason — this is exactly the event the front end's auto-run keys on.
    std::vector<dc::CellPatch> patches = {{0, 0, 100.0}};
    int64_t revision = 0;
    CHECK(store->patchCells(summarySource, patches, &revision));
    nodes->onMatrixChanged(summarySource);
    const Events dirtied = bus->wait(cursor, 0);
    CHECK(dirtied.size() == 1);
    if (dirtied.size() == 1) {
      CHECK(strField(dirtied[0].second, "state") == "dirty");
      CHECK(strField(dirtied[0].second, "reason") == "upstreamChanged");
      CHECK(numField(dirtied[0].second, "nodeId", -1) == static_cast<double>(summary.nodeId));
      cursor = dirtied[0].first;
    }
  }

  {
    // The same upstream changed again while the card is already dirty with no numbers.
    // Announcing it again is what turned a suggestion into a loop; the second pass must be
    // silent. (The front end also filters, but a filter is not a contract.)
    std::vector<dc::CellPatch> patches = {{1, 0, 500.0}};  // {row, col, value}
    int64_t revision = 0;
    CHECK(store->patchCells(summarySource, patches, &revision));
    nodes->onMatrixChanged(summarySource);
    CHECK(bus->wait(cursor, 0).empty());
  }

  // ── A4. a failing compute still terminates the stream ─────────────────────
  {
    // "Pos.9" names a column this input does not have: a data error, i.e. the user can act
    // on it. The stream must end in `error` + a code, never stay at `computing`.
    const auto broken = nodes->create({bindMatrix(source, "src")}, "Pos.9");
    CHECK(broken.nodeId > 0);
    nodes->recomputeSubtree(broken.nodeId);
    const Events errored = bus->wait(cursor, 0);
    CHECK(errored.size() == 2);
    if (errored.size() == 2) {
      CHECK(strField(errored[0].second, "state") == "computing");
      CHECK(strField(errored[1].second, "state") == "error");
      CHECK(!strField(errored[1].second, "code").empty());
      CHECK(numField(errored[1].second, "nodeId", -1) == static_cast<double>(broken.nodeId));
      cursor = errored[1].first;
    }
  }

  // ── B. the route hands the same log to a client, in order ─────────────────

  const int port = dctest::pickEphemeralPort();
  if (port == 0) {
    std::printf("FAILED: events_stream (no free port)\n");
    return 1;
  }
  auto* server = new dc::HttpServer(port, store, nodes, bus);
  auto* bindFailed = new std::atomic<bool>(false);
  std::thread([server, bindFailed] {
    if (!server->serve()) bindFailed->store(true);
  }).detach();
  if (!dctest::waitForListen(port, *bindFailed)) {
    std::printf("FAILED: events_stream (could not listen on 127.0.0.1:%d)\n", port);
    return 1;
  }

  dctest::Response res;
  CHECK(dctest::sendRequest(
      port, dctest::buildRequest("GET", "/api/events?since=0&timeout=1", ""), &res));
  CHECK(res.status == 200);
  dc::Json payload;
  std::string parseError;
  CHECK(dc::Json::parse(res.body, &payload, &parseError));
  CHECK(payload.isArray());
  if (payload.isArray()) {
    CHECK(!payload.items().empty());
    int64_t previous = 0;
    bool ordered = true;
    for (const dc::Json& event : payload.items()) {
      const dc::Json* seq = event.find("seq");
      const dc::Json* nodeId = event.find("nodeId");
      CHECK(seq != nullptr && seq->isNumber());
      CHECK(nodeId != nullptr && nodeId->isNumber());
      if (seq != nullptr && seq->isNumber()) {
        if (seq->asNumber() <= static_cast<double>(previous)) ordered = false;
        previous = static_cast<int64_t>(seq->asNumber());
      }
    }
    CHECK(ordered);  // the array is the cursor's contract: sorted, strictly increasing
    CHECK(previous == cursor);  // the newest event the route has is the one the bus ended on
  }

  // A cursor at the head is an empty answer after the long-poll timeout — not a 404, not a
  // replay of the last event. This is the call the UI makes on every idle turn.
  {
    dctest::Response idle;
    const std::string path = "/api/events?since=" + std::to_string(cursor) + "&timeout=1";
    CHECK(dctest::sendRequest(port, dctest::buildRequest("GET", path, ""), &idle));
    CHECK(idle.status == 200);
    dc::Json empty;
    CHECK(dc::Json::parse(idle.body, &empty, &parseError));
    CHECK(empty.isArray() && empty.items().empty());
  }

  // The reconnect snapshot carries the same resultMatrixIds as POST, plus the signature id
  // for v2 nodes. A client that must re-read state after a dropped stream uses these fields.
  {
    dctest::Response hello;
    CHECK(dctest::sendRequest(port, dctest::buildRequest("GET", "/api/hello", ""), &hello));
    CHECK(hello.status == 200);
    dc::Json body;
    CHECK(dc::Json::parse(hello.body, &body, &parseError));
    const dc::Json* bootId = body.find("bootId");
    CHECK(bootId != nullptr && bootId->isString() && !bootId->asString().empty());
    dctest::Response again;
    CHECK(dctest::sendRequest(port, dctest::buildRequest("GET", "/api/hello", ""), &again));
    dc::Json second;
    CHECK(dc::Json::parse(again.body, &second, &parseError));
    const dc::Json* secondBootId = second.find("bootId");
    CHECK(secondBootId != nullptr && secondBootId->isString() && bootId != nullptr &&
          secondBootId->asString() == bootId->asString());
  }
  {
    // A malformed cursor is a rejected request, not a successful empty window that looks
    // like "the node has no rows".
    dctest::Response invalid;
    const std::string path = "/api/nodes/" + std::to_string(created.nodeId) +
                             "/result?start=abc&count=-5";
    CHECK(dctest::sendRequest(port, dctest::buildRequest("GET", path, ""), &invalid));
    CHECK(invalid.status == 400);
    dc::Json body;
    CHECK(dc::Json::parse(invalid.body, &body, &parseError));
    const dc::Json* code = body.find("code");
    CHECK(code != nullptr && code->isString() && code->asString() == "invalidQuery");
  }
  {
    // Coordinates are addresses: a fractional row must never be truncated into a different
    // cell. The original row stays untouched.
    const std::string body =
        "{\"cells\":[{\"row\":1.5,\"col\":0,\"value\":99}]}";
    dctest::Response invalid;
    CHECK(dctest::sendRequest(
        port,
        dctest::buildRequest("PATCH", "/api/matrices/" + std::to_string(source), "", body),
        &invalid));
    CHECK(invalid.status == 400);
    dc::Matrix probe;
    CHECK(store->snapshot(source, &probe));
    CHECK(probe.columnCount() > 0 && probe.column(0).data.size() > 1 &&
          probe.column(0).data[1] == 2.0);
  }
  {
    // A display label with a space cannot be a position name; a direct API caller must be
    // told which column is wrong instead of getting a silently reinterpreted identity.
    const std::string bad =
        "{\"name\":\"bad\",\"columns\":[{\"posName\":\"Inlet temp\",\"annotation\":\"\","
        "\"data\":[1]}]}";
    dctest::Response rejected;
    CHECK(dctest::sendRequest(
        port, dctest::buildRequest("POST", "/api/matrices", "", bad), &rejected));
    CHECK(rejected.status == 400);
    dc::Json body;
    CHECK(dc::Json::parse(rejected.body, &body, &parseError));
    const dc::Json* code = body.find("code");
    CHECK(code != nullptr && code->isString() && code->asString() == "invalidColumnName");
  }
  {
    // Unique non-Pos names stay; a case-insensitive collision falls back to Pos.N for the
    // whole table, with the custom name preserved as the annotation when there was none.
    const std::string ok =
        "{\"name\":\"dupes\",\"columns\":["
        "{\"posName\":\"Inlet\",\"annotation\":\"\",\"data\":[1]},"
        "{\"posName\":\"inlet\",\"annotation\":\"kept\",\"data\":[2]}]}";
    dctest::Response accepted;
    CHECK(dctest::sendRequest(
        port, dctest::buildRequest("POST", "/api/matrices", "", ok), &accepted));
    CHECK(accepted.status == 200);
    dc::Json body;
    CHECK(dc::Json::parse(accepted.body, &body, &parseError));
    const dc::Json* matrixId = body.find("matrixId");
    CHECK(matrixId != nullptr && matrixId->isNumber());
    if (matrixId != nullptr && matrixId->isNumber()) {
      dc::Matrix probe;
      CHECK(store->snapshot(static_cast<int64_t>(matrixId->asNumber()), &probe));
      CHECK(probe.columnCount() == 2);
      if (probe.columnCount() == 2) {
        CHECK(probe.column(0).posName == "Pos.1" &&
              probe.column(0).annotation == "Inlet");
        CHECK(probe.column(1).posName == "Pos.2" &&
              probe.column(1).annotation == "kept");
      }
    }
  }
  {
    dctest::Response snapshot;
    const std::string path = "/api/nodes/" + std::to_string(created.nodeId);
    CHECK(dctest::sendRequest(port, dctest::buildRequest("GET", path, ""), &snapshot));
    CHECK(snapshot.status == 200);
    dc::Json body;
    CHECK(dc::Json::parse(snapshot.body, &body, &parseError));
    const dc::Json* ids = body.find("resultMatrixIds");
    const dc::Json* single = body.find("resultMatrixId");
    CHECK(ids != nullptr && ids->isArray() && ids->items().size() == 1);
    CHECK(single != nullptr && single->isNumber());
    if (ids != nullptr && ids->isArray() && !ids->items().empty() && single != nullptr &&
        single->isNumber()) {
      CHECK(ids->items()[0].asNumber() == single->asNumber());
    }
  }
  {
    dctest::Response snapshot;
    const std::string path = "/api/nodes/" + std::to_string(summary.nodeId);
    CHECK(dctest::sendRequest(port, dctest::buildRequest("GET", path, ""), &snapshot));
    CHECK(snapshot.status == 200);
    dc::Json body;
    CHECK(dc::Json::parse(snapshot.body, &body, &parseError));
    const dc::Json* signature = body.find("signatureId");
    CHECK(signature != nullptr && signature->isString() &&
          signature->asString() == "builtin:summary");
  }
  {
    // The conversion report has to survive the same create/read paths as warnings: the
    // browser may not know the node id yet when the done event arrives. A formatter bug here
    // would make the column marker vanish exactly on the create path that races the event.
    std::vector<dc::Column> unitColumns;
    unitColumns.push_back(dc::Column{"Pos.1", "height_km", {1.0, 2.0}});
    unitColumns.push_back(dc::Column{"Pos.2", "height_cm", {150.0, 200.0}});
    const int64_t unitMatrix = store->insert(dc::Matrix(std::move(unitColumns)));
    const std::string body =
        "{\"signatureId\":\"builtin:expression-columns\",\"inputs\":[{\"portId\":\"src\","
        "\"varName\":\"src\",\"mode\":\"matrix\",\"sourceMatrixId\":" +
        std::to_string(unitMatrix) +
        "}],\"params\":{\"unitPolicy\":\"auto\",\"formulas\":[{\"name\":\"out\","
        "\"expression\":\"src.pos.1 + src.pos.2\"}]}}";
    dctest::Response created;
    CHECK(dctest::sendRequest(
        port, dctest::buildRequest("POST", "/api/nodes", "", body), &created));
    CHECK(created.status == 200);
    dc::Json createdBody;
    CHECK(dc::Json::parse(created.body, &createdBody, &parseError));
    const dc::Json* nodeId = createdBody.find("nodeId");
    const dc::Json* conversions = createdBody.find("unitConversions");
    CHECK(nodeId != nullptr && nodeId->isNumber());
    CHECK(conversions != nullptr && conversions->isArray() &&
          !conversions->items().empty());
    if (nodeId != nullptr && nodeId->isNumber()) {
      dctest::Response readBack;
      const std::string path = "/api/nodes/" + std::to_string(
          static_cast<int64_t>(nodeId->asNumber()));
      CHECK(dctest::sendRequest(port, dctest::buildRequest("GET", path, ""), &readBack));
      CHECK(readBack.status == 200);
      dc::Json readBody;
      CHECK(dc::Json::parse(readBack.body, &readBody, &parseError));
      CHECK(readBody.find("unitConversions") != nullptr &&
            readBody.find("unitConversions")->isArray() &&
            !readBody.find("unitConversions")->items().empty());
    }
  }

  std::printf("%s: events_stream (%d failures)\n", failures == 0 ? "PASS" : "FAILED", failures);
  return failures == 0 ? 0 : 1;
}
