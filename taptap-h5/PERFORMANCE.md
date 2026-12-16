# Optional H5 performance monitoring

Import `@gamepropel/sdk-taptap-h5/performance` explicitly. Default SDK initialization
does not start it or import its implementation. The collector has no SDK client,
storage, queue or network dependency. Upload uses the separately imported
[budgeted tracker bridge](../performance/DELIVERY.md).

```ts
const perf = createPerformanceMonitor({
  enabled: true, sampleRate: 1, // testing; default measurement rate is 0.1
  sessionId, buildId, frameSource: "engine",
  canvas, gl, // optional existing objects; never create a context for monitoring
  context: () => ({ phase: gamePhase, level: levelNumber }),
  rendererInfo: () => ({ render_backend: "webgl", render_resolution: resolution }),
});
perf.frame(performance.now()); // exactly once per engine frame
perf.setScene("battle");
perf.markReady();
perf.pause("ad");
perf.resume("ad");
perf.breadcrumb("ad:closed");
await perf.flush(); // transfers records; default does not seal a partial window
await perf.dispose();
```

No sink means local inspection only. `frameSource: "raf"` automatically schedules
browser callbacks and ignores manual frames. Neither source measures physical
presentation or GPU execution time. Mark menu/ad/loading periods paused if only
gameplay should contribute; the SDK cannot infer business state.

## Collection and event volume

- Disabled by default. Once enabled, measurement sampling is 10%; independent
  `faultSampleRate` defaults to 100%. Unsampled frames still allow error capture.
- One complete window after 300,000 ms of valid foreground frame intervals.
  Scene, pause and disposal do not emit partial samples by default. Intervals
  spanning boundaries are excluded, accumulated valid intervals are retained.
  `mixed_scenes` marks a sample spanning multiple scenes; `scene` is its final
  scene, not a per-scene attribution. `emitPartialWindows:true` is an explicit
  diagnostic override. The daily bridge still admits at most one window.
- Frame scheduling and Long Task observation stop after the window budget. Fault
  listeners continue until disposal. Short sessions can report errors without
  creating a frame sample. Default fault detail cap: 20 per monitor, 3 per minute;
  render faults have a separate cap of 4. Loading records have a cap of 4.
- The bridge deduplicates across sessions/reloads: daily ceilings are environment
  4, window 1, loading 4, render 4, runtime errors 20 (3/minute), total at most 33.
  See [volume semantics](../performance/DELIVERY.md), including server filtering.
- Local records: at most 32, each at most 4096 UTF-8 bytes including envelope;
  20 error fingerprints, 8 breadcrumbs, 4 active loading spans, 16 pause reasons.
  More than 16 simultaneous pause reasons leaves frame collection safely paused.
- Repeated errors aggregate locally. Daily fingerprint dedup makes fault details
  diagnostic samples, not a complete error counter. Strings are length-bounded;
  URL query/fragment, GameAlgo keys and Bearer tokens are redacted. Context should
  contain coarse game state, not player identifiers or sensitive arbitrary text.

## Diagnostics and recovery

`context()` supplies current scalar game state with a `ctx_` prefix. It is read
when emitting, not every frame. `breadcrumb(label)` keeps the last eight bounded
labels. Error details include source/line/column where available, opacity and
phase. Browser host state includes UA, viewport/DPR and optional hardware/memory.
JS heap metrics are in MiB and marked unavailable when unsupported. An existing
GL context supplies renderer/vendor/version/antialias information; `rendererInfo`
and `snapshot` supply host-specific metrics without importing engine code.

Optional Long Tasks use availability flags. Delayed entries predating the window
are marked unattributed. `startLoading`/`endLoading` measure monotonic elapsed time
and flag spans crossing a pause; `markReady()` records monitor-to-ready, or
boot-to-ready when a valid `bootStartMs` is supplied.

Pass `canvas` for WebGL loss/restoration observation. Recovery stages are
`webgl_context_lost`, `webgl_context_restored`, `renderer_ready`, `restore_timeout`
and `restore_failed`. Context restoration does not prove engine rendering works.
Call `markRendererReady()` after the engine has rebuilt resources and rendered,
or `markRendererFailed(error)` on failure. A 15-second timeout covers the whole
recovery; it is configurable. The monitor does not call `preventDefault`, rebuild
resources, reload the game or show recovery UI. The game owns those actions.

## Lifecycle and sink

Visibility, pagehide/pageshow and freeze/resume pause frames automatically;
explicit game pauses compose with them. Error capture remains independent.
Recreate monitors on identity/session changes, using unique monitoring IDs.
Never relabel buffered events under a new user. See the bridge's identity contract.

Sinks receive `(event, AbortSignal)` and return `accepted`, `retry` or `drop`.
Admission does not prove server storage. Calls are serialized; default transfer
interval and deadline are 5 seconds. A timed-out call that ignores cancellation
blocks another underlying call until it settles. `dispose()` removes observers
synchronously and attempts a bounded final transfer. Inspect retained records
with `pendingEvents()` after failure. Browser transfer discards records older than
24 hours; the existing tracker owns retries after admission.

## Checks

`npm run check:performance`, `check:performance:pack`, `check:performance:e2e`,
`check:performance:budget:browser` and `check:performance:stress` cover portable
contracts, packages, Chrome lifecycle, concurrent IndexedDB budgets and load.
Desktop slowdown is not mobile-device performance evidence. Server standard-event
registration and production ingestion remain pending; this change enables neither.
