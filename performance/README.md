# Portable performance module and SDK rollout

`src/` is a platform-independent TypeScript implementation: no DOM types, globals,
SDK internals, storage or direct networking. `tsconfig.json` checks against ES2022 only.
The H5 adapter is the optional `taptap-h5/src/performance.ts` entry. Import graph
checks ensure the ordinary H5 SDK never pulls it in and the monitor never pulls
in the ordinary SDK. There is no `navigator.locks` requirement.

All SDKs now have explicit, optional entries. Existing initialization, ads, session
state, quotas, queues and transport are unchanged. No monitor starts automatically.

| SDK | Entry / host adapter | Validation in this change |
| --- | --- | --- |
| TapTap H5 | `@gamepropel/sdk-taptap-h5/performance`; rAF/manual, visibility, Long Task, JS/WebGL | Browser stress, source/dist tests, installed package |
| Web / CrazyGames | `@gamealgo/web/performance`, `@gamepropel/sdk-crazygames/performance`; browser adapter | Installed packages and types, import isolation |
| WeChat / Douyin | `@gamepropel/sdk-wechat/performance`, `@gamepropel/sdk-douyin/performance`; explicit engine frames, paired host lifecycle/error hooks | Mock host lifecycle, restricted JS host, ESM/CJS tarballs |
| Maker / Lua | `lua/Performance.lua`; explicit frame/lifecycle/error calls | Real Lua/cjson, shared contracts and existing Lua tests |
| Unity | `GamePropelPerformance`; optional `GamePropelPerformanceBehaviour` | Mono + .NET contracts, Editor/Android/iOS managed branches, actual Unity assembly compile |
| Godot | `gamealgo_performance.gd`; optional `gamealgo_performance_node.gd` | Real headless Godot, isolated shared contracts |
| Android | `GameAlgoPerformance`; optional `GameAlgoPerformanceFrameDriver` | JVM contracts, SDK smoke tests, actual Android SDK compile |
| iOS | `GameAlgoPerformance`; optional `GameAlgoPerformanceDisplayLink` | Swift contracts, existing SDK tests, UIKit branch compile against iOS SDK |
| REST/headless | `rest-api/src/performance.ts`; `createManualPerformanceMonitor`, `frameSource: "none"` | No-frame and stalled-sink tests, ES2022-only types |

See [integration examples](INTEGRATION.md), [optional HTTP delivery](DELIVERY.md),
[H5 semantics](../taptap-h5/PERFORMANCE.md) and [validation evidence](VALIDATION.md).
Native/Godot mobile collector lifecycle has been checked in simulators; real-device
overhead remains unverified. Native collectors are separate implementations, not TS runtimes.

## Resource and delivery boundaries

- Default disabled; when explicitly enabled the default session sample rate is 10%.
- 32 frame histogram buckets; 30-second first window, then 60 seconds of observed
  frame intervals; at most 20 windows, 4 fault records and 4 loading records.
- At most 32 in-memory events, 4096 UTF-8 bytes each including the envelope;
  8 error fingerprints, 4 active loading spans and 16 distinct pause reasons.
- Pause reasons are idempotent. If more than 16 reasons overlap, collection stays
  paused until a new monitor is created, with a pause-limit status flag. This
  prevents an untracked pause from accidentally resuming collection.
- Sink is optional. Omit it for local inspection. `accepted` transfers ownership
  to the sink, `retry` retains the record/ID, `drop` removes it. No native collector
  implements networking, persistence, retry timers or a cross-session delivery queue.
  The separately imported [delivery module](DELIVERY.md) supplies an independent
  64-event sender with HTTP batching/retry; ordinary SDK and collector imports
  still do not include or start it.
- Browser sinks are async and timeout-aware; a timed-out but unsettled call blocks
  further sink calls. Manual TS sinks can be async, also only one at a time; manual
  `flush`/`dispose` return synchronously. Both TS adapters discard records older
  than 24 hours when transferring. Native sinks are synchronous **admission callbacks**:
  only enqueue/copy into a bounded application-owned queue and return immediately.
  Native collectors do not implement a TTL; delivery expiry belongs to that sink.
