cmake_minimum_required(VERSION 3.24)
project(dcb_backend LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release)
endif()

# ── diagnostic build tier ──────────────────────────────────────────────
# "Asserts": optimized like Release but with NDEBUG left undefined, which is what turns
# Eigen's eigen_assert back on (it is decided per translation unit from NDEBUG). This is the
# tier shipped as the recommended download: near-Release speed, but it stops at the first
# violated contract instead of quietly computing a wrong number. -O2 rather than -O3 because
# the assertion branches make -O3 rarely worth the build time.
# A plain `set(... CACHE ...)` is a no-op here: when the caller already passed
# -DCMAKE_BUILD_TYPE=Asserts, CMake has created an empty CMAKE_CXX_FLAGS_ASSERTS entry, so the
# tier silently compiled with no -O at all (the "near-Release speed" the changelog promises).
# Fill it only when unset, so an explicit -DCMAKE_CXX_FLAGS_ASSERTS still wins.
if(NOT CMAKE_CXX_FLAGS_ASSERTS)
  set(CMAKE_CXX_FLAGS_ASSERTS "-O2 -g -fno-omit-frame-pointer" CACHE STRING
      "Flags for the Asserts build type" FORCE)
endif()
set(CMAKE_EXE_LINKER_FLAGS_ASSERTS "" CACHE STRING "Linker flags for the Asserts build type")
if(CMAKE_BUILD_TYPE STREQUAL "Asserts" AND NOT CMAKE_CXX_FLAGS_ASSERTS MATCHES "-O")
  message(FATAL_ERROR "Asserts builds must be optimised, but CMAKE_CXX_FLAGS_ASSERTS is "
                      "'${CMAKE_CXX_FLAGS_ASSERTS}'; pass -DCMAKE_CXX_FLAGS_ASSERTS=<flags>")
endif()

find_package(Eigen3 REQUIRED NO_MODULE)
find_package(Threads REQUIRED)

# ── Windows runtime: link everything into the exe ───────────────────────
# A MinGW-built exe imports libstdc++-6.dll, libgcc_s_seh-1.dll and libwinpthread-1.dll by
# default, and a stock Windows machine has none of them. The failure the 0.1.1 Windows zip
# produced is the nastier half of that: the exe *finds* some unrelated libstdc++-6.dll on PATH
# (shipped by another tool) and dies with "the procedure entry point ... could not be located
# in dc_backend.exe". Matching the version is not enough either — mingw-w64 ships two
# incompatible flavours of libstdc++ (UCRT and MSVCRT builds spell mbstate_t differently, so
# even the same GCC version exports different symbol names, which is what
# ...do_unshiftER9_Mbstatet... reveals). The only safe target is "imports nothing but Windows
# system DLLs". `-static` is used rather than just -static-libstdc++/-static-libgcc because it
# must cover winpthread too (std::thread). This mirrors what the Linux jobs pass to the linker.
# The rule below lives here rather than only in the workflow: it was passed from the workflow
# once as -DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded, which is meaningless for MinGW, so the
# release notes claimed a self-contained binary while the shipped exe still needed DLLs.
if(MSVC)
  set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
endif()
if(UNIX AND NOT APPLE)
  # Same guarantee on Linux: libstdc++/libgcc into the binary (macOS ships libc++ itself).
  add_link_options(-static-libstdc++ -static-libgcc)
endif()

if(MINGW)
  add_link_options(-static -static-libgcc -static-libstdc++)
endif()

# ── build id ───────────────────────────────────────────────────────────
# `/api/hello` reports the commit the binary was built from, so the value has to be produced
# by the BUILD, not by the configure step: a configure-time `git rev-parse` freezes at the
# first `cmake -S`, and then a stale id makes a current binary look like an old one (that is
# how `build=c7f01b6` was read as "the new engine is not deployed"). A generated header keeps
# the value in the binary (no shelling out at runtime) and depends on the git refs, so a new
# commit re-generates it.
set(DC_SHA_HEADER ${CMAKE_BINARY_DIR}/generated/build_sha.h)
set(DC_SHA_SCRIPT ${CMAKE_SOURCE_DIR}/scripts/write-build-sha.sh)
set(DC_SHA_DEPS ${DC_SHA_SCRIPT})
foreach(dep
    ${CMAKE_SOURCE_DIR}/../.git/HEAD
    ${CMAKE_SOURCE_DIR}/../.git/refs/heads/main
    ${CMAKE_SOURCE_DIR}/../.git/packed-refs)
  if(EXISTS ${dep})
    list(APPEND DC_SHA_DEPS ${dep})
  endif()
