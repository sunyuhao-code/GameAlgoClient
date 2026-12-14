# Performance admission through the existing tracker

The optional bridge reserves a persistent local budget, then calls an injected
**public SDK tracker**. That tracker owns its normal queue, `/v1/events/batch`
request envelope, retries and ACK handling. The bridge adds no HTTP endpoint,
second network queue or new ACK format. Neither the collector nor the bridge
imports the existing client. Both remain opt-in and separately imported.

## Daily event volume

Budget scope is a stable **game + user** pair, never session, build or monitor ID.
It persists across monitor/session recreation. UTC midnight starts a new budget;
a backwards clock does not refill it. The limits apply to tracker admission,
not network request count: the existing tracker may retry a batch.

| Event | Deduplication | Admission ceiling per scope / UTC day |
| --- | --- | --- |
| `_sdk_perf_environment` | Build + graphics environment fingerprint | 4 |
| `_sdk_perf_window` | One full sample, across builds and sessions | 1 |
| `_sdk_perf_loading` | Build + loading name | 4 |
| `_sdk_perf_fault`: render stages | Build + stage | 4 |
| `_sdk_perf_fault`: runtime errors | Kind + error fingerprint | 20, also 3 per minute |

Non-error diagnostics additionally share a 24/day guard. The current four subtype
caps sum to 13, so the current **total admission maximum is 33/day**. A normal,
sampled, unchanged build usually produces environment + startup + full sample
(3 records); without an explicit startup marker it produces 2. Short sessions do
not produce a full sample. Measurement sampling defaults to 10%, fault sampling
to 100% once the optional module is enabled; neither is automatically enabled.

The collector aggregates frames and repeated error counts locally. Error detail
records diagnose distinct failures: after the first admitted fingerprint that day,
further count deltas are suppressed by the bridge. They are **not an exact daily
error-occurrence counter**. Sampled window error counts cover only that window.

These are client-side safeguards. Clearing app data, separate devices/browser
profiles and unsupported concurrent storage contexts can reset/split the budget.
They do not replace server user/day limits. Perf remains subject to ordinary SDK
and server quotas; it is not quota-exempt. The four `_sdk_perf_*` types are
classified as standard events on the server (no per-game manual catalog entry
required, while explicit `blocked`/`deprecated` catalog overrides still apply).
A terminal ACK with `accepted` but `stored: 0` can mean filtering, not successful
storage.

## Ownership and persistence

- Reserve before tracker admission. A rejected tracker call still consumes its
  slot, preventing repeated attempts from amplifying volume.
- Storage errors/corruption reject admission; never silently fall back to a fresh
  in-memory budget. `createMemoryPerformanceBudgetStore` is for tests or an
  explicitly process-only use case, not the production daily guarantee.
- JS bridges have one outstanding call and no additional queue. Native bridges
  have a bounded 64-record admission buffer to keep disk work out of collector
  callbacks. That buffer is memory only; the existing tracker owns delivery.
- `acceptedByTracker` / JS `accepted` means tracker admission, **not server storage**.
  Native sink `accepted` means admission-buffer ownership, before reservation.
- Freeze the intended user/session/context in the tracker callback. Check current
  identity before and after reservation; dispose/recreate on identity changes.
  Async callbacks must use captured identity, never look up a different user later.
- Android and iOS trackers rebind their persisted event queue and lifecycle
  journal scope when `identify(...)` transitions from an anonymous initial user
  to an explicit user, migrating pending offline events before deleting the
  previous storage key. Still initialize with the known user when available.
- Collectors stay on the engine thread. Java/Swift bridges run admission in a
  worker/task; their identity callbacks must be thread-safe. Unity/Lua/Godot use
  their owning update loop. Native persistence failures drop diagnostic records.

## H5 / Web / CrazyGames

