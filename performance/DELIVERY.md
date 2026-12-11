# Independent performance upload

The optional delivery module connects a collector to `POST /v1/performance/batch`.
The server must enable this endpoint before clients enable upload. Nothing starts
from the ordinary SDK initializer. The collector, sender, server tables, budgets
and report API are independent of the ordinary event tracker.

```
collector → synchronous/async admission → delivery queue → HTTPS batch
          → committed server transaction → per-event acknowledgement
```

## Delivery contract

- Explicit opt-in. A sender does not enable collection or change sampling. Start
  it only when enabling the monitor; retain both objects for that identity.
- Fixed `gameKey`, `userId`, `contextId`, `sessionId` and `platform` per sender.
  Use the identity returned by the existing SDK initialization, without reading
  private state. Use a new monitoring ID per collector. On an identity change,
  drain/dispose the old pair and create a new pair; never relabel queued records.
- `accepted` means the sender copied the event into memory. Only `delivered`
  means the server acknowledged `stored` or an identical `duplicate` after commit.
  `dropped` includes server rejection, expired records and explicitly disposed
  pending records. These counters describe delivery, not performance measurements.
- The sender holds at most 64 events of 4 KiB each, sends at most 16 per request,
  and permits one in-flight request. A full queue returns `retry` to the collector,
  whose separate 32-event queue remains bounded. No disk/IndexedDB/shared queue.
- Automatic senders check every 5 seconds; Unity, Lua and Godot check from their
  host update loop and wait 5 seconds after a successful batch. Manual JS/Java/
  Swift flush can send sooner. Network work never runs inside native admission.
- Retry network failures, malformed/incomplete ACKs, 5xx, 408, 425 and 429 with
  unchanged event IDs. Exponential delay starts at 1 second and caps at 60 seconds
  before ±20% jitter. Numeric Retry-After, when exposed by the host, caps at 5 minutes.
  Other 4xx responses, including a disabled endpoint's 404, drop that batch.
- At most 8 attempts per event and a 24-hour lifetime. Lua/Godot use time since
  admission; other ports use the event date. The server also rejects event dates
  older than 24 hours or more than 5 minutes in the future. Expiry is checked on
  admission/send; no wall-clock polling is needed while a sender is inactive.
- HTTP adapters request a 10-second timeout. ACKs above 16 KiB are rejected.
  Fetch, Android and Godot cap streamed response buffers; other host networking
  APIs may buffer the response before this check. Custom transports must settle
  their callback/promise and honor timeout/cancellation. A missing callback keeps
  the one-flight slot occupied, without growing the queue.
- The queue is **memory only**. Process death or immediate disposal can lose
  unacknowledged records; no exactly-once or crash-recovery delivery guarantee.
  Server deduplication prevents retry double counting during its 7-day retention.
- Production endpoints require HTTPS. `allowLocalHttp` / `allowLocalHTTP` is an
  explicit loopback-only test option. Browser, native and Godot adapters reject
  redirects; miniapp/Maker networking follows its host's redirect behavior, so
  configure the final HTTPS endpoint directly and its request-domain allowlist.

The envelope is `{version:1,userId,contextId,platform,events}`. Platforms are
`web` (including TapTap H5), `crazygames`, `wechat`, `douyin`, `android`, `ios`,
or `maker`. Unity/Godot use the **actual deployment platform**, not the engine name.
Use ASCII IDs: user/session ≤128 characters, context ≤256. Game, environment and
region come from the authenticated game key, never from client overrides.

## H5, Web, CrazyGames and REST

```ts
import { createPerformanceMonitor } from "@gamepropel/sdk-taptap-h5/performance";
import { createFetchPerformanceDelivery } from "@gamepropel/sdk-taptap-h5/performance-delivery";
const delivery = createFetchPerformanceDelivery({
  baseUrl, gameKey, userId, contextId, sessionId, platform: "web",
});
const perf = createPerformanceMonitor({
  enabled: true, sampleRate: 0.1, sessionId, buildId,
  frameSource: "raf", sink: delivery.sink,
});
// Keep the sender alive while flushing; a flush attempts one batch, not a drain.
await perf.flush();
await delivery.flush();
// At final teardown (pending memory records are discarded):
await perf.dispose();
delivery.dispose();
```

Web uses `@gamealgo/web/{performance,performance-delivery}`; CrazyGames uses
`@gamepropel/sdk-crazygames/...` and platform `crazygames`. REST/headless uses
`rest-api/src/performance-delivery.ts` with the existing manual collector and a
host that supports fetch, AbortController and readable response streams. A
headless collector uses `frameSource: "none"`. Pass `autoStart:false` to manage
flush scheduling yourself. On page/process termination, delivery is best effort;
there is no hidden sendBeacon or legacy tracker fallback.

## WeChat and Douyin

```ts
import { createPerformanceMonitor } from "@gamepropel/sdk-wechat/performance";
import { createMiniappPerformanceDelivery } from "@gamepropel/sdk-wechat/performance-delivery";
const delivery = createMiniappPerformanceDelivery({
  baseUrl, gameKey, userId, contextId, sessionId, platform: "wechat",
  host: { request: options => wx.request(options) },
});
const perf = createPerformanceMonitor({
  enabled: true, sampleRate: 0.1, sessionId, monitoringId, buildId,
  now: monotonicMilliseconds, wallNow: Date.now, sink: delivery.sink,
});
// Continue feeding the existing engine frame and lifecycle hooks.
// Teardown: perf.dispose(); delivery.dispose();
```