endforeach()
add_custom_command(
  OUTPUT ${DC_SHA_HEADER}
  COMMAND sh ${DC_SHA_SCRIPT} ${CMAKE_SOURCE_DIR}/.. ${DC_SHA_HEADER}
  DEPENDS ${DC_SHA_DEPS}
  COMMENT "Baking build sha into generated/build_sha.h"
  VERBATIM)
add_custom_target(dc_build_sha DEPENDS ${DC_SHA_HEADER})

add_library(dc_core
  src/json.cpp
  src/matrix_store.cpp
  src/matrix_value.cpp
  src/expression.cpp
  src/signature.cpp
  src/summary.cpp
  src/units.cpp
  src/nodes.cpp
  src/accuracy.cpp
  src/chart_analysis.cpp
  src/chart_filter.cpp
)
target_include_directories(dc_core PUBLIC src)
target_link_libraries(dc_core PUBLIC Eigen3::Eigen)

# Static file serving lives beside the HTTP layer, not in the compute core: it is packaging
# glue, and keeping it separate means the path rules can be tested without a socket.
add_library(dc_static STATIC src/static_files.cpp)
target_include_directories(dc_static PUBLIC src)

add_executable(dc_backend src/http_server.cpp src/main.cpp src/ui_launch.cpp src/trust_store.cpp ${DC_SHA_HEADER})
target_include_directories(dc_backend PRIVATE ${CMAKE_BINARY_DIR}/generated)
add_dependencies(dc_backend dc_build_sha)
target_link_libraries(dc_backend PRIVATE dc_core dc_static Threads::Threads)

# The shipped executable is a CONSOLE application on purpose: double-clicking it has to show a
# window with the listening address, and the browser is opened after that window exists. Do not
# set WIN32_EXECUTABLE here — a GUI-subsystem image starts with no console at all, which is the
# state the bug report describes ("neither a browser nor a terminal"): printf goes to a dead
# handle and `isatty(stdout)` is false, so the browser launch was silently skipped. main.cpp now
# also allocates a console when one is missing (a launcher can still hide it), but the subsystem
# stays the cheap, first-line guarantee. The release workflow asserts the subsystem of the exact
# zip that ships (`.github/workflows/build-release.yml`, "Prepare release assets").
set_target_properties(dc_backend PROPERTIES WIN32_EXECUTABLE OFF)

if(WIN32)
  target_link_libraries(dc_backend PRIVATE ws2_32 shell32)
endif()

# Fixture runner: the same xlayer JSON that gates the TS reference (stage-0 contract).
add_executable(dc_fixture_run tests/fixture_runner.cpp)
target_link_libraries(dc_fixture_run PRIVATE dc_core)

enable_testing()
add_test(NAME xlayer_fixtures
  COMMAND dc_fixture_run ${CMAKE_SOURCE_DIR}/../web/tests/fixtures/xlayer/expression.v1.json)
add_test(NAME matrix_fixtures
  COMMAND dc_fixture_run ${CMAKE_SOURCE_DIR}/../web/tests/fixtures/xlayer/matrix.v1.json)

add_executable(dc_nodes_test tests/nodes_test.cpp)
target_link_libraries(dc_nodes_test PRIVATE dc_core)
add_test(NAME node_registry COMMAND dc_nodes_test)

# JSON number regressions: the integer fast path must bound the magnitude before the
# double->int64 cast (UB for |v| >= 2^63), and the scanner must accept only the JSON number
# grammar (no leading '+', trailing '.', leading '.', or leading zeros).
add_executable(dc_json_test tests/json_test.cpp)
target_link_libraries(dc_json_test PRIVATE dc_core)
add_test(NAME json_parser COMMAND dc_json_test)

add_executable(dc_chart_analysis_test tests/chart_analysis_test.cpp)
target_link_libraries(dc_chart_analysis_test PRIVATE dc_core)
add_test(NAME chart_analysis COMMAND dc_chart_analysis_test)

