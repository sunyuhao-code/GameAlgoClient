# Cloud Social for TapTap H5 and Maker

Use `@gamepropel/sdk-taptap-h5` or `@gamealgo/web` 3.4.0 or later, or Maker `GameAlgo.lua` 2.11.0-lua or later. Check the version installed in the Maker project because the bundled library may lag behind this repository.

Enable the feature for the current game and environment in **云服务 → 好友与聊天**. The game owns its UI. Render player names and text as plain text and provide a block and report action. Before production launch, integrate and verify automatic moderation of nicknames and chat text. The service does not yet provide automatic moderation.

Nicknames must fit within 32 UTF-16 code units both before and after NFKC normalization. Invisible formatting, bidi controls and zero-width characters cause a 400 response. This also excludes some composite emoji. Show the friend code alongside the nickname to distinguish players with similar names.

H5 can reuse the verified TapTap Cloud Token. For a game with its own login, have the trusted game server verify the player and exchange the verified ID at `POST /v1/cloud/social/session`. Send both `X-GameAlgo-Key` and `X-GameAlgo-Server-Key` with `{"playerId":"verified-account-id"}`. Only return the one-hour `socialToken` to that player. Pass it to the SDK as `cloudToken`. Keep server keys out of clients.

## TapTap H5

```ts
const chat = await client.openSocial({ name: "Alice" })
const stop = chat.watch("direct", undefined, async page => {
  renderContacts(chat.profile.contacts)
  renderMessages(await chat.history("direct", friendCode))
  if (page.messages.length && !page.persisted) showStorageWarning()
}, showError)
```

Exchange `chat.profile.code` with the other player. Bind these calls to the corresponding UI actions.

```ts
await chat.friend("request", friendCode)
// On the recipient's device use the incoming contact's code.
await chat.friend("accept", senderCode)
await chat.send("direct", friendCode, "Ready?")
await chat.invite(friendCode, roomCode)
await chat.markRead("direct", friendCode)
await chat.report(message, "spam")
await chat.friend("block", message.sender)
```

```ts
// Subscribe only while the friends panel is visible. Pass at most 100 visible codes.
const stopPresence = chat.watchPresence([friendCode], online => renderOnline(online), showError)
// Subscribe to the world channel only while its panel is open.
const stopWorld = chat.watch("world", undefined, page => renderWorld(page.messages), showError)
await chat.send("world", undefined, "hello")
const stopRoom = chat.watch("room", roomId, page => renderRoom(page.messages), showError)
await chat.send("room", roomId, "ready", "phrase")
// When leaving a view or signing out
stopRoom()
stopPresence()
stopWorld()
stop()
chat.close()
```

One H5 handle shares a WebSocket across private messages, rooms, the selected world line and visible friends. Subscribe to at most eight feeds. The SDK renews each subscription in place after five minutes. A user can request up to 12 tickets per minute, including renewals. Changing the visible list or world line replaces the previous subscription.

If a one-use ticket expires or has already been used, H5 requests one replacement for that subscription on the same socket. An expired login or revoked permission requires the game to handle the error.

During renewal, a 503 frame with `retained: true` keeps the existing feed active until its original expiry. H5 continues receiving pages and waits for `retryAfter` seconds plus jitter. It retries the pending ticket once if less than 25 seconds have elapsed since requesting it. Otherwise it requests a fresh ticket within the usual limit.

The server retries transient delivery failures up to five times from the same cursor. The randomized delays total at most 23.25 seconds, excluding I/O. H5 waits up to 35 seconds for a page. A 503 frame without `retained` pauses pulls and ticket requests for the affected feed until its `retryAfter` deadline, including after a reconnect. One handle limits initial subscriptions, replacement tickets, renewals and reconnects to 12 ticket requests per minute. The server enforces the player limit across devices.

Both host and server rooms use the queue’s `roomBundleEnv` for chat. Set `test` explicitly for test queues. Omission selects `prod`. HTTP and WebSocket share a one-second policy cache per game and environment on each server. World and room pushes can reuse player checks for five seconds. Each delivery still checks blocks and the current room membership or world line.

