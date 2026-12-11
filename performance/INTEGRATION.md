# Optional performance integration

All examples explicitly enable local measurement and use a 100% sample for testing.
Omit `enabled` to keep it off. Supply the current session ID and build ID; create a
new monitor on session/identity changes. A monitor owns its own memory and never
reads the legacy SDK's private state. No sink means no upload.
For the optional budgeted bridge to the existing public SDK tracker, use [DELIVERY.md](DELIVERY.md); attach its
admission callback as the sink when constructing the collector.

Use stable, non-sensitive scene/loading/pause names. Keep the monitor on one
thread (the main/game thread for host drivers). A frame callback measures callback
cadence; `engine`, `raf` and `display` are distinct populations, not GPU timings.

## H5, Web and CrazyGames

```ts
import { createPerformanceMonitor } from "@gamepropel/sdk-taptap-h5/performance";
// Or @gamealgo/web/performance / @gamepropel/sdk-crazygames/performance
const perf = createPerformanceMonitor({
  enabled: true, sampleRate: 1, sessionId, buildId,
  frameSource: "engine", bootStartMs: performance.now(),
});
// In the existing engine loop, exactly once per frame:
perf.frame(performance.now());
perf.setScene("battle");
perf.markReady(); // when actually playable
// Alongside game ad actions:
perf.pause("ad");
perf.resume("ad");
await perf.flush();
const events = perf.pendingEvents();
await perf.dispose();
```

Use `frameSource: "raf"` for an automatically scheduled browser callback instead
of the manual engine call. H5 captures browser lifecycle automatically. Full sink,
WebGL and observer semantics are in [the H5 guide](../taptap-h5/PERFORMANCE.md).

## WeChat and Douyin

```ts
import { createPerformanceMonitor } from "@gamepropel/sdk-wechat/performance";
// Or @gamepropel/sdk-douyin/performance
const perf = createPerformanceMonitor({
  enabled: true, sampleRate: 1, sessionId, buildId, monitoringId,
  now: monotonicMilliseconds, wallNow: () => Date.now(),
});
// In the existing engine's Update callback:
perf.frame();
perf.setScene("battle");
perf.markReady();
perf.pause("ad");
perf.resume("ad");
perf.flush();
const events = perf.pendingEvents();
perf.dispose();
```

`monotonicMilliseconds` is supplied by your engine/host; verify its unit is
milliseconds and use the same origin for frames and `bootStartMs`. `Date.now()`
is only the wall clock for event dates. `monitoringId` is a unique ASCII ID for
this instance. The adapter uses `wx`/`tt` automatically, or an injected `host`.
It registers show/hide/error handlers only when matching unregister APIs exist.
There is no invented rAF or fallback CPU clock. If lifecycle hooks are unavailable,
call pause/resume explicitly. Error observation can be disabled with `captureErrors`.
Game pause reasons are separate from host visibility reasons. Budget exhaustion
and disposal remove all registered hooks.

## Android

```java
GameAlgoPerformance.Options options = new GameAlgoPerformance.Options();
options.enabled = true;
options.sampleRate = 1;
options.sessionId = sessionId;
options.buildId = buildId;
GameAlgoPerformance perf = new GameAlgoPerformance(options);
// In the engine loop, uses the collector's monotonic clock:
perf.frame();
perf.setScene("battle");
perf.markReady();
perf.pause("game:ad");
perf.resume("game:ad");
perf.flush();
List<GameAlgoPerformance.Event> events = perf.pendingEvents();
perf.close();
```

For display callbacks, set `options.frameSource = "display"` **before construction**
and retain `new GameAlgoPerformanceFrameDriver(perf)` on the main thread. Call its
`resume()`/`pause()` from Activity foreground/background callbacks and `close()`
on teardown. Do not also call `perf.frame()` when using that driver. It does not
register Activity lifecycle callbacks into the existing SDK. The native default
clock is `System.nanoTime()` converted to milliseconds. `options.sink` accepts an
event and returns `GameAlgoPerformance.Admission.ACCEPTED`, `RETRY` or `DROP`.

## iOS

```swift
var options = GameAlgoPerformance.Options(sessionId: sessionId, buildId: buildId)
options.enabled = true
options.sampleRate = 1
let perf = try GameAlgoPerformance(options)
perf.frame() // once per engine frame; monotonic system uptime
perf.setScene("battle")
perf.markReady()
perf.pause("game:ad")
perf.resume("game:ad")
perf.flush()
let events = perf.pendingEvents()
perf.dispose()
```

For display callbacks, set `options.frameSource = "display"` before construction,
then **retain** `GameAlgoPerformanceDisplayLink(monitor: perf)` on the main thread.
This explicit object follows UIApplication active/inactive notifications; `stop()`
invalidates the display link, removes observers and disposes the monitor. Do not
add manual frame calls alongside it. `options.sink` returns `.accepted`, `.retry`
or `.drop`. The module installs no crash/signal handlers.