```ts
import { createPerformanceMonitor } from "@gamepropel/sdk-taptap-h5/performance";
import {
  createPerformanceDelivery, createIndexedDBPerformanceBudgetStore,
} from "@gamepropel/sdk-taptap-h5/performance-delivery";

// Capture these from your existing initialization result / application state.
const identity = { gameId, userId, contextId, sessionId };
const delivery = createPerformanceDelivery({
  scope: JSON.stringify([identity.gameId, identity.userId]),
  sessionId: identity.sessionId,
  budget: createIndexedDBPerformanceBudgetStore(),
  isCurrentIdentity: () => currentUserId === identity.userId
    && client.tracker.currentSessionId() === identity.sessionId,
  track: (type, payload, options) => client.tracker.track(type, payload, {
    ...options, userId: identity.userId, contextId: identity.contextId,
  }),
});
const perf = createPerformanceMonitor({
  enabled: true, sessionId: identity.sessionId, buildId,
  frameSource: "engine", sink: delivery.sink,
  context: () => ({ phase: gamePhase, level: currentLevel }),
});
// On teardown, while identity remains valid:
await perf.dispose();
delivery.dispose();
// The existing SDK retains ownership of events it already accepted.
```

IndexedDB readwrite transactions serialize tabs without `navigator.locks`. If IDB
is unavailable, supply an atomic durable store or leave upload disabled. The
browser store holds at most 128 scopes and fails closed at capacity. REST/headless
hosts inject their own `PerformanceBudgetStore`; they need no DOM or fetch in the
bridge. Scope encoding must be unambiguous and at most 256 characters.

## WeChat / Douyin / Lua

JS miniapps export `createPerformanceDelivery` and
`createMiniappPerformanceBudgetStore(wx)` (or `tt`) from `performance-delivery`.
The latter uses synchronous storage with write/readback verification in **one JS
context**. Multiple workers sharing storage require a host-atomic injected store.
Use the same public-tracker callback and captured identity pattern above.

Lua uses `PerformanceDelivery.new { scope, sessionId, storage, track,
isCurrentIdentity, now }`. `track(type, payload, event)` calls the existing public
`GameAlgo.TrackEvent`; capture and check the original identity. Call `update()`
from the game loop and `dispose()` on teardown. `now` is wall-clock milliseconds.
`storage.transaction(key, update)` must atomically persist the returned JSON and
return `true` only after commit. It must throw or return `false` on failure.
`PerformanceBudgetStore.new(hostStorage)` adapts a shared synchronous public
`GetItem` / durable `SetItem` store (including a retained Maker storage instance).
Multiple Lua states/processes require a host transaction implementation instead.

## Android / iOS / Unity / Godot

| Platform | Construction / public tracker callback |
| --- | --- |
| Android | `GameAlgoPerformanceDelivery.forEvents(directory, scope, session, event -> tracker.trackForIdentity(user, session, event.type, event.payload, event.occurredAt), isCurrentIdentity)` (or 2-arg `Tracker` constructor); use `delivery::accept` as sink |
| iOS | `try GameAlgoPerformanceDelivery(directory: url, scope: scope, sessionId: session, isCurrentIdentity: current, trackEvent: { event in ... })` forwarding `timestamp: event.occurredAt` (or 2-arg `track:` init); use `delivery.accept` as sink |
| Unity | `new GamePropelPerformanceDelivery(directory, scope, session, trackEventAsync, current)`; callback receives the full perf event; call `Tick()` on the owning thread, or use `GamePropelPerformanceTrackerDelivery` |
| Godot | Configure `gamealgo_performance_delivery.gd` with `scope`, `sessionId`, `track` and `isCurrentIdentity` Callables; optional `directory` defaults to `user://gamepropel-perf-budget`; attach node, use `accept` as sink |

Each uses a separate local budget file, never the legacy SDK's private storage.
Java and C# lock the file across processes; Swift and Godot serialize instances
within one process. App extensions or multiple processes sharing those latter
paths need host coordination / separate ownership. The bridge is best effort;
closing an admission buffer can discard pending records. Already admitted events
follow the existing SDK lifecycle. No new network credentials or request format
are required.
