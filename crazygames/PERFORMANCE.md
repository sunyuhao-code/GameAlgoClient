# Optional browser performance module (experimental)

Import `createPerformanceMonitor` from `@gamepropel/sdk-crazygames/performance` explicitly.
The default SDK entry never imports or initializes it. This entry uses the H5
adapter with the same options, lifecycle, sampling and event protocol.

```ts
import { createPerformanceMonitor } from "@gamepropel/sdk-crazygames/performance";
const perf = createPerformanceMonitor({
  enabled: true, sampleRate: 1, sessionId, buildId, frameSource: "engine",
});
perf.frame(performance.now()); // once per game frame
perf.setScene("battle");
perf.markReady();
perf.pause("ad");
perf.resume("ad");
await perf.flush();
const localEvents = perf.pendingEvents();
await perf.dispose();
```

Use `frameSource: "raf"` for automatic browser callbacks instead of manual frames.
Default disabled; sample rate defaults to 10% when enabled. The memory-only queue
has at most 32 events of 4 KiB each. Default: one complete 5-minute window, no partial windows; independent errors
allow up to 20 details (3/minute), plus 4 render and 4 loading records. Overlapping pauses must
each be resumed; more than 16 reasons stays paused until a new monitor is created.
No sink means no upload. A sink receives `(event, abortSignal)` and returns
`"accepted"`, `"retry"` or `"drop"`. Calls are serialized; timeout defaults to 5s.
If cancellation is ignored, further calls wait for the original call to settle;
disposal never waits forever. Admission is not server acknowledgement.

Visibility/page lifecycle is automatic. Optional error and Long Task observation
can be disabled with `captureErrors` / `captureLongTasks`. An optional existing
`canvas` supports WebGL loss/restoration observations. No client methods are patched,
and no SDK queue, quotas, storage or transport are read. Call game/ad scene/pause
methods explicitly and recreate the monitor when session or identity changes.
Use the optional persistent tracker bridge for daily limits (at most 33/day).
Server standard-event registration and device validation remain
separate rollout work.
