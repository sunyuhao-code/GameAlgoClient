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

## Remaining rollout work

Mobile H5/miniapp hosts and real native devices have not been profiled. Native
synchronous admission callbacks require a fast, bounded sink; the stress numbers
above must not be attributed to native collectors or network delivery. Production
server event registration, separate quotas/queue, remote sampling/kill switch and
histogram-aware reporting remain separate work. Nothing was published or enabled
in a live game by these checks.