add_executable(dc_chart_filter_test tests/chart_filter_test.cpp)
target_link_libraries(dc_chart_filter_test PRIVATE dc_core)
add_test(NAME chart_filter COMMAND dc_chart_filter_test)

# Script card (builtin:python): signature + params validation + process dispatch, end to end
# through the vendored interpreter. The binary SKIPs (exit 0) when third_party/pyruntime is
# not provisioned — see the header of tests/python_node_test.cpp. Threads because the /cancel
# case signals a running evaluation from another thread.
add_executable(dc_python_node_test tests/python_node_test.cpp)
target_link_libraries(dc_python_node_test PRIVATE dc_core Threads::Threads)
add_test(NAME python_node COMMAND dc_python_node_test)

# POST /api/script/check (tests/script_check_test.cpp): the compile-only check the editor
# calls while typing. Three verdicts (ok+lint / syntaxError with the runner's line+col /
# runtimeMissing) plus the security gate that the endpoint never executes the submitted text:
# the test script opens a marker file as its first statement and the test asserts the file
# was never created. src/http_server.cpp is compiled in directly (same reason as origin_gate):
# the endpoint is reached through the real router and the real one-send response writer.
# SKIP (exit 0) when third_party/pyruntime is not provisioned.
add_executable(dc_script_check_test tests/script_check_test.cpp src/http_server.cpp src/trust_store.cpp ${DC_SHA_HEADER})
target_include_directories(dc_script_check_test PRIVATE ${CMAKE_BINARY_DIR}/generated)
add_dependencies(dc_script_check_test dc_build_sha)
target_link_libraries(dc_script_check_test PRIVATE dc_core dc_static Threads::Threads)
if(WIN32)
  target_link_libraries(dc_script_check_test PRIVATE ws2_32)
endif()
add_test(NAME script_check COMMAND dc_script_check_test)

# Golden fixtures, three layers. The same backend/tests/py/fixtures/ cases are replayed by
# each layer over the part only it can see, and every output frame is compared byte for byte
# (names segment compared semantically — see the header of xlayer_fixture_node_test.cpp for
# the lead's ruling):
#
#   py_fixtures       (below) — runner.py alone, temp output vs expected/ cmp
#   xlayer_fixture_node        — the real HTTP surface: upload → create → compute → result
#   web/tests/xlayerGoldenFrames.test.ts — the front end's own frame decoder
#
# The node layer is its own binary rather than a shelled-out script because the seams it
# judges (DCM2 framing on the upload route, params validation of a JSON request, the compute
# trigger, the result/window encoders) only exist inside the server process.
add_executable(dc_xlayer_fixture_node_test tests/xlayer_fixture_node_test.cpp src/http_server.cpp src/trust_store.cpp ${DC_SHA_HEADER})
target_include_directories(dc_xlayer_fixture_node_test PRIVATE ${CMAKE_BINARY_DIR}/generated)
add_dependencies(dc_xlayer_fixture_node_test dc_build_sha)
target_link_libraries(dc_xlayer_fixture_node_test PRIVATE dc_core dc_static Threads::Threads)
if(WIN32)
  target_link_libraries(dc_xlayer_fixture_node_test PRIVATE ws2_32)
endif()
add_test(NAME xlayer_fixture_node COMMAND dc_xlayer_fixture_node_test)

# The runner layer of the same fixtures: no server, no registry — just the interpreter the
# script card spawns, replaying each case's --in directory and comparing its output files
# with expected/ byte for byte. Same SKIP rule as py_runner below: no runtime, no run.
#
# `cmake -P` rather than `bash -c`: the test surface must not require a POSIX shell, and on
# a Windows runner `bash` is the WSL launcher more often than a shell (see
# tests/run_py_suite.cmake).
add_test(NAME py_fixtures
  COMMAND ${CMAKE_COMMAND} -DSUITE=test_fixtures.py
          -P ${CMAKE_SOURCE_DIR}/tests/run_py_suite.cmake)
# The suite exits 0 on SKIP so a missing runtime is not a failure; without this property
# CTest would report that no-op as a pass and "not applicable" would look "verified".
set_tests_properties(py_fixtures PROPERTIES SKIP_REGULAR_EXPRESSION "SKIP:")