## Unity

```csharp
var options = new GamePropel.GamePropelPerformance.Options {
    Enabled = true, SampleRate = 1, SessionId = sessionId, BuildId = buildId
};
var driver = gameObject.AddComponent<GamePropel.GamePropelPerformanceBehaviour>();
driver.Configure(options);
driver.Monitor.SetScene("battle");
driver.Monitor.MarkReady();
driver.Monitor.Pause("game:ad");
driver.Monitor.Resume("game:ad");
// Destroying the component disposes the monitor and removes log callbacks.
```

The optional component uses Update and application pause/focus events; disabling
it pauses collection and detaches logging. It captures Error/Exception/Assert logs.
For manual integration, construct `new GamePropelPerformance(options)`, call
`Frame()` from the game loop and `Dispose()` on teardown. Do not use both drivers.
The default clock is `Stopwatch`, in milliseconds. Native delivery is a synchronous
`options.Sink` admission callback returning the `Admission` enum.

## Godot

```gdscript
const PerformanceModule = preload("res://addons/gamealgo/gamealgo_performance.gd")
var perf: RefCounted

func _ready():
    perf = PerformanceModule.new({
        "enabled": true, "sampleRate": 1, "sessionId": session_id,
        "monitoringId": monitoring_id, "buildId": build_id,
    })
    perf.set_scene("battle")
    perf.mark_ready()

func _process(_delta):
    perf.frame() # uses Time.get_ticks_usec() / 1000

func _exit_tree():
    perf.dispose()
```

Forward application pause/focus events with paired `pause`/`resume` calls, or add
`gamealgo_performance_node.gd` explicitly and call its `configure(options)` instead
of driving frames yourself. That node handles application pause/focus and teardown.
It is not an autoload. Use `report_error(name, message, stack)` for caught errors;
there is no global exception interception. An optional `sink` Callable returns
`"accepted"`, `"retry"` or `"drop"` immediately.

## Lua / Maker

```lua
local Performance = require("Performance") -- copy lua/Performance.lua into the module path
local perf = Performance.new({
    enabled = true, sampleRate = 1, sessionId = sessionId,
    monitoringId = monitoringId, buildId = buildId,
    now = monotonicMilliseconds,
})
-- Once per existing engine Update:
perf:frame()
perf:setScene("battle")
perf:markReady()
perf:pause("game:ad")
perf:resume("game:ad")
perf:flush()
local events = perf:pendingEvents()
perf:dispose()
```

Requires the SDK's existing `cjson` availability; it does not require `GameAlgo.lua`.
Supply a verified monotonic millisecond clock from the engine. Do not substitute
`os.clock()` (CPU time), or assume a wall-clock API named `GetSystemTime` is monotonic.
Forward background/foreground explicitly. Report caught errors through
`perf:reportError(name, message, stack)`. The optional sink returns `"accepted"`,
`"retry"` or `"drop"`. Lua copies records before handing them to application code.

## REST / headless

```ts
import { createManualPerformanceMonitor } from "../rest-api/src/performance.ts";
const perf = createManualPerformanceMonitor({
  enabled: true, sampleRate: 1, sessionId, monitoringId, buildId,
  frameSource: "none", now: () => performance.now(), wallNow: () => Date.now(),
});
perf.startLoading("request");
// ...application operation...
perf.endLoading("request");
perf.flush();
const events = perf.pendingEvents();
perf.dispose();
```

This source entry measures explicit spans/errors without fabricating render FPS.
It has no browser or Node transport dependency.

## Common delivery and lifecycle rules

All collectors expose scene, readiness/loading, pause/resume, flush, pending-event
inspection and disposal. Native ports expose explicit error reporting. Native
sink callbacks must only admit to an application-owned bounded queue; they run
synchronously and must not block. Keep any asynchronous HTTP completion separate
from the collector thread. The collector's `accepted` means queue ownership,
not delivery to a server. Use the persistent admission budget in DELIVERY.md;
the existing tracker remains the sole HTTP sender.

Measurement sampling is stable per session; errors have independent sampling.
Defaults collect one full 5-minute sample without partial windows. Calling flush
transfers records but does not create a short sample. Fault observation continues
after the frame budget. The bridge deduplicates across sessions and enforces the
33/day maximum described in DELIVERY.md.
Use unique per-instance monitoring IDs for retry identity, and retain each event's
original session ID. Dispose on teardown and recreate on new sessions. Background,
scene and overlapping pauses reset frame continuity. Do not label an unsupported
metric as zero or merge display/rAF/engine histograms as the same measurement.
