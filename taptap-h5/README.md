# GameGrowth TapTap H5 SDK

GameGrowth (formerly GamePropel / GameAlgo) SDK for **TapTap H5 minigames**, published as `@gamepropel/sdk-taptap-h5`.
Other minigame hosts, including WeChat, require their own host SDK; browser
fallbacks are retained for local previews and compatible WebViews.

Version 3.5.0 adds verified matchmaking, personal match history, season ranks and leaderboards. See [ranked play](#ranked-matches-and-recorded-games-h5-35) and the [1v1 walkthrough](https://github.com/sunyuhao-code/GameAlgoClient/blob/main/examples/ranked.md).

Version 3.4.0 adds [Cloud Social](https://github.com/sunyuhao-code/GameAlgoClient/blob/main/examples/social.md) for friends, private messages, world chat and room chat. Enable the feature for your game and environment, then call `await client.openSocial()` with a verified TapTap session or supply a server-issued `cloudToken`. Reuse one handle per player. Stop watching world chat when its panel closes, call `leaveRoom(roomId)` on room exit, and close the handle on sign-out.

Version 2.2.0 requires `experimentIntegrationVersion` to be an explicit positive integer (`>= 1`) at initialization (and when overridden in `fetchConfig`).

Version 2.1.12 adds optional `isOldUser` at initialization and persists its first explicit value for the `new_user` standard milestone funnel.

Version 2.1.11 resumes periodic uploads after restoring a persisted queue, even
when the game has not produced a new event or called `flush()`. Restored events
retain their original IDs, Session and Context.

Version 2.1.10 keeps configuration across foreground restoration, recovers failed
initial requests, retains early lifecycle snapshots, and validates timed event
requests and acknowledgements. The existing ad wrapper also records elapsed
playback-flow time. Public calling APIs remain unchanged.

Since 2.1.8, new integrations use `GamePropelTapTapH5Client` from
`@gamepropel/sdk-taptap-h5`. The old `@gamealgo/web` package, `GameAlgoWebClient`,
and `GameAlgoTapTapH5Client` remain compatibility entries for the same runtime.
Existing stored identities and event queues are reused.

```bash
npm install @gamepropel/sdk-taptap-h5
```

The SDK continues to report `platform=web`, the historical protocol value for
**TapTap H5**. Historical `web` data has the same host meaning. Application code
cannot override it. `device.os` identifies iOS, Android or the desktop OS
separately; the package rename does not change the protocol or storage keys.

Configuration requests include the operating system in `device.os` (`ios`,
`android`, `windows`, `macos`, `linux`, or `harmonyos`). In TapTap, the SDK reads
`tap.getDeviceInfo()` for the host platform and `device.osVersion`, including
numeric versions such as `26.5` or prefixed values such as `iOS 26.5`. When the
API is unavailable or fails, browser information provides the OS type. Browser
UA versions can be frozen, so they are not used as OS versions. The SDK does
not invoke the older permission-sensitive system-info APIs. Information is
refreshed for each config request, and explicit `device` fields take precedence.

### Existing or new players

Optional initialization option `isOldUser` classifies pre-existing game progress: true for an existing player, false for a confirmed new player, and omitted when unknown. Read the necessary progress before initialization. The SDK persists the first explicit value per game/player; restarting or creating a new save does not overwrite it. Only the `new_user` standard milestone funnel excludes existing players from both its denominator and node counts. Other milestones, SDK registration dates, retention and LTV keep their existing definitions. Pass it to `GamePropelTapTapH5Client.init(options)`; normal host storage is automatic.

### Runtime game identity (observation only)

On each config request the SDK probes `tap.getAccountInfoSync()` when the host
provides it. A valid Tap miniapp ID (`tapmc...`) from `miniProgram.appId` is sent
in `device.runtimeMiniappId`, the same field used by the Maker SDK. Project IDs,
numeric App IDs and identity-source fields are not collected. If the API is
missing, unsupported, throws, or returns invalid data, the field is omitted.
Tap H5 support must be checked on real devices; the SDK does not assume every
WebView supports the Tap minigame API.

The miniapp ID is collected by the SDK, never taken from game options,
plugin/container IDs, URLs, or copied configuration. No name or ID is guessed.
It is stored with the Context's `device` data, not repeated in event payloads.
Later config requests can discover a late-injected bridge. Missing identity
does not delay initialization, retry collection, or suppress events. This phase
only records observations; it adds no server-side binding check or filtering.

```ts
import { GamePropelTapTapH5Client } from "@gamepropel/sdk-taptap-h5";

const gamePropel = GamePropelTapTapH5Client.init({
  baseUrl: "https://game-algo-sdk.dictapis.cn", // Domestic TapTap allowlist; Overseas: "https://gamegrowth.dirichlet.ai"
  gameKey: "ga_live_xxx",
  appVersion: "1.0.0",
  isDebug: false, // Production telemetry; use true only in intentional test builds.
  experimentIntegrationVersion: 1, // Required positive integer (>= 1).
});

// Do not block first paint on this. Local defaults remain available.
await gamePropel.waitForReady(1500);

gamePropel.tracker.trackLevelStart({ levelId: "level_1" });
gamePropel.tracker.trackMilestone("new_user", "进入第一关");

const decision = await gamePropel.executor("level_dda").execute({ level: 12 });
```

### Server-controlled telemetry channels (2.1.9)

A fresh `/v1/config` response can independently control all SDK telemetry:

```json
{
  "gamealgoStandardReportingEnabled": true,
  "gamealgoCustomReportingEnabled": true,
  "tapdbStandardReportingEnabled": false,
  "tapdbCustomReportingEnabled": false
}
```

Each category independently supports direct-only, TapDB-only, both or neither; there is no master switch.
Standard includes SDK built-in/experiment events, attribution, identifier links and diagnostics.
Custom includes game business events. Mixed batches are split per event without changing their IDs. Missing or
malformed values retain direct GameAlgo reporting and disable TapDB mirroring.
Cached snapshots cannot authorize TapDB at startup. Controls apply before a new
Context binds pending urgent events, independently of snapshot persistence.

The switches cover every queued event (including ads, sessions, custom events
and experiments), attribution, context identifiers and SDK diagnostics. Config,
config-file/script downloads and multiplayer requests keep their original path.
Existing track and advertising APIs do not change. The game's own TapDB calls
are outside these SDK controls.

TapDB uses `tap.logEvent({name, properties, success, fail, complete})`. `gamealgo_event`
contains one original event; `gamealgo_request` contains an ancillary request.
The complete versioned JSON envelope is split into UTF-8-safe properties of at
most 240 bytes, preserving event ID, context, original timestamp and payload.
The SDK does not forward HTTP headers or its Game Key.

Direct retries do not repeat a remembered native handoff. In TapDB-only mode,
events remain durably queued until the host accepts them; missing/rejected bridges
and callback timeouts fail the flush and allow normal scheduled retries. Native
acceptance is **not** proof of TapDB storage. On restart, a previously accepted
handoff may replay with the same event ID, so DW ingestion must deduplicate it.
Both-off mode drains queued rows without reporting them or replaying them later.
Disabling a channel cannot undo requests already started.

Pure local receipts carry `accepted: 0`; mixed receipts count only the current HTTP subset.
`skipped` counts direct rows bypassed, alongside
`tapdbAttempted`; these are not HTTP server acknowledgements. Attribution's direct
ACK cache is not populated by these receipts. Full wire format, server controls
and device-validation requirements: [telemetry routing contract](https://github.com/sunyuhao-code/GameAlgoClient/blob/main/protocol/taptap-telemetry-routing.md).

### TapDB identity linking in TapTap

TapDB identity linking is disabled by default. Only a fresh successful server
config response with a valid `contextId` and boolean `tapdbContextLinkEnabled: true`
authorizes linking. Missing, false or malformed flags cause no TapDB calls or
bridge discovery. A restored offline snapshot never grants startup permission.
A later successful disabled response clears pending linking and stops discovery;
this takes effect before snapshot persistence, even if browser storage is slow or fails.
re-enabling does not reset the once-per-client guard. Calls already made to the
host cannot be undone. This controls only GameAlgo's automatic identity link,
not the game's own TapDB calls or GameAlgo telemetry.
`tapdbStandardReportingEnabled` must also be true for this legacy link. Older SDKs must be upgraded
to honor this server switch.

On the first enabled server config response, each
H5 client instance makes one best-effort `gamealgo_context_link` report through
the host's `tap.logEvent({ name, properties, success, fail, complete })`. Games
do not need to call this themselves. The event and flat properties match Maker:

| Property | Value |
| --- | --- |
| `gamealgo_context_id` | The successful config response's `contextId` |
| `gamealgo_device_id` | That config request's `userId`: the persistent GameAlgo anonymous identity, or an explicitly supplied `userId` |
| `gamealgo_is_debug` | That config request's `isDebug` flag |

Use this event to join GameAlgo contexts to identities enriched by TapDB in DW.
`gamealgo_device_id` is not the TapDB device ID, account ID, OAID, or CAID. The
SDK does not read those identifiers from the sandbox or send game keys to TapDB.
The game needs TapDB enabled and a formally published build for the tested
TapTap ingestion path; a preview/test build or an accepted native callback alone
does not prove that data reached TapDB storage.

Config refreshes, returning to the foreground and explicit session changes do
not repeat the event. A new client instance may send once again. Failed requests,
invalid contexts and a persisted offline snapshot do not trigger it; a later
successful server response can. Closing a client suppresses late responses.
Missing host APIs, native errors and callback failures do not block initialization
or ordinary event uploads. The SDK does not retry this event, wait for callbacks,
or treat the normal `undefined` return value as confirmation of delivery.
If the bridge is not ready at the first enabled config response, the SDK
retains that response's context and identity, checking for the bridge every
500 ms for up to 10 seconds without blocking initialization. Later successful
enabled config responses also check for availability without replacing the pending
first identity. The one-call guard is set only immediately before the native
call; native rejection or failure is not retried. Closing the client cancels
discovery and discards its pending link. This event bypasses the GameAlgo event
queue and ordinary-event quota. Failures use the optional SDK logger; success
does not produce an extra log.

### TapTap H5 rewarded ads (v3.0.0+ pure tracking)

Starting with **`@gamepropel/sdk-taptap-h5@3.0.0` (`@gamealgo/web@3.0.0`)**, the SDK **no longer wraps or manages native ad loading/playback** (`createAdSpace` and `showRewardVideoAd` have been removed).

The game calls TapTap H5's official `tap.createRewardedVideoAd(...)` directly (so the TapTap host owns loading, timeouts, retries, and salvage pools without SDK interference), and calls GameGrowth's three pure tracking methods:
1. **`client.trackAdOffer(adPlacementId, payload?)`** — when a triggerable rewarded ad entry becomes visible (`ad_offer`, built-in 1s debounce & aggregation).
2. **`client.trackRewardAdClose(adPlacementId, res, payload?)`** — inside native `ad.onClose(res)` **regardless of whether `res?.isEnded` is true** (`ad_view`). The SDK automatically extracts TapTap's `trackId`, sets `rewarded = (res?.isEnded === true)`, deduplicates repeated `trackId` callbacks, and flushes immediately. Only grant gameplay rewards when `res?.isEnded === true`.
3. **`client.trackAdFail(adPlacementId, err, payload?)`** — inside native `ad.onError(err)` or `ad.show().catch(err)` (`ad_fail`, guarded per attempt so a single failed click reports `ad_fail` at most once). Pass the raw host error object or an explicit reason string (`"no_fill"`, `"load_failed"`, `"show_failed"`, `"load_timeout"`, `"host_unavailable"`).

Register each GameGrowth placement as `reward` / `CNY` first; the GameGrowth `gap_*` ID and TapTap's `adUnitId` are separate IDs.

#### Complete TapTap H5 integration example (`ad_offer` + `ad_view` + `ad_fail`)

```ts
const AD_PLACEMENTS = {
  revive: "gap_0123456789abcdef0123456789abcdef",
} as const;

let rewardedAd: any = null;
let adShowing = false;

function getOrCreateRewardedAd() {
  if (rewardedAd) return rewardedAd;
  const tap = (globalThis as any).tap;
  if (typeof tap?.createRewardedVideoAd !== "function") return null;
  // Pass your game's TapTap adUnitId (or { orientation: "portrait" | "landscape" } for pure H5).
  // Create lazily when the player actually enters an ad screen or clicks — avoid t=0 cold preload.
  rewardedAd = tap.createRewardedVideoAd({ adUnitId: tapTapAdUnitId });
  return rewardedAd;
}

// 1. Call when the revive/reward ad button becomes visible & clickable.
function onShowRevivePopup(levelNo: number) {
  gamePropel.trackAdOffer(AD_PLACEMENTS.revive, { level_no: levelNo });
}

// 2. Call when the player clicks the ad button.
async function onReviveAdClick(levelNo: number) {
  if (adShowing) return;
  const ad = getOrCreateRewardedAd();
  if (!ad) {
    gamePropel.trackAdFail(AD_PLACEMENTS.revive, "host_unavailable", { level_no: levelNo });
    showAdUnavailable();
    return;
  }

  adShowing = true;
  let settled = false;
  const payload = { level_no: levelNo };

  const cleanup = () => {
    adShowing = false;
    try { ad.offClose?.(onClose); } catch {}
    try { ad.offError?.(onError); } catch {}
  };

  const onClose = (res?: { isEnded?: boolean; [key: string]: unknown }) => {
    if (settled) return;
    settled = true;
    cleanup();
    // ALWAYS track ad_view on close (even if res?.isEnded === false);
    // SDK extracts trackId & sets rewarded automatically.
    gamePropel.trackRewardAdClose(AD_PLACEMENTS.revive, res, payload);
    if (res?.isEnded === true) {
      revivePlayer();
    }
  };

  const onError = (err: unknown) => {
    if (settled) return;
    settled = true;
    cleanup();
    // Track ad_fail once per failed attempt; raw host error is normalized automatically.
    gamePropel.trackAdFail(AD_PLACEMENTS.revive, err, payload);
    showAdUnavailable(err);
  };

  ad.onClose(onClose);
  ad.onError?.(onError);

  try {
    await ad.show();
  } catch (err) {
    // Some hosts reject show() AND fire onError(); the `settled` guard prevents double ad_fail.
    onError(err);
  }
}
```

#### Common pitfalls to avoid
- **Always call `trackRewardAdClose` in `onClose`, even when `res?.isEnded === false`**: early close is still a real ad impression (`ad_view` with `rewarded: false`); only gate your game reward on `res?.isEnded === true`.
- **Always guard `onError` + `show().catch` with `settled`**: ensures one failed playback emits at most one `ad_fail` and never fires after `onClose`.
- **Do not create/load ads at `t=0` startup**: create the native instance lazily when entering an ad screen or on click so early-exit players do not inflate unfilled requests and depress show/fill rate.

For storage diagnosis only, pass `browserStorage: { logger: console.info }`
(or a logger to an explicitly created `GameAlgoBrowserStorage`). It records
operation stages, duration, result types and a pending notice after 3 seconds,
without printing storage keys or values. These notices do not cancel operations
or replace an existing identity. Storage diagnostics are off by default.

Verify real ad ingress with `gamegrowth events count --event-type ad_view --json`
and `gamegrowth events count --event-type ad_fail --json`.

The SDK uses IndexedDB for stable anonymous identity, config snapshots,
milestone de-duplication, and its durable event queue. `localStorage` and then
in-memory storage are used as fallbacks. Ordinary events flush every 5 seconds
by default, when a batch fills, when the page is hidden or left, and when the
browser returns online. Override `eventFlushIntervalMs` to change the interval;
`0` disables periodic flushing without disabling immediate critical uploads.
Event batches use `fetch(..., { keepalive: true })` and are capped at 20 events
to stay below browser keepalive limits.

Queue persistence coalesces consecutive enqueue requests and stores events in
100-event chunks. It serializes new or rebound events and rewrites only changed
chunks, then commits a small directory last. Unchanged queues do not write storage.
Existing JSON Lines queues migrate automatically; a failed directory commit keeps
the previously committed queue readable. This changes storage work, not the flush
interval or the immediate upload behavior of critical events.

The built-in browser store requires an IndexedDB or localStorage commit for queue
chunks and their directory. A memory-only fallback does not advance the committed
queue; failed saves remain eligible for retry. Retries re-read the committed
directory before choosing chunk banks, including when a write committed but its
completion was interrupted. Identity/config caches retain their memory fallback,
and queue-cleanup failures after an HTTP acknowledgement do not resend that batch
in the current process. When the old queue cannot be read, the SDK retains it
untouched, continues uploading new events from memory, and retries restoration
before a later queue write.

When TapTap sends `tap.onHide`, or the document becomes hidden, the SDK records
a `session_end` snapshot and starts uploading it immediately. `pagehide` is a
fallback. Repeated hide notifications during the same hidden period are coalesced.
When the page becomes visible again (including back-forward cache restoration),
the SDK retains the current session ID, context, configuration and accumulated
duration. Returning from the background, lock screen or an ad does not request
configuration or preload files, even when the cached config TTL has expired.
Configuration is fetched during initialization or when the game explicitly calls
`fetchConfig()`; TTL expiry alone does not schedule a request.
An initial request that fails temporarily retries with the same session after
1, 2, 4, 8, 16 and then at most 30 seconds between attempts. Configuration and preloaded config-file/script requests have a 12-second deadline covering both headers and body. Network
failures, timeouts, invalid configuration bodies, HTTP 408/425/429 and 5xx are
retryable; other HTTP errors such as 401/403 are not. Closing the client or
switching sessions stops pending retries. A successful explicit fetch also
finishes recovery and allows subsequent `waitForReady()` calls to return true.
Snapshot cache writes are bounded (1s) so a slow or failing browser storage
write cannot stall `waitForReady()`. A failed or timed-out config-file preload
does not refetch configuration.
Events tracked immediately after `init()` on a fresh browser storage (before
asynchronous identity restoration completes) are buffered in bounded memory
lanes—with `ad_view` isolated from ordinary gameplay events—and replayed in
order with their original timestamps and session IDs once `userIdentity()`
resolves. Cached configuration remains readable while the new session waits for its own
Context; queued events bind when recovery succeeds. A usable cached snapshot
can still make `waitForReady()` return true during this recovery.
A later hide can report another `session_end`
for that same session. `sessionDurationMs` accumulates running time with an in-memory
one-second sampler. Each observation adds at most one second; suspended intervals
are not caught up. Every sample reads current document visibility; hidden observations
do not continue accumulating. Lifecycle callbacks only observe boundaries: a missed
show callback cannot leave a persistent paused flag. A hide or explicit end includes the subsecond tail
(also capped at one second). Ads that hide or suspend the WebView can be excluded
from duration. Sampling performs no event upload or storage write. Only SDK
initialization or an explicit `tracker.newSession()` creates a new session. TapTap
`onShow` received while the document is still hidden does not resume the page.
Set `autoSessionLifecycle: false` only when the game owns those boundaries;
`autoLifecycle: false` disables all automatic browser lifecycle listeners.

`ad_view` starts an immediate upload after successful enqueue. It does not wait
for the 5-second timer or the 20-event threshold. H5 uses separate critical
upload lanes for `ad_view` and `session_end`: neither waits for ordinary uploads
or event-store writes, and a pending ad request cannot block a session end.
Ordinary batches exclude critical events already being uploaded. Failed requests
remain queued with their original event ID and occurrence time, and persisted
queues include ordinary in-flight rows until acknowledgement. Successful enqueue
does not mean server delivery; use `await gamePropel.flush()` to await critical
uploads and their queue persistence when the page can remain active.
Direct event requests have a 15-second deadline covering response bodies too.
Timeouts and malformed/incomplete batch acknowledgements retain events with
their original IDs for retry. A positive valid `accepted` count completes a
batch, matching Maker's progress policy; `accepted=0` requires an explicit
rejection for every submitted event. Intentional server-controlled local skips
and confirmed TapDB-only handoffs retain their existing completion behavior.

### Explicit session changes

Explicit `gamePropel.tracker.newSession()` closes an unfinished old session with
`reason=new_session`, preserving its user/session/context and ending its duration
at the switch. It schedules persistence and immediately starts critical upload,
without waiting for the network before switching. A session already ended by the
game is not ended again; passing the current session ID is a no-op. Lifecycle
snapshots leave the session open, so an explicit switch after an ad/background
reports its accumulated running duration through the switch. Unbound old events
remain queued for their own context and cannot inherit the new session's context.
This explicit boundary also applies when automatic lifecycle handling is disabled.
After `tracker.newSession()`, explicitly call `await gamePropel.fetchConfig()` to
obtain that session's context. Events queued before it arrives stay with the new
session and upload once bound; a foreground callback does not fetch it implicitly.

### Fullscreen ads inside an App WebView

Fullscreen ads can hide the WebView, and going Home from the ad may produce no
second hide notification. The SDK therefore records and flushes a `session_end`
snapshot on the first hide, including during ads. These snapshots bypass gameplay
event quotas and request durable queue persistence. They keep the same session ID
and accumulated duration. `ad_view` still uploads immediately.

Games no longer need to call `setAdShowing`. That method remains as a deprecated
compatibility no-op, so existing integrations also report ad-related hides.

The SDK detects `tap.onHide/onShow` at runtime and subscribes without replacing
game callbacks. It checks for late host injection during the first 10 seconds and
on page/load events; ordinary browsers keep using DOM lifecycle listeners.
`close()` unregisters host listeners when the matching `offHide/offShow` methods
exist, and retained callbacks become inert if the host lacks those methods.

If a hide arrives before anonymous identity restoration finishes, the SDK holds
its end snapshot in memory with the original occurrence time, session and
sampled duration. Repeated notifications for that hidden period are coalesced.
Once identity and a matching Context are available, the snapshot is persisted
and uploaded. It never borrows another session's Context. Process destruction
before identity restoration or durable persistence can still lose this snapshot.

This is best-effort delivery within the current visit, not a guarantee that
JavaScript runs after native suspension or process death, or that an asynchronous
storage write finishes before termination. Generated and durably stored events
retry with their original ID, time and context on the next initialization. The
SDK does not invent an end event for an exit that supplied no callback.

## Parameter experiments and DDA

`@gamepropel/sdk-taptap-h5` ships with **zero runtime dependencies, no WASM, and no Web Worker**. Config-only parameter experiments work out of the box via `getAssignment(...)`, `executor(...).execute(...)`, and `dda(...)` (which persists its rolling state in the browser store).

Remote strategy scripts are disabled by default to keep bundle size small and avoid Web Worker / WASM / CSP packaging issues across H5 engines (Cocos Creator, Laya, Vite, Webpack, WebViews). If an assignment carries a remote `script` without a custom runtime, `executor(...).execute(...)` rejects with an unsupported-remote-scripts error and `dda(...).decide(...)` falls back cleanly (`isFallback: true`). Advanced integrations that still need remote script execution can pass an explicit `scriptRuntime` implementation in `GamePropelTapTapH5Client.init({ scriptRuntime })`.

## 读取前台耗时

```ts
const start = client.getForegroundTimeMs();
// 业务结束；期间允许 newSession()
const elapsedMs = client.getForegroundTimeMs() - start;
```

`client.tracker.getForegroundTimeMs()` 返回同一读数。读数是本次 SDK 实例的累计前台运行毫秒数，配置刷新、`newSession()`、`session_end` 不会清零；新建实例或重启从零开始，不要跨初始化保存后相减。读取只访问内存，不推进采样、写盘或发送事件。精度沿用现有 1 秒采样口径，后台不累计，广告挂起可能少计；单位为毫秒不代表毫秒级采样精度。SDK 自动 session 时长是同一时钟减去该 session 的起始读数。

## Optional URL attribution

URL attribution is opt-in. It sends only an allow-list of campaign parameters
and the referrer host; it never uploads the full URL or full referrer.

```ts
const gamePropel = GamePropelTapTapH5Client.init({
  baseUrl: "https://game-algo-sdk.dictapis.cn",
  gameKey: "ga_live_xxx",
  experimentIntegrationVersion: 1,
  autoUrlAttribution: true,
});

// Or call this after consent with a custom allow-list.
await gamePropel.syncUrlAttribution({
  parameterNames: ["utm_source", "utm_campaign", "partner_click_id"],
});
```

`ga_live_*` is a browser client identifier and is visible to end users. Never
embed a `ga_admin_*` key, persist the raw Client Key, or write it to logs.

The npm package has zero runtime dependencies and requires no Web Worker or WASM
loader configuration in Vite, webpack, Rollup, Parcel, Cocos Creator, or Laya.
`npm run check:web:pack` verifies that a minimal production bundle contains zero
WASM or Web Worker assets.

## Lightweight multiplayer

Ordinary queues can use the SDK's local identity when game-wide verification
is off. Recorded and ranked queues always require verified players.
To require verified players, upgrade clients and configure TapTap cloud
login before enabling **游戏设置 → 联机身份验证** for the game. Existing
`join`, `listLobbies`, `createLobby` and `joinLobby` calls then acquire a
cloud session when challenged by the API. Older clients cannot satisfy that
challenge. The policy applies to new access tokens across all platforms.

- Pass `useCloudToken: true` for managed login on the first request, or
  `false` to suppress automatic login. The server still enforces its policy.
- Pass `cloudToken` for a caller-managed credential. Only the API receives
  it during token acquisition. Omit `userId` unless asserting the verified owner ID. Do not combine
  cloud authentication with an existing multiplayer `accessToken`.
- A verified call checks the current LiveOps ban even when anonymous calls
  are allowed. Credential errors never trigger an anonymous fallback.
  Only a rejected managed credential can be refreshed once for the same owner.
- Verified players appear under game-specific aliases in lobby and room
  rosters. Use your seat or member ID to identify yourself.

### Ranked matches and recorded games (H5 3.5+)

Both `history` and `ranked` require a verified TapTap cloud session for
each player, even when game-wide verification is off. Pass `useCloudToken: true`
to `join`, `createLobby` and `joinLobby`. The SDK uses `tap.login` and the server
resolves the OpenID. Omit `userId`. A local ID, `accountUserId` or a raw OpenID
cannot serve as proof of login. An explicit `cloudToken` must be a valid
GameGrowth TapTap session for this game. The client key must match the queue environment.

Configure TapTap cloud login under **游戏设置 → TapTap H5 小游戏云存档账号绑定**
and bind a server-authoritative queue under **云服务 → 联机排位**.
Use a test key with a test queue, or a live key with a production queue.
For ranked play, bind an active ladder and season, set tier thresholds, and
publish a scoring function. The server reads the opening ratings and decides
which players can match. The room reports one outcome per seat. Clients send
game inputs and read their own results. See the [complete 1v1 example](https://github.com/sunyuhao-code/GameAlgoClient/blob/main/examples/ranked.md)
for the room, scoring function, queue, SDK initialization and expected results.

For example, a 3v3 queue with mixed parties enabled accepts a duo plus four
solo players. Use the same protocol and queue configuration on every device.
The following examples assume an initialized SDK instance named `client`.

```ts
import { connectRoom, defineJsonRoomProtocol } from "@gamepropel/sdk-taptap-h5";

const protocol = defineJsonRoomProtocol({ id: "blade", version: 1 });
const auth = { useCloudToken: true, protocolHash: protocol.hash };
const options = { ...auth, queueId: "mixed" };

// Solo path. Send only roles allowed by your matching policy.
const solo = client.matchmaking.join({ ...options, profile: { role: "support" } });
const matched = await solo.waitForMatched();
const room = await connectRoom(matched.relayUrl, matched.ticket, protocol);
// The room's game logic defines the input format.
let sent = false;
function submitMove() {
  if (sent || room.phase !== "active") return;
  sent = true;
  room.sendInput({ round: 1, move: 0 }, { reliable: true });
}
room.onPhase(submitMove);
submitMove();
```

For the party path, replace the solo join with the code below. The leader
shares the room code privately and calls `start()` when everyone is ready.
Each member connects with their own ticket from `waitForMatched()`.

```ts
// Leader device
const leader = client.matchmaking.createLobby({ ...options, visibility: "unlisted" });
const { roomCode } = await leader.waitForLobby();
// Call this from the leader's ready button after sharing roomCode.
function startDuo() {
  if (leader.snapshot?.playerCount === 2) leader.start();
}
const leaderMatch = await leader.waitForMatched();
```

```ts
// Teammate device, using the code received from the leader
const teammate = client.matchmaking.joinLobby({ ...auth, roomCode });
await teammate.waitForLobby();
const teammateMatch = await teammate.waitForMatched();
```

After the game, use the room ID to read the outcome. For a party, use
`teamIndex` to group players by side and `partyIndex` to identify premade
groups within that match. Party `0` is valid, `null` means solo, and older
records may omit the field. The result and rating change belong to the
caller. They can differ across players in the same match.

```ts
const season = { ladderId: "blade", seasonId: "s1" };
const match = await client.ranked.getMatch(matched.roomId);
if (match.status === "settled") {
  const me = match.roster?.find(player => player.seat === match.seat);
  console.log(match.result, match.delta, match.tierAfter?.name, me?.partyIndex);
}
const { items, nextCursor } = await client.ranked.listMyMatches({ mode: "ranked", ...season });
const profile = await client.ranked.getMyRank(season);
const board = await client.ranked.getLeaderboard(season);
```

Retry later with a bounded delay for `running` or `pending`. Do not award
points for `blocked` or `invalid`. Use `cursor: nextCursor` for the next page
when the cursor is non-null. Use `mode: "history"` without a ladder or season
for unranked recorded games. Reads use managed cloud login by default. For
caller-managed sessions, pass `{ cloudToken }` as the second argument to
`getMatch` or include it in the options of the other three methods.

### Basic matchmaking

Define a static binary protocol once. Its field order and bounds produce the
`protocolHash` used by matchmaking, so incompatible builds never share a room.

```ts
import { connectRoom, defineMultiplayerProtocol, GamePropelTapTapH5Client } from "@gamepropel/sdk-taptap-h5";

const protocol = defineMultiplayerProtocol({
  id: "counter-duel",
  version: 1,
  roomInit: { seed: "u32" },
  sharedState: { scores: { type: "array", items: "u16", maxLength: 2 } },
  seatState: { ownScore: "u16" },
  hostState: { scores: { type: "array", items: "u16", maxLength: 2 } },
  input: { taps: "u8" },
});

const gamePropel = GamePropelTapTapH5Client.init({
  baseUrl: "https://game-algo-sdk.dictapis.cn",
  gameKey: "ga_live_xxx",
  experimentIntegrationVersion: 1,
});

async function startMatch() {
  const match = gamePropel.matchmaking.join({
    queueId: "casual_1v1",
    protocolHash: protocol.hash,
    canHost: true,
  });

  cancelButton.addEventListener("click", () => match.cancel(), { once: true });

  try {
    const matched = await match.waitForMatched();
    return await connectRoom(matched.relayUrl, matched.ticket, protocol);
  } catch (error) {
    if (error instanceof Error && error.message === "match_cancelled") return undefined;
    throw error;
  }
}
```

`MatchHandle.cancel()` is idempotent and cancels token acquisition or removes
the client from the active queue. It rejects `waitForMatched()` with
`match_cancelled` and intentionally does not call `onError`. Cancellation only
applies while queued: once the Controller has selected a group and started room
allocation, it does not roll that room back.

Queues configured for lobbies support public discovery, unlisted room codes,
leader-controlled start, direct custom rooms, and whole-party matchmaking.
Use the automatic `join()` API for solos only when the lobby queue allows mixed parties.

```ts
const page = await gamePropel.matchmaking.listLobbies({
  queueId: "custom_duel",
  protocolHash: protocol.hash,
  limit: 20,
});

const lobby = page.items.length > 0
  ? gamePropel.matchmaking.joinLobby({
      lobbyId: page.items[0].lobbyId,
      protocolHash: protocol.hash,
    })
  : gamePropel.matchmaking.createLobby({
      queueId: "custom_duel",
      protocolHash: protocol.hash,
      visibility: "public",
      metadata: { map: "small", mode: "friendly" },
    });

const snapshot = await lobby.waitForLobby();
renderLobby(snapshot);
lobby.onChanged(renderLobby);

startButton.addEventListener("click", () => lobby.start());
kickButton.addEventListener("click", () => lobby.kick(selectedMemberId));
leaveButton.addEventListener("click", () => lobby.leave());

const matched = await lobby.waitForMatched();
const room = await connectRoom(matched.relayUrl, matched.ticket, protocol);
```

Create an unlisted lobby and share `snapshot.roomCode` for private rooms. Only
the current lobby leader may call `start()`, `cancelMatchmaking()`,
`kick(memberId)`, or `closeLobby()`. A leader cannot kick itself. Kicking a
member while a party is queued cancels that party's queue entry and restores
the lobby to `open`; members cannot be kicked once room creation has started.
Joining means ready; V1 has no separate ready toggle. A direct lobby creates a
Relay room from its current members. Whole-party matchmaking requires
`maxPlayers` members. With mixed parties enabled, a leader can queue a group
of `minPlayers` to `maxPlayers` members alongside solo players. Premade groups
stay together. Recorded and ranked matches always start with two full teams.
For ranked play, omit `rating`. The server loads each player's season rating.

Ordinary cooperative queues configured with `partialStartOnTimeout` may start
with fewer complete parties when their matchmaking deadline expires. A queue
for three pairs may start with two, four or six humans. The host controls
any AI used to fill the remaining slots.
`matched.teamIndex`, `room.teamIndex`, and `room.roster`
expose the server-assigned teams. A member Lobby snapshot includes each
member's game-scoped `userId`; public listings do not expose member identity.
Lobby metadata is immutable, limited to 16 scalar fields and 512 encoded bytes.

Non-host players send only aggregated input. By default the host publishes
complete public and per-seat snapshots at up to 10 Hz (`statePublishIntervalMs: 100`)
and a self-contained recovery snapshot at up to 1 Hz; real-time action/party
games can pass `statePublishIntervalMs: 33` (up to 30 Hz) to `connectRoom()`.
The SDK handles `hostEpoch`, reconnect and migration handshakes. Multiplayer
does not emit analytics events automatically.

Use the default `latest` input delivery for transient controls where only the
newest aggregate matters. `delivery: "latest"` automatically deduplicates identical
consecutive aggregated payloads (`dedupe: true` by default) so idle movement/state
loops do not waste worker CPU or block L3 hibernation. For low-latency action/party
games, set `leadingEdge: true` and `intervalMs` down to `16` ms (e.g. `25` ms) so
the first idle input flushes synchronously on `push()` while burst inputs stay
trailing-edge throttled. Turn-based actions that must survive a pause or a short
disconnect can opt into acknowledged, at-least-once delivery (`dedupe: false` by default):

```ts
// Real-time action/party movement (leading-edge immediate flush, 40 Hz cap)
const move = room.createInputQueue({
  delivery: "latest",
  intervalMs: 25,
  leadingEdge: true,
  aggregate: (pending) => pending[pending.length - 1],
});

// Turn-based discrete action (acknowledged, at-least-once delivery)
const actions = room.createInputQueue({
  delivery: "reliable",
  intervalMs: 50,
  maxQueuedInputs: 128,
  ackTimeoutMs: 3000,
  aggregate: (pending) => ({ actions: pending.length }),
  onError: reportNetworkError,
});
```

Reliable delivery allows one queue per room and keeps only one batch in flight.
Batches remain queued while the room is paused, are retried immediately when
the room becomes active again, and continue retrying until the host SDK
acknowledges them. Delivery is at least once across host migration. Games do
not need to add a transport-level `actionNo` by default; when duplicate or
stale actions can change the outcome, use a game-owned `turnId`, `roundId`,
`commandId`, or an equivalent idempotent state transition. Creating a second
reliable queue before closing the first throws `reliable_input_queue_exists`.

Matchmaking retries transient token/controller failures twice by default.
Initial Relay connection retries once, and established rooms reconnect for up
to 30 seconds with bounded backoff. Tune this with `connectionRetries`,
`connectionTimeoutMs`, `connectRetries`, `connectTimeoutMs`, and
`reconnectWindowMs`. Failures are `GameAlgoMultiplayerError` values with stable
`code`, `phase`, and `retryable` fields; `message` remains equal to `code` for
backward compatibility. `match_timeout` ends the current matchmaking attempt
and is not classified as retryable; the UI may let the player explicitly join
again or choose another queue.

Telemetry still uses the general 5-second batching interval. Explicitly call
`await gamePropel.flush()` after a match result or another diagnostic boundary
that needs to be visible immediately.

Run `npm run check:web:multiplayer` for a real two-page Chrome E2E, or see
`examples/multiplayer-web-demo` for the full sample.

## Compatibility checks

`npm run build:taptap-h5` type-checks the source and generates declarations with
TypeScript, then minifies each emitted JavaScript module with esbuild. The npm
package retains its ESM module paths, exports, public methods and property names,
and function/class `name` values. Declarations remain unchanged, and JavaScript
source maps are regenerated back to the original embedded TypeScript source.
The same build runs automatically during `npm pack` / `npm publish`.

`npm run check:taptap-h5` runs the H5 tests against both source and minified
JavaScript. After a build, `npm run check:taptap-h5:dist` checks export names,
callable names/arity, prototype/static members and source maps, then runs the
existing H5 tests against the publishable JavaScript modules.

`npm run check:web:e2e` runs the packaged SDK in Chrome. On macOS with Xcode
installed, `npm run check:web:webview` builds a minimal native iOS app and runs
the same fixture twice inside a real iPhone Simulator `WKWebView`. The WebView
check covers parameter experiments, DDA, IndexedDB identity persistence, session
lifecycle, event upload, and allow-listed URL attribution.

## Optional performance monitoring

Performance monitoring is available through the explicit
`@gamepropel/sdk-taptap-h5/performance` subpath and is disabled by default.
See [PERFORMANCE.md](./PERFORMANCE.md) for local validation, game-loop integration,
sink semantics and the current experimental scope.

## Leaderboards (Pro / Enterprise)

Submit and query multi-period server-hosted leaderboards (`all_time`, `daily`, `weekly`, `monthly`, `season`) without operating your own backend:

```ts
// Submit once; the server atomically updates all enabled periods on this boardKey.
// For `best` boards, unchanged/lower scores within the same period are deduplicated locally.
const submitted = await gameAlgo.submitScore("endless_score", 3200, {
  displayName: "PlayerA",
  metadata: { stage: 15 },
  returnPeriod: "weekly",
});

// Fetch Top N + real-time `me` + optional neighbors around the player.
const board = await gameAlgo.getLeaderboard("endless_score", {
  period: "weekly",
  periodKey: "current", // or "previous" for last period's results
  limit: 50,
  aroundMe: 3,
});

// Lightweight self-rank lookup (e.g. previous-period reward settlement on launch).
const myLastWeek = await gameAlgo.getMyRank("endless_score", {
  period: "weekly",
  periodKey: "previous",
});
```

## Cloud Backend (Pro / Enterprise)

Managed L1 Cloud Storage (saves, shared KV, short-code shares), L2 Cloud Actions (Rust QuickJS sandbox), and L3 Server-Authoritative Rooms require a **Pro or Enterprise** organization plan in **both `prod` and `test` (`isDebug: true`)** environments (Free plans receive HTTP `403 forbidden` with `details.feature = "cloud_backend"`).

Use `https://game-algo-sdk.dictapis.cn` (domestic TapTap H5 network allowlist; do **not** use `https://gamegrowth.dirichlet.cn` inside TapTap H5 mini-games or the host WebView will block requests with `Load failed`) or `https://gamegrowth.dirichlet.ai` (global) as `baseUrl` (or pass `cloudBaseUrl` separately).

> **Cross-device / reinstall cloud save binding (`2.9.1+`)**: Configure the game's TapTap MiniApp ID and MiniApp Secret once via `gamegrowth cloud-auth taptap set --miniapp-id <tapmc...> --secret-stdin` (or in Dashboard → Game Settings). The SDK will then silently run `tap.login()`, exchange a 24-hour signed `X-GameAlgo-Cloud-Token` for the player's TapTap `openid`, and automatically adopt existing anonymous `userId` cloud saves on first read without overwriting newer account saves.

```ts
// L1 (Recommended): Managed Cloud Save — local-first + TapTap native FS A/B backup +
// 60s coalesced cloud sync + direct CAS PUT (0 extra GETs) + persisted ETag/304 +
// anti-empty-overwrite guard + large-payload field warnings.
const save = gameAlgo.createCloudSave<{ coins: number; level: number; localReplay?: number[] }>("main", {
  defaultData: () => ({ coins: 0, level: 1 }),
  pickCloudData: ({ localReplay: _drop, ...cloud }) => cloud,
  merge: ({ local, remote }) => ({
    action: "use_merged",
    data: { coins: Math.max(local.coins, remote.coins), level: Math.max(local.level, remote.level) },
  }),
});
const loadedSave = await save.load();
save.set({ coins: loadedSave.data.coins + 100, level: loadedSave.data.level + 1 });
await save.flush({ force: true }); // optional immediate checkpoint flush; background hide flushes automatically

// L1 (Low-level): direct slot get/put/update with optimistic cached CAS & weak ETag/304
const rawSave = await gameAlgo.getCloudSave<{ coins: number; level: number }>("main");
await gameAlgo.updateCloudSave<{ coins: number; level: number }>("main", (cur) => ({
  coins: (cur?.coins ?? 0) + 100,
  level: (cur?.level ?? 1) + 1,
}));

// L1: Short-code sharing (blueprints, decks, outfits, replays) & Shared KV
const shared = await gameAlgo.createCloudShare({ deck: [101, 204, 309] }, { category: "deck" });
const loaded = await gameAlgo.getCloudShare<{ deck: number[] }>(shared.code);
const market = await gameAlgo.queryCloudKvByScore("market", { minScore: 100, order: "desc", limit: 20 });

// L2: Server-authoritative Cloud Actions (Rust QuickJS sandbox + idempotency replay)
const draw = await gameAlgo.invokeCloudAction<{ prize: string; coins: number }>(
  "gachaDraw",
  { poolId: "standard", count: 1 },
  { requestId: `draw_${Date.now()}` },
);

// L3: Server-authoritative multiplayer rooms (`authority: "server"`)
// For real-time action/party games, use Input-Reactive `onInput` (return `sharedState`
// immediately on input, optional `onTick` down to 33ms/30Hz) + `leadingEdge: true`
// input queue + continuous-timeline client-side prediction for single-hop RTT (~37ms).
import { connectRoom, defineJsonRoomProtocol } from "@gamepropel/sdk-taptap-h5";
const protocol = defineJsonRoomProtocol({ id: "doudizhu-l3", version: 1 });
const room = await connectRoom(matchedRoom.relayUrl, matchedRoom.ticket, protocol);
room.onState(({ sharedState, seatState }) => { /* public table + private hand */ });
room.onEvent(({ type, payload }) => { /* broadcast or targeted server event */ });
room.sendInput({ action: "play", cards: ["AS", "AH"] }, { reliable: true });

// Ephemeral open-world / lobby presence (pure Relay memory, 0 worker CPU, does not block 30s L3 hibernation)
// Built-in canonical dirty-check + 10Hz leading/trailing throttle (safe to call from your frame loop)
room.setPresence({ x: 120, y: 80, zone: "town", act: "walk" });
room.onPresence(({ seat, presence, all }) => { /* render nearby peers; presence === null on leave/clear */ });

// Optional: Schema-driven binary entity delta sync (`rawEvents` / `sendRaw` + `deflate1` + `batch1`)
// Supports `static: true` (spawn-only fields), `q16` quantization, `epsilon` dead-reckoning, and 1-line Map apply:
import { defineEntityDeltaCodec } from "@gamepropel/sdk-taptap-h5";
const mobCodec = defineEntityDeltaCodec({
  tag: 1,
  idType: "u16",
  fields: [
    { name: "preset", type: "u8", static: true },
    { name: "x", type: { kind: "q16", scale: 16 }, epsilon: 0.1 },
    { name: "z", type: { kind: "q16", scale: 16 }, epsilon: 0.1 },
    { name: "hp", type: "u8" },
  ],
});
const remoteEntities = new Map();
room.onRaw(({ data }) => {
  if (mobCodec.isPacket(data)) mobCodec.apply(data, remoteEntities);
});
```
