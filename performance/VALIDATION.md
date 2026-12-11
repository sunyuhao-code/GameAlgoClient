# Performance validation — 2026-12-11

All results below are local development validation, not a mobile rollout or a
production-delivery claim. The optional module remains disabled by default.

## H5 stress

Command: `npm run check:performance:stress`. Desktop Chrome 155.0.8059.40,
Node 24.21.0, macOS. Chrome CPU throttling is synthetic, not a low-end phone.
The final run finished with an empty failure list.

| Scenario | Workload / result |
| --- | --- |
| Frame accumulator | 5,000,000 records at normal CPU and another 5,000,000 at 4× slowdown; counts, sums and fixed histogram retained |
| Error storms | 100,000 repeated + 100,000 unique inputs at each CPU setting; all occurrence counts retained, at most 4 detail events |
| Create/dispose | 5,000 instances after 500 warm-up instances; zero retained listeners |
| Heap after forced GC | 1,449,504 → 1,461,192 bytes, net +11,688 bytes; this is process JS heap, not per-instance allocation |
| Non-cooperative sink | 20 explicit retries; at most one underlying sink call; late acknowledgement preserved |
| Real rAF | 120,004 ms; 7,199 frame intervals, 3 windows; no queued events at teardown |
| Measured callback total | 87.80 ms across the 120-second rAF run; excludes deferred serialization and sink work |

The frame microbenchmark measures `FrameAccumulator.record()` only, in batches of
1,000 calls. Normal mean 0.01650 µs/call and 4× mean
0.06438 µs/call. The respective P95 **of batch means** was
0.100 / 0.500 µs/call.
These are not individual-callback tail latencies or total SDK overhead. Browser
clock resolution, JIT and other host work affect the numbers. This is a 2-minute
soak, not an hours-long stability test.

The stress run found a real issue: if an async sink ignored its abort signal,
timeout retries could overlap 20 underlying calls. The adapter now retains the
outstanding attempt until it settles, prevents overlap, handles late admission,
and exposes `sinkUnresponsive`. A deterministic regression test covers the fix.

The common collector also caps overlapping pause reasons at 16. Overflow keeps
collection paused until recreation; tests cover 1,000 unique reasons and resumes.
Miniapp adapters release hooks when their window budget is reached.

## Cross-SDK checks

- `npm run check:core` passed: existing H5 source and minified tests, REST contracts,
  portable ES2022 types, legacy package checks, WeChat/Douyin/CrazyGames suites,
  new host-adapter tests and all five installed optional npm entries/types.
- `npm run check:performance:e2e` passed real rAF, a blocking task, Long Task
  observation, scene/background boundaries, sanitized errors, WebGL and disposal.
- Optional H5 bundle: 15,260 bytes / 5,746 bytes gzip. Every default npm entry was
  checked to exclude performance code; every optional entry excludes legacy SDK
  code, storage and transport. No runtime dependency was added to npm packages.
- The first multi-entry miniapp build introduced a `require()` helper chunk,
  which failed the existing restricted-host package test. Independent builds now
  keep both the normal and performance entries standalone; installed CJS/ESM tests
  and restricted JS-host tests passed.
- Java, Swift, C#, Lua and Godot each passed the same 10 executable scenarios and
  four ASCII/Unicode UTF-16 sampling hashes against the portable collector. Inputs
  include 100,000 frames, 10,000 repeated errors, thresholds, invalid clocks,
  window/scene/pause boundaries, loading, sampling, caps and redaction. All expected
  common payload fields and IDs are compared; native wall-clock dates are validated
  as ISO timestamps, not asserted identical to the injected TS clock.
- Android Java 8 target compiled against Android 35; existing JVM smoke tests passed.
- Swift SDK: 50 existing tests passed. The optional CADisplayLink branch typechecked
  against the actual iOS Simulator SDK; simulator execution is covered below.
- Unity: all Editor/Android/iOS managed branches passed (6,423 JSON checks per
  branch plus bridge checks), including new component lifecycle/error/budget tests.
  New code also compiled against Unity 6000.3.28f1's actual CoreModule assembly.
  Shared collector fixtures ran on Mono and .NET 8.
- Lua's existing test scripts passed using Lua 5.5/cjson. Maker lifecycle/clock
  wiring remains explicit; the Maker host itself was not launched.
- Godot 4.7.2 ran isolated performance fixtures with only the new module and driver
  present, proving no legacy client/GDExtension dependency. Existing SDK contracts
  reported 804 passes. The old GDExtension runtime suite was skipped because its
  host binary was absent; this does not affect the independent performance suite.

CI runs deterministic adapter/native contracts in the existing platform jobs.
Browser stress remains a local command. Logs and JSON evidence are generated in
`.build/performance/` (ignored build outputs).

## Native and Godot mobile simulator execution

Standalone apps were installed and driven through the Device panel on iOS 27.0
(ARM64 Simulator) and a fresh Android 15 / API 35 ARM64 emulator. The old Android
emulator was left intact. Only the optional collectors and drivers were included;
the probes have no legacy SDK transport or native bridge dependency.

| Probe | Automated checks | Real background/foreground | Ad pause overlapping background |
| --- | --- | --- | --- |
| Native Swift / CADisplayLink | 8 passed | Passed | Passed |
| Native Java / Choreographer | 7 passed | Passed | Passed |
| Godot / iOS | 8 passed | Passed | Passed |
| Godot / Android | 8 passed | Passed | Passed |

