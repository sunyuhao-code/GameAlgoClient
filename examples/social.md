# Cloud Social for TapTap H5 and Maker

Enable the feature for the current game and environment in **云服务 → 好友与聊天**. The game owns its UI. Render player names and text as plain text and provide a block and report action. The service does not run automated text moderation.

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
const stopWorld = chat.watch("world", undefined, page => renderWorld(page.messages), showError)
await chat.send("world", undefined, "hello")
const stopRoom = chat.watch("room", roomId, page => renderRoom(page.messages), showError)
await chat.send("room", roomId, "ready", "phrase")
// When leaving a view or signing out
stopRoom()
stopWorld()
stop()
chat.close()
```

The H5 socket carries change notifications only. The SDK pulls each page through authenticated HTTP. If you retry a send after a timeout, reuse the fifth argument `nonce`, the same target and the same message. Persist only the cursor for the matching room or world line. Merge pages by message ID.

## Maker Lua

```lua
GameAlgo.OpenSocial({cloudToken = token, name = "Bob"}, function(err, chat)
    if err then print(err) return end
    showCode(chat.profile.code)
    chat:Friends(onFriends)
    local stop = chat:Watch({channel = "direct"}, function(e, page)
        if e then print(e) return end
        renderMessages(chat:History("direct", friendCode))
    end)
    -- Call after the other player has accepted the request.
    chat:Send({channel="direct", target=friendCode, text="Ready!"}, onSent)
    -- Call stop() to end polling. Call chat:Close() on logout or token expiry.
end)
```

Maker schedules `Sync` through the existing SDK update driver every four seconds by default. Call `GameAlgo.Update()` from the host if automatic updates are unavailable. Use `Friend`, `Invite`, `Report`, `MarkRead` and `LeaveRoom` for the matching actions. Room access requires a verified, connected Multiplayer member. A social token alone does not join a player to a room.

## Retention and usage

Direct mailboxes hold unacknowledged messages for up to seven days. SDKs acknowledge after durable local storage succeeds. A custom H5 store must implement `getItemDurably` and `setItemDurably` and reject failures to enable acknowledgement. Confirmed history stays on that device. Clearing local data or switching devices loses it. Reports keep a separate copy as evidence.

History is isolated by game, environment and player. Devices keep up to 500 messages per direct conversation and 200 world messages across lines, subject to a combined 5 MiB on H5 or 512 KiB on Maker. Room history stays in memory. Each world line and room has at most 100 recent messages available for catch-up.

Shadow billing includes successful requests, server-side pending direct payloads and outgoing response bytes. Message and delivery counts are informational. Run `npm run check:social` with `GAMEALGO_SERVER` pointing to the server checkout and `GAMEALGO_TEST_SOCIAL_REDIS_URL` pointing at a disposable test Redis. The Lua test needs `cjson`.