# The runner's own 37-case suite (backend/tests/py/test_runner.py), registered so CI runs the
# Python half of the data channel too — it is the only oracle for the frame codec on that
# side. Same SKIP rule as above: no runtime, no run, no failure.
add_test(NAME py_runner
  COMMAND ${CMAKE_COMMAND} -DSUITE=test_runner.py
          -P ${CMAKE_SOURCE_DIR}/tests/run_py_suite.cmake)
set_tests_properties(py_runner PROPERTIES SKIP_REGULAR_EXPRESSION "SKIP:")

# What the two properties above (and run_py_suite.cmake's DC_PYRUNTIME handling) promise is
# checked from the outside here: a missing override must skip *and* CTest must report Skipped,
# a present one must run and pass. Without this, deleting either line silently returns CI to
# "the suite did not run and the build is green".
add_test(NAME py_suite_contract
  COMMAND ${CMAKE_COMMAND}
          -DBUILD_DIR=${CMAKE_BINARY_DIR}
          -DCTEST_COMMAND=${CMAKE_CTEST_COMMAND}
          -DVENDORED_RUNTIME=${CMAKE_SOURCE_DIR}/../third_party/pyruntime
          -P ${CMAKE_SOURCE_DIR}/tests/py_suite_contract.cmake)

# Zero-special-case gate (scripts/check-zero-special-case.sh): the script card is one
# ordinary function card, so the generic web infrastructure (bindings, dependency graph,
# migration, card metrics, connection geometry) must not know its kind. The gate greps the
# four discriminating literals in that layer and allows them only inside workspaceStore.ts's
# script-card sections (lead's whitelist is documented in the script header). Registered
# here rather than in the web job because CI's test surface is ctest + vitest, and this is a
# cross-file invariant, not a front-end unit test. The script also self-tests its scanner
# against synthetic files first, so "clean" can be told apart from "the scanner broke".
#
# The gate is a bash script (grep + synthetic fixtures), so it is POSIX-only. On Windows the
# test is still registered and prints SKIP: letting `bash` resolve to the WSL launcher would
# fail with "no installed distributions", a red that says nothing about the code.
if(UNIX)
  add_test(NAME zero_special_case
    COMMAND bash ${CMAKE_SOURCE_DIR}/../scripts/check-zero-special-case.sh)
else()
  add_test(NAME zero_special_case
    COMMAND ${CMAKE_COMMAND} -E echo
            "SKIP: zero_special_case (POSIX-shell gate; run scripts/check-zero-special-case.sh on Linux/macOS)")
endif()
set_tests_properties(zero_special_case PROPERTIES SKIP_REGULAR_EXPRESSION "SKIP:")

# Path rules for the packaged UI: traversal, allow-listed extensions, SPA fallback.
add_executable(dc_trust_store_test tests/trust_store_test.cpp src/trust_store.cpp)
target_include_directories(dc_trust_store_test PRIVATE src)
target_link_libraries(dc_trust_store_test PRIVATE dc_core)
add_test(NAME trust_store COMMAND dc_trust_store_test)

add_executable(dc_static_test tests/static_path_test.cpp)
target_link_libraries(dc_static_test PRIVATE dc_static)
add_test(NAME static_paths COMMAND dc_static_test)

# HTTP Origin gate (tests/origin_gate_test.cpp): the wildcard Access-Control-Allow-Origin
# let any page the user had open read responses from 127.0.0.1. The rule now is: no Origin →
# response unchanged (curl and scripts), loopback Origin → echoed, anything else → 403. The
# test runs the real server on an ephemeral port; src/http_server.cpp is compiled into it
# directly because the decision lives in the connection loop, not in a header worth faking.
add_executable(dc_origin_gate_test tests/origin_gate_test.cpp src/http_server.cpp src/trust_store.cpp ${DC_SHA_HEADER})
target_include_directories(dc_origin_gate_test PRIVATE ${CMAKE_BINARY_DIR}/generated)
add_dependencies(dc_origin_gate_test dc_build_sha)
target_link_libraries(dc_origin_gate_test PRIVATE dc_core dc_static Threads::Threads)
if(WIN32)
  target_link_libraries(dc_origin_gate_test PRIVATE ws2_32)
endif()
add_test(NAME origin_gate COMMAND dc_origin_gate_test)