A successful friend request acknowledges processing only. Retrying a pending request does not notify the recipient again. Cancelling a request that no longer exists also succeeds. If the recipient blocked the sender, the request gets the same acknowledgement, creates no invitation and sends no notification. Unblocking does not deliver earlier requests.

The socket delivers messages directly and checks for missed pages every 60 seconds. Reconnection uses the last processed cursor. HTTP covers disconnections and hosts without WebSocket support. Install the server update before the client for v2 delivery. The SDK caches contacts per session and refreshes when `friendsVersion` changes. Call `friends()` to refresh display names explicitly. Online status is limited to mutual friends and checked every 30 seconds while subscribed. A presence lease expires after 90 seconds of inactivity.

If you retry a send after a timeout, reuse the fifth argument `nonce`, the same target and the same message. Persist only the cursor for the matching room or world line. Merge pages by message ID.

## Maker Lua

```lua
GameAlgo.OpenSocial({cloudToken = token, name = "Bob"}, function(err, chat)
    if err then print(err) return end
    showCode(chat.profile.code)
    local hide = chat:WatchPresence({friendCode}, function(e, online)
        if not e then renderOnline(online) end
    end)
    -- Call hide() when closing the friends panel.
    local stop = chat:Watch({channel = "direct"}, function(e, page)
        if e then print(e) return end
        renderMessages(chat:History("direct", friendCode))
    end)
    -- Call after the other player has accepted the request.
    chat:Send({channel="direct", target=friendCode, text="Ready!"}, onSent)
    -- Call stop() to end polling. Call chat:Close() on logout or token expiry.
end)
```

Maker schedules `Sync` through the existing SDK update driver with a four-second initial interval. Idle polling backs off to 30 seconds and resets when messages arrive. Set `intervalMs` to fix the polling interval (minimum two seconds). `WatchPresence` refreshes visible friends every 30 seconds. Call `GameAlgo.Update()` from the host if automatic updates are unavailable. Use `Friend`, `Invite`, `Report`, `MarkRead` and `LeaveRoom` for the matching actions. Room access requires a verified, connected Multiplayer member. A social token alone does not join a player to a room.

## Room identity and reporting

Room chat requires the same game, environment and account as the connected Multiplayer member. The Multiplayer token's `userId` must exactly match the Cloud Token's `ownerId`. If your server issues social sessions, pass that same value as `playerId` to `/v1/cloud/social/session`. A friend code, nickname or peer-visible `mp1:` alias will fail the membership check with HTTP 403.

Submit the original message with its receipt. Only the recipient can report a direct message. For room and world messages, offer the report action while the player is still in the room or on the same world line. Once membership expires or the player leaves or changes lines, the server rejects the report with HTTP 403.

## Retention and usage

Each recipient can have up to 500 unacknowledged direct messages across all friends per game and environment. Messages expire after seven days. A full inbox rejects new messages with `409 quota_exceeded`. An identical retry of a successful send with the same `nonce` still returns the original result. SDKs acknowledge after durable local storage succeeds. A custom H5 store must implement `getItemDurably` and `setItemDurably` and reject failures to enable acknowledgement. Confirmed history stays on that device. Clearing local data or switching devices loses it. Reports keep a separate copy as evidence.

History is isolated by game, environment and player. Devices keep up to 500 messages per direct conversation and 200 world messages across lines, subject to a combined 5 MiB on H5 or 512 KiB on Maker. Room history stays in memory. Each world line and room has at most 100 recent messages available for catch-up.

Shadow billing counts tickets, initial pages and requested syncs as reads. Pushes count deliveries and application bytes without an additional read. Pending private payloads count toward storage. Platform inbox totals can lag by up to 60 seconds. Per-game reports and peak sampling read current values. Message and delivery counts are informational. Run `npm run check:social` with `GAMEALGO_SERVER` pointing to the server checkout and `GAMEALGO_TEST_SOCIAL_REDIS_URL` pointing at a disposable test Redis. The Lua test needs `cjson`.