The 31 automated checks cover actual host frames, a deliberately blocked 250 ms
frame, ad pause/resume, disposal, window-budget stop, and 200 driver/node
create/dispose cycles per probe with weak-reference release checks. Swift has an
additional single-driver release check. Background tests open system Settings
and return to the same running instance. Captured events remain identical while
ad-paused; ordinary foreground return resumes frames with no background interval
attributed as a long frame. The verifier also checks event size/uniqueness and
histogram totals. Native `display` and Godot `engine` frame sources stay distinct.

Test setup fixes were confined to these probes: iOS uses UIScene lifecycle;
GDScript weak references have explicit types for debug exports; generated Android
resources are excluded from Godot imports. Godot Android uses OpenGL Compatibility
because this emulator's Vulkan backend failed presentation. Godot iOS uses the
matching 4.7.2 ARM64 simulator engine with a local Metal patch, since the installed
template only shipped an x86_64 simulator archive. The test does not establish
compatibility with an unmodified official iOS template or Android Vulkan.

Build, UI sequence and engine provenance: [simulator/README.md](simulator/README.md).
Verified check results and hashes of captured evidence:
[simulator/RESULTS.json](simulator/RESULTS.json).
Recheck local captures with `node scripts/verify-performance-simulator.mjs`.
These are host-correctness and short lifecycle tests. The apps deliberately stall
and write JSON frequently, so their FPS values cannot measure production SDK
overhead, GPU behavior, real-device performance, or sustained memory stability.

## Independent HTTP delivery validation

The optional delivery modules add a separate bounded queue and explicit HTTP
transport. The ordinary SDK and the collector entries retain their original
import isolation. They do not start or import the new sender automatically.

- Six JavaScript queue/adapter tests cover immutable admission, stable IDs after
  lost/malformed ACKs, one-flight batching, queue/session bounds, 429/backoff,
  eight-attempt ceiling, expiry, terminal 4xx, disposal, restricted miniapp globals
  and bounded streamed ACKs. Existing adapter tests remain green (14 together).
- All five installed npm packages pass collector/delivery ESM/CJS (where supported),
  declaration and import-boundary checks. WeChat/Douyin CJS delivery imports and
  constructs without URL, fetch, DOM, AbortController, Buffer or TextEncoder.
- Actual loopback HTTP through the server application passes for H5, Web,
  CrazyGames, WeChat, Douyin, REST, Java, Swift, Unity managed, Lua and Godot.
  Each source produces environment/loading/window records. The fixture commits
  each first batch and returns 503 instead of its ACK; retries preserve IDs.
  Exactly 33 events and 33 quota units remain, with 11 lost-ACK injections,
  duplicate acknowledgements, zero ordinary event-sink calls and a successful
  authenticated summary query. Closing and reopening the file database retains
  all 33 records. This test uses the actual SQL store against file SQLite.
- Java uses the production HttpURLConnection/org.json adapter on JDK 17. A pinned
  test-only org.json jar substitutes for Android's built-in JSON; it is not shipped.
  The adapter also compiles against the actual Android API 35 SDK, Java 8 target.
- Swift uses the production URLSession transport on macOS. The new source also
  typechecks against the iOS 27 simulator SDK with deployment target iOS 13.
  All 50 existing Swift SDK tests pass.
- Unity's managed sender runs on .NET 8 with a test WebClient transport. The actual
  UnityWebRequest component compiles against Unity 6000.3.28f1 CoreModule,
  UnityWebRequestModule and JSONSerializeModule. Unity's standalone Mono could
  not run WebClient due to a missing System.Console.IsRunningOnAndroid field;
  the .NET host is used explicitly, without claiming an executed Unity player.
- Godot 4.7.2 runs the production HTTPRequest node in the headless engine.
- WeChat/Douyin use request-shaped test hosts backed by real fetch. Lua 5.5/cjson
  runs PerformanceMakerHttp against a fluent Maker-contract host backed by curl.
  The actual miniapp/Maker hosts are not launched by this HTTP test.

Reproduce from the companion server checkout:
`npm run check:performance:e2e -- /absolute/path/to/GameAlgoClient`.
Required tool paths: `PERFORMANCE_JDK`, `PERFORMANCE_UNITY`, `PERFORMANCE_DOTNET`,
`GODOT_BIN`; optional `PERFORMANCE_JSON_JAR` must match the pinned test checksum.
Missing toolchains fail the command; no source is silently skipped. Generated
HTTP evidence is in the server's `.build/performance/delivery-e2e.json`.
Server transaction/auth tests and the disposable MySQL check are documented in
the companion server's `docs/performance-ingestion.md`.
The production adapter passed on disposable MySQL 8.4.13: event/quota rollback,
20 concurrent retries, deduplication, limits, conflicts, environment isolation,
pagination, connection reopening and retention cleanup. A prepared LIMIT numeric
binding issue found by this check was fixed with a bound decimal-string parameter.

## Remaining rollout work

The mobile simulator results above test collectors, not this new HTTP transport.
Miniapp/Maker players, Unity player networking, mobile network transitions and
real-device overhead still need host validation. The earlier collector stress
numbers must not be attributed to network delivery. Server deployment, game
integration, request-domain settings, remote sampling/kill-switch wiring and
dashboard presentation remain deployment work. Nothing was published or enabled
in a live game by these checks.