For Douyin, use `@gamepropel/sdk-douyin`, `tt.request` and platform `douyin`.
The delivery entry does not require URL, fetch, DOM, or AbortController globals.
Authorize the server's HTTPS domain in the host console before enabling upload.

## Android

```java
GameAlgoPerformanceDelivery delivery = new GameAlgoPerformanceDelivery(
    userId, contextId, sessionId, "android",
    new GameAlgoPerformanceHttpTransport(baseUrl, gameKey, false));
GameAlgoPerformance.Options options = new GameAlgoPerformance.Options();
options.enabled = true; options.sampleRate = 0.1;
options.sessionId = sessionId; options.buildId = buildId;
options.sink = delivery::accept;
GameAlgoPerformance perf = new GameAlgoPerformance(options);
// Retain delivery. Its private worker handles HTTP and the 5-second timer.
// Teardown on the collector thread: perf.close(); delivery.close();
```

Requires the existing Android minimum API 24 and INTERNET permission. The HTTP
adapter uses Android's built-in org.json and HttpURLConnection, with no new Maven
runtime dependency. `delivery.flush()` returns a future; do not block the UI on it.

## iOS

```swift
let delivery = try GameAlgoPerformanceDelivery(
    baseURL: URL(string: baseUrl)!, gameKey: gameKey, userId: userId,
    contextId: contextId, sessionId: sessionId, platform: "ios")
var options = GameAlgoPerformance.Options(sessionId: sessionId, buildId: buildId)
options.enabled = true; options.sampleRate = 0.1
options.sink = delivery.accept
let perf = try GameAlgoPerformance(options)
// Retain delivery; its ephemeral URLSession and timer are independent.
// Teardown: perf.dispose(); delivery.dispose()
```

The session does not persist cookies or use the ordinary SDK URLSession. Calling
`flush()` schedules asynchronous delivery; it does not guarantee completion before
the app suspends. There is no background transfer entitlement or crash handler.

## Unity

```csharp
var http = gameObject.AddComponent<GamePropel.GamePropelPerformanceHttpDelivery>();
http.Configure(baseUrl, gameKey, userId, contextId, sessionId, platform);
var driver = gameObject.AddComponent<GamePropel.GamePropelPerformanceBehaviour>();
driver.Configure(new GamePropel.GamePropelPerformance.Options {
    Enabled = true, SampleRate = 0.1, SessionId = sessionId, BuildId = buildId,
    Sink = http.Delivery.Accept
});
```

Both components are explicit additions. The HTTP component owns UnityWebRequest
coroutines; disabling it cancels its in-flight request and retains its bounded
queue for re-enable. Destroy the collector first, then the sender. The pure managed
delivery class accepts an injected asynchronous transport for non-Unity hosts;
invoke `Accept`, `Tick`, completion and disposal on the same owning thread.

## Godot

```gdscript
const Delivery = preload("res://addons/gamealgo/gamealgo_performance_delivery.gd")
const Collector = preload("res://addons/gamealgo/gamealgo_performance.gd")
var delivery = Delivery.new()
add_child(delivery)
if not delivery.configure({"baseUrl":base_url,"gameKey":game_key,"userId":user_id,
        "contextId":context_id,"sessionId":session_id,"platform":platform}):
    return
var perf = Collector.new({"enabled":true,"sampleRate":0.1,"sessionId":session_id,
    "monitoringId":monitoring_id,"buildId":build_id,"sink":delivery.accept})
```

The node owns one HTTPRequest child and sends from `_process`. Enable Internet
access in Android exports. It is not an autoload and imports no GDExtension or
legacy client. Feed frames/lifecycle as before. Dispose the collector before
`delivery.dispose()`/freeing the node. A paused scene tree delays upload.

## Lua / Maker

```lua
local Performance = require("Performance")
local Delivery = require("PerformanceDelivery")
local delivery = Delivery.new({
    baseUrl=baseUrl, gameKey=gameKey, userId=userId, contextId=contextId,
    sessionId=sessionId, platform="maker", now=monotonicMilliseconds,
    transport=require("PerformanceMakerHttp"),
})
local perf = Performance.new({
    enabled=true, sampleRate=0.1, sessionId=sessionId,
    monitoringId=monitoringId, buildId=buildId, now=monotonicMilliseconds,
    sink=function(event) return delivery:accept(event) end,
})
-- Existing engine update:
perf:frame()
delivery:update()
-- Teardown: perf:dispose(); delivery:dispose()
```

Copy the two new Lua files alongside Performance.lua. The Maker adapter uses its
fluent `http:Create()` interface directly; it does not load GameAlgo.lua or the
existing HttpTransport registry. Another Lua host can inject `Request(request,
callback)` and optional `Cancel(handle)` with the same asynchronous contract.

## Verification

`npm run check:performance` covers protocol/queue failure cases and the collectors.
`npm run check:performance:pack` checks installed optional entries and types.
From the server checkout, run `npm run check:performance:e2e -- /path/to/GameAlgoClient`.
It exercises 11 source/host paths over actual loopback HTTP, injects lost ACKs
after commit, reopens the database and checks authenticated summary queries.
See [VALIDATION.md](VALIDATION.md) for the distinction between real host execution,
managed/miniapp/Maker contract hosts and mobile collector-only simulator tests.