- Native window serialization occurs at window closure, including a due frame.
  Browser/manual TS window closure is deferred. Do not do HTTP or blocking disk I/O
  inside any sink or call the collector from multiple threads.
- Every collector belongs to one session and identity. Recreate it on session/user
  changes; monitoring IDs must be unique per instance. Keep IDs ASCII for consistent
  length limits across ports (Lua applies byte limits).
- Capture capabilities differ. H5 can observe JS errors, Long Tasks and WebGL;
  miniapps capture supported paired on/off error callbacks; Unity's optional component
  subscribes to error/exception/assert logs. Other native ports expose explicit error
  reporting only. Unsupported capture is marked unavailable, not a measured zero.

## V1 contract

Events: `_sdk_perf_environment`, `_sdk_perf_window`, `_sdk_perf_loading`,
`_sdk_perf_fault`. Envelope: `id`, `type`, `sessionId`, `occurredAt`, `payload`.
Payloads are flat scalar maps. Common fields include schema/policy versions,
monitoring ID, sequence, build, sample rate, scene, frame source and target FPS.
Adapters must create a unique monitoring ID per instance and preserve record IDs
on retry. Sampling is stable per session; FNV-1a operates on UTF-16 code units and
uses unsigned 32-bit arithmetic, divided by 2^32, compared strictly below the rate.

`protocol/fixtures/performance-v1.json` is the shared executable specification for
frame thresholds, sums and histograms. Its final null bound means positive infinity.
Each valid positive frame interval contributes to exactly one of 32 buckets.
Threshold counters use strict `>` at 50, 100 and 250ms; intervals over 1000ms also
increment the unclassified-gap counter, and remain in the normal metrics.
Duplicate, negative or invalid timestamps must never produce infinite FPS.

```
fps = 1000 * SUM(interval_count) / SUM(interval_sum_ms)
slow_ratio = SUM(over_50ms_count) / SUM(interval_count)
```

Reset the previous timestamp across scene/pause/session boundaries. `observed_ms`
is the sum of valid frame intervals, not total session duration. `frame_source`
is mandatory and engine and rAF observations must not be merged indiscriminately.
Global quantiles require merging histogram counts using the same histogram version;
report the containing bucket/range, not false precision. The overflow bucket has
no finite upper bound. Do not average per-window FPS or per-window/daily percentiles.

Error detail counts are deltas; repeating fingerprints do not lose occurrence
counts. Fault details have a separate cap from window error counters. Error fields
are scrubbed/truncated and each serialized event stays within 4096 bytes. An
unsupported observer is missing data rather than a measured zero. Performance
records do not establish crash-free sessions or detect process termination/OOM.

## Production rollout gates

The optional sender and corresponding server module now implement isolated
delivery, validated schemas, committed idempotent receipts, separate daily budgets,
7-day storage and weighted histogram-aware query APIs. They are not deployed or
enabled by this change. Complete server provisioning, game integration and request
domain configuration before rollout. Dynamic remote sampling/kill-switch wiring,
dashboard presentation, device networking/overhead checks and 1%/5%/10% rollout
remain deployment work. See [delivery semantics and limits](DELIVERY.md).

Adapters use the same fixtures before cross-platform comparison is enabled.
Keep startup scopes and target frame rates separate, and
state when the window budget only covers the beginning of a session.

## Reproducible checks

```sh
npm run check:core                  # existing JS/REST suites, types, all installed packages, adapter tests
npm run check:performance:e2e       # local browser behavior
npm run check:performance:stress    # local 120-second soak plus synthetic load/lifecycle/failure scenarios
npm run check:performance:native    # Java, Swift, C#, Lua, Godot shared scenarios
npm run check:performance:native -- java swift  # select available toolchains, never silently skip
```

The native runner requires each selected runtime. `PERFORMANCE_JAVAC`,
`PERFORMANCE_JAVA`, `PERFORMANCE_CSC` (Mono compiler), `PERFORMANCE_MONO`,
`PERFORMANCE_DOTNET` and `GODOT_BIN` override discovery. CI uses existing platform
jobs for these deterministic checks; browser stress stays local. Generated logs,
records and measurements are under `.build/performance/` and are not committed.
