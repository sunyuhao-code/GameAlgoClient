# Optional performance module (experimental)

Import `@gamepropel/sdk-wechat/performance` explicitly. The normal SDK entry does
not import or initialize it. It owns no SDK client, queue, storage or network.

```ts
import { createPerformanceMonitor } from "@gamepropel/sdk-wechat/performance";
const monitor = createPerformanceMonitor({
  enabled: true, sampleRate: 1, sessionId, monitoringId, buildId,
  now: monotonicMilliseconds, wallNow: () => Date.now(),
});
monitor.frame(); // exactly once in your existing engine loop
monitor.setScene("battle");
monitor.markReady();
monitor.pause("ad");
monitor.resume("ad");
monitor.flush();
const localEvents = monitor.pendingEvents();
monitor.dispose();
```

The host defaults to `wx`; `host` can be injected. Supply a verified monotonic
millisecond engine clock and unique ASCII monitoring ID. Matching on/off lifecycle
and error callbacks are used when available; unsupported hooks require explicit
pause/resume calls. Set `captureErrors: false` to disable automatic error capture.
All hooks detach on disposal or window-budget exhaustion.

Default disabled; default enabled sample rate is 10%. There are 32 histogram
buckets, at most 20 windows (first 30 seconds, then 60 observed seconds), 4 fault
and 4 loading records, 8 fingerprint entries, 4 active spans and 16 pause reasons.
Pause-reason overflow stays paused and sets `status().pauseLimitReached` until a
new monitor is created. The memory queue holds at most 32 records of 4 KiB each.

Omit `sink` to keep everything local. A sync/async sink returns `"accepted"`
(ownership transferred), `"retry"` (retain), or `"drop"` (remove). At most one
underlying call is active even if it never settles. `flush`/`dispose` are synchronous
and never await a stuck sink. Retained records older than 24 hours are discarded
on transfer. The module has no persistent queue, retry timer, server registration,
remote policy or independent server quotas. Recreate it on session/identity changes.

Engine cadence is not GPU time. Explicit `startLoading`/`endLoading` measure spans;
`reportError` records caught errors. Unsupported metrics are marked unavailable.
Mobile host performance needs device validation before production rollout.