# HTTP body cap (tests/body_limit_test.cpp): the 256 MiB upload tier (decision
# 2026-11-27-200m-import-tier) was measured with the perf harness only; this registers the
# rejection boundary as a permanent case. A declared Content-Length over the cap must earn
# an immediate 413 with zero body bytes sent, and the listener must stay usable. Same
# in-process server pattern as origin_gate (src/http_server.cpp compiled in directly).
add_executable(dc_body_limit_test tests/body_limit_test.cpp src/http_server.cpp src/trust_store.cpp ${DC_SHA_HEADER})
target_include_directories(dc_body_limit_test PRIVATE ${CMAKE_BINARY_DIR}/generated)
add_dependencies(dc_body_limit_test dc_build_sha)
target_link_libraries(dc_body_limit_test PRIVATE dc_core dc_static Threads::Threads)
if(WIN32)
  target_link_libraries(dc_body_limit_test PRIVATE ws2_32)
endif()
add_test(NAME body_limit COMMAND dc_body_limit_test)

# /api/trust route contract (tests/trust_route_test.cpp): trust_store_test covers the record,
# the panel test covers the UI against a mock — neither executes this route. Status codes, the
# "decide before recording" rule, bad-hash shape, verb allow-list, the Origin gate on a write,
# a corrupt record (trust nothing) and a store-less backend (503) are all decided in route().
add_executable(dc_trust_route_test tests/trust_route_test.cpp src/http_server.cpp src/trust_store.cpp ${DC_SHA_HEADER})
target_include_directories(dc_trust_route_test PRIVATE ${CMAKE_BINARY_DIR}/generated tests)
add_dependencies(dc_trust_route_test dc_build_sha)
target_link_libraries(dc_trust_route_test PRIVATE dc_core dc_static Threads::Threads)
if(WIN32)
  target_link_libraries(dc_trust_route_test PRIVATE ws2_32)
endif()
add_test(NAME trust_route COMMAND dc_trust_route_test)

# Event stream contract (tests/events_stream_test.cpp): the log the front end keys automatic
# runs on. Ordering (computing → done | error), the monotonic `since` cursor, and the dedupe
# that stops a repeated upstream change from re-announcing an already-dirty card — the source
# of the auto-run feedback loop — plus the HTTP route that exposes it.
add_executable(dc_events_stream_test tests/events_stream_test.cpp src/http_server.cpp src/trust_store.cpp ${DC_SHA_HEADER})
target_include_directories(dc_events_stream_test PRIVATE ${CMAKE_BINARY_DIR}/generated tests)
add_dependencies(dc_events_stream_test dc_build_sha)
target_link_libraries(dc_events_stream_test PRIVATE dc_core dc_static Threads::Threads)
if(WIN32)
  target_link_libraries(dc_events_stream_test PRIVATE ws2_32)
endif()
add_test(NAME events_stream COMMAND dc_events_stream_test)

# The console/browser launch rule (ui_launch.h). Header-only decision, so no platform code is
# involved: this is the half of "double-click opens nothing" that a Linux CI can actually judge.
# What it protects: the old rule required `isatty(stdout)`, and a launcher-started process has
# no console — so the browser silently never opened while the server ran fine.
add_executable(dc_ui_launch_test tests/ui_launch_test.cpp)
target_include_directories(dc_ui_launch_test PRIVATE src)
add_test(NAME ui_launch COMMAND dc_ui_launch_test)

