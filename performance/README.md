# Portable performance module and SDK rollout

`src/` is a platform-independent TypeScript implementation: no DOM types, globals,
SDK internals, storage or transport. `tsconfig.json` checks against ES2022 only.
The H5 adapter is the optional `taptap-h5/src/performance.ts` entry. Import graph
checks ensure the ordinary H5 SDK never pulls it in and the monitor never pulls
in the ordinary SDK. There is no `navigator.locks` requirement.

All SDKs are intended targets. Only the H5 adapter ships in this change:

| SDK | Planned host adapter | Reuse |
| --- | --- | --- |
| TapTap H5 | Implemented: rAF/manual frames, visibility, Long Task, JS/WebGL events | TS collector + H5 adapter |
| Web / CrazyGames | Browser lifecycle plus their explicit game-loop hook | TS collector, browser adapter where available |
| WeChat / Douyin | Host frame/lifecycle/error APIs, manual frame fallback | TS collector with miniapp adapter |
| Maker / Lua | Engine update clock, app lifecycle, runtime error hooks | Native Lua implementation, same fixtures/protocol |
| Unity / Godot | Engine process/update callback and app pause/error hooks | Native implementation, same fixtures/protocol |
| Android / iOS | Opt-in frame callbacks appropriate to the host; engine adapters preferred for games | Native implementation, same fixtures/protocol |
| REST/headless | Explicit spans/events only; no fabricated render FPS | Explicit instrumentation, same protocol |

Future adapters should remain optional and should not alter initialization, ads,
session state, business quotas, storage or transport in their existing SDKs. A host
adapter supplies monotonic/wall clocks, frame timestamps, lifecycle boundaries,
capability information and an explicit sink. Native SDKs do not run TypeScript.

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

## Production rollout gates still outstanding

1. Server-owned event registration/schema and independent performance budgets,
   with idempotent quota reservation and event acceptance.
2. A bounded isolated production sink with explicit admission/delivery semantics;
   the optional existing-tracker pilot consumes its original quotas/queue.
3. Remote policy, sampling, expiry/kill switch and game/user cost protection.
4. Histogram-aware reports, weighted aggregation, sample/coverage/censoring display.
5. Mobile host testing and overhead validation, followed by 1%/5%/10% rollout.

Additional platform adapters then use the same fixtures before cross-platform
comparison is enabled. Keep startup scopes and target frame rates separate, and
state when the window budget only covers the beginning of a session.

## Initial validation (2026-12-11)

- H5 source tests: 267 passed, including 25 performance tests.
- The same 267 tests passed against the minified publishable modules.
- ES2022-only portable-core type check, actual npm tarball import/types, legacy
  package compatibility, import isolation and existing H5 production bundle checks passed.
- Desktop Chrome passed both the existing SDK integration scenario and the new
  performance scenario: real rAF, a real blocking task and Long Task observer,
  scene/background boundaries, errors, WebGL events and listener cleanup.
- Optional browser bundle: 14,875 bytes / 5,602 bytes gzip; the default entry's
  module graph does not include it. No new runtime dependency was added.

Logs and browser records are generated locally under `.build/performance/` and
are not committed. These results do not establish mobile-device overhead,
production delivery or other SDK compatibility.
