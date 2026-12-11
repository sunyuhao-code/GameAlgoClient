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

See [integration examples](INTEGRATION.md), [budgeted tracker bridge](DELIVERY.md),
[H5 semantics](../taptap-h5/PERFORMANCE.md) and [validation evidence](VALIDATION.md).
Native/Godot mobile collector lifecycle has been checked in simulators; real-device
overhead remains unverified. Native collectors are separate implementations, not TS runtimes.

## Resource and delivery boundaries

- Disabled by default. Explicit enablement uses 10% measurement sampling and
  independent 100% fault sampling. One complete 5-minute sample by default;
  short sessions and lifecycle boundaries do not produce partial samples.
- 32 histogram buckets, 32 records of at most 4096 UTF-8 bytes, 20 error
  fingerprints, 8 breadcrumbs, 4 loading spans and 16 pause reasons.
- Frame measurement stops after its window; fault observation continues until
  disposal. Runtime details have a 20-record / 3-per-minute local cap; render
  faults have a separate four-record cap. Context/snapshots run on emission.
- The optional [tracker bridge](DELIVERY.md) enforces a persistent game/user/day
  budget across sessions: environment 4, window 1, loading 4, render 4,
  errors 20 (3/minute), total at most 33 admissions/day. Failed persistence
  rejects admission; there is no implicit process-only fallback.
- The existing SDK queue owns `/v1/events/batch`, retries and ACK handling.
  No new request or ACK format. Collector and bridge import no legacy client;
  public callbacks connect them. Admission does not prove server storage.
- Ordinary SDK/server quotas and registration still apply. Server standard-event
  classification is pending. This implementation changes no server production files.
- Keep collectors on one thread. Native bridges use bounded memory admission
  buffers; Java/Swift defer disk I/O to workers/tasks. The existing tracker owns
  delivery after admission. Native pending buffers can be lost on process death.
- Recreate collector/bridge on identity changes. Keep the budget scope stable
  across sessions/builds and capture the original identity in the tracker callback.
- H5 observes browser errors, Long Tasks, GPU/optional heap and WebGL recovery
  stages. Other engines inject snapshots/context and recovery hooks. SDKs do not
  rebuild engine resources or show recovery UI. Unsupported metrics are unavailable.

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

Local error detail counts are deltas; daily bridge dedup suppresses later deltas
for the same fingerprint. Fault details are not an exact daily occurrence counter. Fault details have a separate cap from window error counters. Error fields
are scrubbed/truncated and each serialized event stays within 4096 bytes. An
unsupported observer is missing data rather than a measured zero. Performance
records do not establish crash-free sessions or detect process termination/OOM.

## Production rollout gates

Server standard-event registration/classification and dashboard queries are
separate work. This change does not enable collection or upload automatically.
Dynamic policy wiring, mobile networking/overhead and staged rollout remain
integration work. See [delivery semantics and limits](DELIVERY.md).

Adapters use the same fixtures before cross-platform comparison is enabled.
Keep startup scopes and target frame rates separate, and
state when the window budget only covers the beginning of a session.

## Reproducible checks

```sh
npm run check:core                  # existing JS/REST suites, types, all installed packages, adapter tests
npm run check:performance:e2e       # local browser behavior
npm run check:performance:stress    # local 120-second soak plus synthetic load/lifecycle/failure scenarios
npm run check:performance:budget:browser # shared IDB budgets, reload, error storm
npm run check:performance:delivery:native # native persistent admission budgets
npm run check:performance:native    # Java, Swift, C#, Lua, Godot shared scenarios
npm run check:performance:native -- java swift  # select available toolchains, never silently skip
```

The native runner requires each selected runtime. `PERFORMANCE_JAVAC`,
`PERFORMANCE_JAVA`, `PERFORMANCE_CSC` (Mono compiler), `PERFORMANCE_MONO`,
`PERFORMANCE_DOTNET` and `GODOT_BIN` override discovery. CI uses existing platform
jobs for these deterministic checks; browser stress stays local. Generated logs,
records and measurements are under `.build/performance/` and are not committed.