# Accuracy audit (tests/dd.h): recompute every engine operation in double-double
# (~106 bits, u ≈ 1e-32) and report how many of double's 15.95 digits the shipped code
# actually keeps. This is NOT a differential fixture — it has no expected values, only
# measured error against a reference that is ~15 digits better than the thing it judges.
# Well-conditioned cases are gated on the textbook bound (a breach is a bug); Hilbert and
# near-singular cases are reported only, because there the error belongs to κ, not to the
# code — conflating the two is how a conditioning problem gets "fixed" forever.
# -ffp-contract=off: dd's error-free transformations assume each multiply and add rounds
# exactly once. FMA contraction would fold them together and silently destroy the residual.
add_executable(dc_dd_oracle_test tests/dd_oracle_test.cpp tests/dd_oracle.cpp)
target_link_libraries(dc_dd_oracle_test PRIVATE dc_core)
if(CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang")
  target_compile_options(dc_dd_oracle_test PRIVATE -ffp-contract=off)
endif()
add_test(NAME dd_oracle COMMAND dc_dd_oracle_test)

# Opt-in advanced-math capability: default unknown, explicit enable known.
add_executable(dc_advanced_math_test tests/advanced_math_test.cpp)
target_link_libraries(dc_advanced_math_test PRIVATE dc_core)
add_test(NAME advanced_math COMMAND dc_advanced_math_test)
add_test(NAME advanced_math_fixtures
  COMMAND ${CMAKE_COMMAND} -E env DC_ADVANCED_MATH=1
          $<TARGET_FILE:dc_fixture_run>
          ${CMAKE_SOURCE_DIR}/../web/tests/fixtures/xlayer/advanced_math.v1.json
          ${CMAKE_SOURCE_DIR}/../web/tests/fixtures/xlayer/advanced_math_matrix.v1.json)

# Algebraic invariants (tests/matrix_invariants_test.cpp): identities that hold for ANY
# correct implementation — A*I == A, (A·B)ᵀ = Bᵀ·Aᵀ, det(A·B) = det(A)·det(B),
# solve(A, A·y) == y. This is the third failure class, and the only gate that sees it: a
# wrong function or a flipped index is invisible to the fixtures (both engines run the same
# line) and invisible to the accuracy audit (a wrong answer can be computed very precisely).
add_executable(dc_matrix_invariants_test tests/matrix_invariants_test.cpp)
target_link_libraries(dc_matrix_invariants_test PRIVATE dc_core)
add_test(NAME matrix_invariants COMMAND dc_matrix_invariants_test)

# P0 prototype for the accuracy-warning feature (tests/kappa_probe_test.cpp). It measures
# whether perturbing the LEAF data can recover the end-to-end condition number of a
# multi-node chain, and confirms the gap that motivated the approach: node 2's own
# subtraction is exact (Sterbenz), so a per-node dd check reports "15 digits" while the
# chain has lost almost all of them. Not a product feature — a falsifiable experiment. If
# it stops asserting cleanly, the design is wrong and no warning should be built.
add_executable(dc_kappa_probe_test tests/kappa_probe_test.cpp tests/dd_oracle.cpp)
target_link_libraries(dc_kappa_probe_test PRIVATE dc_core)
if(CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang")
  target_compile_options(dc_kappa_probe_test PRIVATE -ffp-contract=off)
endif()
add_test(NAME kappa_probe COMMAND dc_kappa_probe_test)

# On-demand accuracy endpoint (src/accuracy.cpp). Two jobs: the estimate must agree with
# the published result it is judging, and it must decline — not guess — where it would be
# blind (chained inputs) or has nothing to look at (never computed).
add_executable(dc_accuracy_test tests/accuracy_test.cpp)
target_link_libraries(dc_accuracy_test PRIVATE dc_core)
add_test(NAME accuracy COMMAND dc_accuracy_test)

# Card-layer fixtures: the SAME JSON the TypeScript side parses
# (web/tests/cardFixtures.test.ts). TS judges how a card becomes port bindings; this judges
# what those bindings compute. Together they are the referee the v2 schema decision demands.
add_executable(dc_card_fixture_run tests/card_fixture_run.cpp)
target_link_libraries(dc_card_fixture_run PRIVATE dc_core)
add_test(NAME card_fixtures
  COMMAND dc_card_fixture_run ${CMAKE_SOURCE_DIR}/../web/tests/fixtures/cards/function-card.v2.json)

# Unit resolver parity (tests/units_test.cpp): reads the SAME web/tests/fixtures/units/parse.json
# that web/tests/units.test.ts judges the TS resolver with. Two ports of one registry drift
# silently unless one fixture convicts both, so this is the referee for
# docs/decisions/2026-11-18-units-v1.md §二 and for the conversion card's factor constants.
add_executable(dc_units_test tests/units_test.cpp)
target_link_libraries(dc_units_test PRIVATE dc_core)
add_test(NAME units_resolver
  COMMAND dc_units_test ${CMAKE_SOURCE_DIR}/../web/tests/fixtures/units/parse.json)

# Unit WARNINGS (units L1b / B1, backend side): the static check behind the formula card's
# "these two columns do not measure the same thing" advice. Reads
# web/tests/fixtures/units/warnings.json and requires EXACTLY the listed warnings per case —
# including the silent cases (ambiguous / unknown / nested / same-dimension), which are the
# half of the contract that keeps the warning bar worth reading. Beyond the fixture the test
# asserts the additive rule: numbers, error code and state are untouched.
add_executable(dc_units_warnings_test tests/units_warnings_test.cpp)
target_link_libraries(dc_units_warnings_test PRIVATE dc_core)
add_test(NAME units_warnings
  COMMAND dc_units_warnings_test ${CMAKE_SOURCE_DIR}/../web/tests/fixtures/units/warnings.json)

# Auto-conversion (units L2b, opt-in tier): `web/tests/fixtures/units/auto-convert.json` is
# read by this test AND by web/tests/unitsAutoConvert.test.ts. Same-dimension `+`/`-` pairs of
# direct column operands convert as value*factorRight/factorLeft; cross-dimension, nested and
# non-auto policies never convert. The test also pins the property that makes the tier safe to
# ship: `evaluate()` (no policy) is byte-identical to the values it always produced.
add_executable(dc_units_autoconvert_test tests/units_autoconvert_test.cpp)
target_link_libraries(dc_units_autoconvert_test PRIVATE dc_core)
# The second argument is the xlayer expression fixture: replayed under `auto` with no provable
# unit, it must reproduce `evaluate()` bit for bit (73 expressions).
add_test(NAME units_autoconvert
  COMMAND dc_units_autoconvert_test ${CMAKE_SOURCE_DIR}/../web/tests/fixtures/units/auto-convert.json
          ${CMAKE_SOURCE_DIR}/../web/tests/fixtures/xlayer/expression.v1.json)

# Engine-layer perf gate (docs/decisions/2026-10-29-perf-gate.md): dc_bench calls
# ExprEngine::evaluate / evaluateMatrix directly — no HTTP, no server, no service restarts.
# Opt-in like diff_fuzz / nodes_stress: without DC_RUN_BENCH=1 the binary itself exits 101 and
# ctest records "Not Run" (SKIP_RETURN_CODE), so CI stays fast and deterministic. No Python
# needed: the gate is a self-contained C++17 binary linked against dc_core.
add_executable(dc_bench bench/bench_engine.cpp)
target_link_libraries(dc_bench PRIVATE dc_core)
# The gate's CWD is whatever build dir ctest runs from — including nested independent
# builds (backend/build/<subdir>) where the old relative probe missed backend/bench and
# the gate failed as "missing budgets" although the files ship with the repo. Pin the
# source bench dir at compile time so any CWD resolves it; a relocated binary without
# the source tree falls back to the relative probe and still fails closed.
target_compile_definitions(dc_bench PRIVATE DC_BENCH_SOURCE_DIR="${CMAKE_CURRENT_SOURCE_DIR}/bench")
add_test(NAME perf_gate COMMAND dc_bench)
set_tests_properties(perf_gate PROPERTIES SKIP_RETURN_CODE 101)

# Both opt-in gates below need a Python interpreter, and find_package must run BEFORE
# the add_test calls that expand ${Python3_EXECUTABLE} — otherwise the variable is empty,
# the command degenerates to the bare script path, and ctest fails with BAD_COMMAND
# ("permission denied"). Learned the hard way while wiring the fuzz gate.
find_package(Python3 COMPONENTS Interpreter QUIET)

# Path/hint regression for the gate itself (opt-in, same tier): from a nested throwaway
# CWD the default budgets/baseline must be FOUND (gate reaches its verdict, exit 0/1 —
# which one depends on the machine, not on the path), a genuinely missing file must
# still fail closed with the absolute path in the message, and the opt-in skip stays.
if(Python3_Interpreter_FOUND)
  add_test(NAME perf_gate_paths
    COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/perf_gate_paths.py
            --cpp-bin $<TARGET_FILE:dc_bench> --bench-dir ${CMAKE_CURRENT_SOURCE_DIR}/bench)
  set_tests_properties(perf_gate_paths PROPERTIES SKIP_RETURN_CODE 101)
endif()

# Differential fuzz: random expressions evaluated by BOTH engines (C++ here, the TS
# reference via web/scripts/diff_fuzz.mjs importing src/core/expression.ts itself), with
# numeric results AND structured errors (code/position/params) compared. Fixed fixtures
# cover hand-written cases; this keeps discovering new divergences. Opt-in like http_stress:
# without DC_RUN_FUZZ=1 the gate exits 101 and ctest records "Not Run" — CI stays fast and
# deterministic. Seeds are explicit (--seed); divergences print a minimal repro.
add_executable(dc_diff_run tests/diff_run.cpp)
target_link_libraries(dc_diff_run PRIVATE dc_core)
if(Python3_Interpreter_FOUND)
  add_test(NAME diff_fuzz
    COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/fuzz_gate.py
            --script ${CMAKE_SOURCE_DIR}/../web/scripts/diff_fuzz.mjs
            --cpp-bin $<TARGET_FILE:dc_diff_run> --iters 2000)
  set_tests_properties(diff_fuzz PROPERTIES SKIP_RETURN_CODE 101)
endif()

# Stress gate: hammer the HTTP server with malformed requests and assert the process
# survives (the 2026-10-18 audit found std::stoul terminating the whole process from a
# detached connection thread). Opt-in via DC_RUN_STRESS=1 so CI stays fast: without it
# the script exits 101 and ctest records "Not Run" instead of a silent pass. It always
# binds a throwaway port — never 37811, where the default service port lives.
if(Python3_Interpreter_FOUND)
  # Node-registry concurrency (2026-10-27): evaluation no longer holds the registry lock,
  # so concurrent create / params-rewrite / window-read / delete must not deadlock, crash,
  # or publish a result whose definition was replaced mid-computation. Same opt-in gate.
  add_test(NAME nodes_stress
    COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/stress/nodes_stress.py
            --binary $<TARGET_FILE:dc_backend> --threads 8 --rounds 25)
  set_tests_properties(nodes_stress PROPERTIES SKIP_RETURN_CODE 101)

  add_test(NAME http_stress
    COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/stress/stress_test.py
            --binary $<TARGET_FILE:dc_backend> --port 37911
            --rounds 2 --threads 20 --requests 5)
  set_tests_properties(http_stress PROPERTIES SKIP_RETURN_CODE 101)
endif()

# ── engine-scaling benchmark (separate from the perf_gate budget) ──────
# dc_bench_scale prints one JSONL row per measured sample (elapsed_ms + status) and reads
# no baseline / writes no file, so it is not a CI budget: the scaling study itself is run
# by the caller. What IS registered here is a deterministic small smoke run per family. The
# binary exits 0 only when EVERY sample passed its own independent check (long-double
# recomputation for elem/reduce/quantile/window, sampled dot products for matmul, known
# solution + relative residual for solve), so a silently wrong engine result in any family
# turns into a red test instead of a plausible-looking number.
add_executable(dc_bench_scale bench/bench_scale.cpp)
target_link_libraries(dc_bench_scale PRIVATE dc_core)

foreach(_scale_case elem reduce quantile window)
  add_test(NAME bench_scale_${_scale_case}
    COMMAND dc_bench_scale --rows 64 --cols 4 --case ${_scale_case} --samples 2 --warmup 1)
endforeach()
foreach(_scale_case matmul solve)
  add_test(NAME bench_scale_${_scale_case}
    COMMAND dc_bench_scale --rows 24 --cols 24 --case ${_scale_case} --samples 2 --warmup 0)
endforeach()
# Rectangular matmul exercises the (rows x cols) * (cols x cols) path too.
add_test(NAME bench_scale_matmul_rect
  COMMAND dc_bench_scale --rows 16 --cols 8 --case matmul --samples 1 --warmup 0)

# CLI guards: bad rows / unknown case / missing --rows must fail loudly (exit 2), so the
# pass/fail flag is inverted with WILL_FAIL.
add_test(NAME bench_scale_cli_bad_rows COMMAND dc_bench_scale --rows 0 --cols 4 --case elem)
add_test(NAME bench_scale_cli_bad_case COMMAND dc_bench_scale --rows 8 --cols 4 --case nope)
add_test(NAME bench_scale_cli_missing_rows COMMAND dc_bench_scale --cols 4 --case elem)
set_tests_properties(bench_scale_cli_bad_rows bench_scale_cli_bad_case
                     bench_scale_cli_missing_rows PROPERTIES WILL_FAIL TRUE)

if(Python3_Interpreter_FOUND)
  add_test(NAME bench_harness_protocol
    COMMAND ${Python3_EXECUTABLE} -B ${CMAKE_CURRENT_SOURCE_DIR}/../scripts/perf/test_perf.py)
endif()
