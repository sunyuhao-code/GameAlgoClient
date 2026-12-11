# Optional H5 performance monitoring (experimental)

Import `@gamepropel/sdk-taptap-h5/performance` explicitly. The normal SDK entry does
not import this module. The monitor imports no client, ad manager, session manager,
storage, network transport or third-party dependency. It never patches SDK methods.

The monitor is **disabled by default**. This first delivery provides portable
aggregation, the H5 host adapter, bounded local records and a sink interface.
Server-managed performance budgets, event registration, dashboards, durable
delivery are separate work; this package does not enable
them or silently exempt events from existing quotas. Other SDKs have optional
adapters described in `performance/README.md` in the source repository.

## Local validation without uploading

```ts
import { createPerformanceMonitor } from "@gamepropel/sdk-taptap-h5/performance";

const bootStartMs = performance.now(); // capture at actual game bootstrap
const perf = createPerformanceMonitor({
  enabled: true,
  sampleRate: 1, // local testing; default is 0.1
  sessionId: "local-test-session",
  buildId: "development-1",
  frameSource: "raf", // automatic browser callback cadence
  bootStartMs,
  // No sink means no upload, storage access or network activity.
});

// When the game is actually playable:
perf.markReady();

// Call alongside your game's existing scene change; no tracker is monkey-patched.
perf.setScene("battle");
perf.pause("external_ad");
perf.resume("external_ad");

await perf.flush(); // seal current window
console.log(perf.pendingEvents());
await perf.dispose();
```

For real game-loop cadence, choose `frameSource: "engine"` and call
`perf.frame(performance.now())` exactly once per game frame. In engine mode the
monitor does not run a second rAF loop. In rAF mode `frame()` is ignored to prevent
double counting. Neither source measures physical presentation or GPU time.

## Connecting an upload sink

The sink receives immutable records and an `AbortSignal`. It returns:

- `accepted`: ownership passed to the sink; the local record can be removed.
- `retry`: retain the same record and ID for another attempt.
- `drop`: permanently discard this record.

Throws, invalid return values and timeouts behave as `retry`. Sink calls are
serialized. Default timeout and foreground transfer interval are both 5 seconds.
If a sink ignores cancellation, further calls wait until that original call
settles. `sinkUnresponsive` exposes this condition; late admission still settles
the original record. Disposal does not wait forever for a non-cooperative sink.
Automatic transfer runs while collection is active; after budget exhaustion or
disposal, use an explicit `flush()` to retry any retained records.
Respect the abort signal, make retries idempotent using `event.id`, and do not
return `accepted` until your sink has taken responsibility for the record.
`acceptedBySink` is **not** a server acknowledgement or proof of disk persistence.

For an explicitly configured pilot, a sink can use existing public SDK APIs:

```ts
await client.waitForReady();
const perf = createPerformanceMonitor({
  enabled: true,
  sessionId: client.tracker.currentSessionId(),
  buildId: "20261211.1",
  frameSource: "engine",
  sink: event => client.tracker.trackEvent(event.type, event.payload, {
    sessionId: event.sessionId,
    timestamp: event.occurredAt,
  }) ? "accepted" : "drop",
});
```

This pilot uses **ordinary/custom event quotas and the existing shared SDK queue**.
It is not the future isolated production delivery lane. Register the four event
types on the server before using it. The existing tracker creates its own event
ID; `monitoring_id + sequence` remains in the payload for correlation. A `false`
return is dropped deliberately rather than repeatedly attempting an exhausted
ordinary quota. Use a separate sink when strict queue/budget isolation is needed.

The monitor represents one SDK session. Dispose it and create another monitor
when the user or SDK session changes; do not send buffered records under a new
identity. Coordinate this through your application's existing lifecycle. Scene,
ad state and SDK session changes are **not automatically read from client internals**.
Call `setScene`, `pause` and `resume` alongside those application actions.

## Lifecycle and measurement

- Page visibility, pagehide/pageshow and freeze/resume are handled automatically.
  Pauses are idempotent per reason; overlapping causes must each be resumed.
  At most 16 distinct reasons are retained. Overflow sets `pauseLimitReached` and
  leaves collection paused until the monitor is recreated.
- The first frame after a scene/pause boundary establishes the timestamp. Background time and
  intervals spanning scene changes are excluded. Foreground long gaps are retained.
  Ordinary window boundaries preserve the previous frame timestamp, including a
  stall immediately following that boundary.
- First window: 30 seconds of valid frame intervals. Following windows: 60 seconds.
  Scene changes, pauses, explicit flush and disposal produce partial windows.
- Maximum 20 windows, 4 fault detail events and 4 loading events per monitor.
  These are hard local ceilings, not cross-tab or user/day enforcement. Exhausting
  the window budget detaches capture listeners and observers.
- Records: at most 32, each at most 4 KiB UTF-8 including its envelope. They remain
  in memory only; stale records older than 24 hours are discarded before transfer.
  Page termination can lose records. No sink means records remain inspectable.
- Window sealing/serialization is deferred out of the rAF/engine frame callback.
  Short sessions can submit a partial window without waiting 30 seconds.
- Long Task observers are optional. `long_tasks_available` distinguishes missing
  observation from zero tasks. Delayed entries beginning before the current window
  are counted as unattributed, not assigned to the current scene's task totals.
- Error capture is optional (`captureErrors: false` disables it). Fingerprints
  retain repeated occurrence counts with a cache of at most 8 fingerprints. Detail
  caps do not suppress window occurrence counts. URL queries/fragments, GameAlgo
  keys and Bearer tokens are scrubbed; arbitrary application text is not guaranteed
  free of personal data. Omit automatic capture if error messages contain such data.

`startLoading(name)` / `endLoading(name)` measure explicitly delimited wall elapsed
time on the monotonic clock, with `crossed_pause` flagged. `markReady()` records one
startup span. A valid early `bootStartMs` gives `boot_to_ready`; otherwise the scope
is `monitor_to_ready`. Startup is anchored to creation, not the last scene switch.

Pass an existing `canvas` to observe context loss/restoration. The monitor does not
create contexts, call `preventDefault`, suspend the engine or rebuild resources.
After successful engine recovery call `markRendererReady()`. Browser context
restoration and successful engine rendering are distinct fault stages.

Call `dispose()` when replacing the monitor. Capture stops synchronously and the
returned promise waits for the final bounded sink attempt. Repeated disposal is
safe. Callers may inspect retained records after a failed final transfer.

## Tests

```sh
npm run check:performance       # portable types, source/dist tests, import isolation and bundle budget
npm run check:taptap-h5         # existing H5 suite plus performance tests, source and minified dist
npm run check:web:pack          # actual tarball, legacy compatibility and exported types
npm run check:performance:e2e   # local headless Chrome: actual rAF, stall, observers and lifecycle
npm run check:performance:stress # 10M intervals, 400k errors, 5000 lifecycles, sink failure, 120s soak
```

The browser command requires Chrome/Chromium (or `GAMEALGO_CHROME_PATH`) and fails
if unavailable. It uses an in-memory page and synthetic local sinks, with no live
credentials or server writes. Browser results and bundle checks go under
`.build/performance/`. Mobile TapTap hosts, real iOS/Android devices, sustained
mobile overhead and production ingestion are not covered by desktop tests.
