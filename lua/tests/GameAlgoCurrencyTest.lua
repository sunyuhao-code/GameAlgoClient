local cjson = require("cjson")
package.path = "lua/?.lua;lua/?/init.lua;" .. package.path

local files = {}
FILE_READ = 1
FILE_WRITE = 2
function File(name, mode)
    local buffer = files[name] or ""
    return {
        IsOpen = function() return mode == FILE_WRITE or files[name] ~= nil end,
        ReadString = function() return buffer end,
        WriteString = function(_, value) buffer = value; files[name] = value end,
        Flush = function() files[name] = buffer end,
        Close = function() end,
    }
end

local eventSubscriptions = {}
Node = function()
    local obj = {}
    function obj:SubscribeToEvent(eventName, handler)
        eventSubscriptions[eventName] = handler
    end
    return {
        CreateScriptObject = function() return obj end,
        Remove = function() end,
    }
end

local function readFile(path)
    local handle = assert(io.open(path, "rb"))
    local value = handle:read("*a")
    handle:close()
    return value
end

local now = 1797250000000
local logs = {}
local eventRequests = {}
local holdNormalBatch = false
local heldNormalCallbacks = {}

local transport = {}
function transport.Request(options, callback)
    if options.url:match("/v1/config$") then
        callback(nil, { status = 200, body = readFile("protocol/fixtures/config-response.json"), headers = {} })
    elseif options.url:match("/v1/events/batch$") then
        local body = cjson.decode(options.body)
        table.insert(eventRequests, body)
        local isOnlySessionEnd = #body.events == 1 and body.events[1].eventType == "session_end"
        if holdNormalBatch and not isOnlySessionEnd then
            table.insert(heldNormalCallbacks, function()
                callback(nil, { status = 200, body = cjson.encode({ ok = true, accepted = #body.events }), headers = {} })
            end)
            return
        end
        callback(nil, { status = 200, body = cjson.encode({ ok = true, accepted = #body.events }), headers = {} })
    elseif options.url:match("/v1/diagnostics/sdk$") then
        callback(nil, { status = 200, body = '{"ok":true,"accepted":1}', headers = {} })
    else
        error("unexpected request: " .. options.url)
    end
end

local GameAlgo = require("GameAlgo")

local function currencySummariesSince(startIdx)
    local out = {}
    for i = (startIdx or 1), #eventRequests do
        for _, ev in ipairs(eventRequests[i].events) do
            if ev.eventType == "currency_summary" then
                table.insert(out, ev)
            end
        end
    end
    return out
end

local function advanceForegroundSeconds(seconds)
    local eventData = {
        GetFloat = function(_, key)
            if key == "TimeStep" then return 1.0 end
            return 0
        end,
    }
    for _ = 1, seconds do
        now = now + 1000
        if eventSubscriptions.Update then
            eventSubscriptions.Update(nil, nil, eventData)
        else
            GameAlgo.Update()
        end
    end
end

local function initSdk(opts)
    local options = {
        gameKey = "ga_live_econ_test",
        userId = "econ-user-1",
        sessionId = "econ-sess-1",
        experimentIntegrationVersion = 1,
        transport = transport,
        autoFetch = false,
        preloadConfigFiles = false,
        nowMs = function() return now end,
        logger = function(msg) table.insert(logs, msg) end,
    }
    if opts then
        for k, v in pairs(opts) do options[k] = v end
    end
    GameAlgo.Init(options)
    GameAlgo.FetchConfig(function(err) assert(err == nil, tostring(err)) end)
end

-- 1. Balance omitted vs provided + invalid inputs silently ignored + colon syntax + gain/spend helpers
initSdk({ sessionId = "sess-basic" })
assert(GameAlgo.TrackCurrency("", 100) == false)
assert(GameAlgo.TrackCurrency("   ", 100) == false)
assert(GameAlgo.TrackCurrency(string.rep("a", 65), 100) == false)
assert(GameAlgo.TrackCurrency("gold", 0) == false)
assert(GameAlgo.TrackCurrency("gold", 0 / 0) == false)
assert(GameAlgo.TrackCurrency("gold", math.huge) == false)
assert(GameAlgo.TrackCurrency("gold", -math.huge) == false)
assert(GameAlgo.TrackCurrencyGain("gold", -5) == false)
assert(GameAlgo.TrackCurrencySpend("gold", 0) == false)

assert(GameAlgo.TrackCurrency("gold", 500, "ad") == true)
assert(GameAlgo.TrackCurrency("diamond", 100, "iap", 1100) == true)
assert(GameAlgo:TrackCurrencySpend("diamond", 30, 1070) == true)
assert(GameAlgo.TrackCurrencyGain("diamond", 50, "gameplay", 1120) == true)

local reqBefore = #eventRequests + 1
-- Heartbeat at 30s must NOT flush currency buckets!
advanceForegroundSeconds(35)
assert(#currencySummariesSince(reqBefore) == 0, "heartbeat at 30s must not flush currency")

-- Scheduled first threshold at 60s flushes both buckets cleanly
advanceForegroundSeconds(30)
GameAlgo.Flush()
local summaries = currencySummariesSince(reqBefore)
assert(#summaries == 2, "expected 2 currency_summary events at 1m, got " .. tostring(#summaries))

local goldEv, diamondEv = summaries[1], summaries[2]
assert(goldEv.payload.currency == "gold")
assert(goldEv.payload.sourceTotal == 500)
assert(goldEv.payload.sourceAd == 500)
assert(goldEv.payload.sourceIap == 0)
assert(goldEv.payload.sinkTotal == 0)
assert(goldEv.payload.txCount == 1)
assert(goldEv.payload.cumulativeSource == 500)
assert(goldEv.payload.cumulativeSourceAd == 500)
assert(goldEv.payload.cumulativeSpent == 0)
assert(goldEv.payload.balanceBefore == nil, "balanceBefore must be omitted when balanceAfter not passed")
assert(goldEv.payload.balanceAfter == nil, "balanceAfter must be omitted when balanceAfter not passed")

assert(diamondEv.payload.currency == "diamond")
assert(diamondEv.payload.sourceTotal == 150)
assert(diamondEv.payload.sourceIap == 100)
assert(diamondEv.payload.sinkTotal == 30)
assert(diamondEv.payload.txCount == 3)
assert(diamondEv.payload.balanceBefore == 1000, "expected inferred balanceBefore=1000, got " .. tostring(diamondEv.payload.balanceBefore))
assert(diamondEv.payload.balanceAfter == 1120)

-- 2. 1,000 rapid calls over 60 minutes -> at most 14 currency_summary events (1m/3m/5m + every 5m); idle windows emit 0
initSdk({ userId = "econ-user-60m", sessionId = "sess-60m" })
local req60m = #eventRequests + 1
for minute = 1, 60 do
    for _ = 1, 17 do
        GameAlgo.TrackCurrency("gold", 10, "gameplay")
    end
    advanceForegroundSeconds(60)
end
GameAlgo.Flush()
local emitted60m = currencySummariesSince(req60m)
assert(#emitted60m == 14, "expected exactly 14 currency_summary events in 60m, got " .. tostring(#emitted60m))
local totalTx = 0
for _, ev in ipairs(emitted60m) do totalTx = totalTx + ev.payload.txCount end
assert(totalTx == 60 * 17, "all 1020 transactions must be accounted for")

-- Idle 10 minutes with no TrackCurrency -> 0 events emitted
local reqIdle = #eventRequests + 1
advanceForegroundSeconds(600)
GameAlgo.Flush()
assert(#currencySummariesSince(reqIdle) == 0, "idle windows must not emit currency_summary")

-- 3. 16-currency cap per session (17th currency ignored + one-time warning)
initSdk({ userId = "econ-user-cap", sessionId = "sess-cap" })
logs = {}
for i = 1, 16 do
    assert(GameAlgo.TrackCurrency("cur_" .. tostring(i), 10) == true)
end
assert(GameAlgo.TrackCurrency("cur_17", 10) == false)
assert(GameAlgo.TrackCurrency("cur_18", 10) == false)
local capWarnings = 0
for _, msg in ipairs(logs) do
    if msg:find("session currency cap", 1, true) then capWarnings = capWarnings + 1 end
end
assert(capWarnings == 1, "expected one-time currency cap warning, got " .. tostring(capWarnings))

-- 4. 20s early non-ad background: first bucket exempt from 30s cooldown & non-blocking with session_end;
--    second background within 30s is suppressed; background after 30s flushes again.
initSdk({ userId = "econ-user-bg", sessionId = "sess-bg" })
GameAlgo.TrackCurrency("gold", 250, "gameplay", 250)
advanceForegroundSeconds(20)
local reqBg1 = #eventRequests + 1
eventSubscriptions.AppWillEnterBackground()
local bg1Summaries = currencySummariesSince(reqBg1)
assert(#bg1Summaries == 1, "first-bucket 20s background must flush immediately (exempt from 30s cooldown)")
assert(bg1Summaries[1].payload.sourceTotal == 250)
-- Verify session_end also fired on the same background event
local sawSessionEnd = false
for i = reqBg1, #eventRequests do
    for _, ev in ipairs(eventRequests[i].events) do
        if ev.eventType == "session_end" then sawSessionEnd = true end
    end
end
assert(sawSessionEnd, "session_end must be sent on background without being blocked")

-- Return to foreground, track again, background 10s later -> suppressed by 30s cooldown!
advanceForegroundSeconds(10)
GameAlgo.TrackCurrency("gold", 100, "gameplay", 350)
local reqBg2 = #eventRequests + 1
eventSubscriptions.AppWillEnterBackground()
assert(#currencySummariesSince(reqBg2) == 0, "second background within 30s must be suppressed by cooldown")

-- Advance 25s (35s since bg1 > 30s cooldown, while total fg=55s < 60s scheduled threshold) and background -> flushes!
advanceForegroundSeconds(25)
local reqBg3 = #eventRequests + 1
eventSubscriptions.AppWillEnterBackground()
local bg3Summaries = currencySummariesSince(reqBg3)
assert(#bg3Summaries == 1 and bg3Summaries[1].payload.sourceTotal == 100, "background after 30s cooldown must flush")

-- 5. Fullscreen reward ad (adInFlight = true) suppresses background currency flush
initSdk({ userId = "econ-user-ad", sessionId = "sess-ad" })
local adCallback = nil
sdk = {
    ShowRewardVideoAd = function(_, cb)
        adCallback = cb
        return true
    end,
}
GameAlgo.TrackCurrency("gold", 300, "gameplay", 300)
local reqAdBg = #eventRequests + 1
assert(GameAlgo.ShowRewardVideoAd("gap_0123456789abcdef0123456789abcdef", function() end) == true)
eventSubscriptions.AppWillEnterBackground()
assert(#currencySummariesSince(reqAdBg) == 0, "background while reward ad is in flight must NOT flush currency")
-- Finish ad -> reward ad closes -> subsequent non-ad background flushes normally
adCallback({ success = true, trackId = "trk-1" })
advanceForegroundSeconds(5)
eventSubscriptions.AppWillEnterBackground()
local afterAdSummaries = currencySummariesSince(reqAdBg)
assert(#afterAdSummaries == 1 and afterAdSummaries[1].payload.sourceTotal == 300, "currency bucket must survive ad background and flush afterwards")

-- 6. Cross-session & restart persistence + live vs debug isolation + 1e16 DOUBLE precision
initSdk({ userId = "econ-user-persist", sessionId = "sess-p1", isDebug = false })
assert(GameAlgo.TrackCurrency("gold", 1e16, "ad", 1e16) == true)
assert(GameAlgo.TrackCurrency("gold", -2e15, "gameplay", 8e15) == true)
GameAlgo.NewSession("sess-p2")
assert(GameAlgo.TrackCurrency("gold", 5e15, "gameplay", 1.3e16) == true)
-- Simulate full restart (re-Init same user, live mode)
local reqRestart = #eventRequests + 1
initSdk({ userId = "econ-user-persist", sessionId = "sess-p3", isDebug = false })
local reinitSummaries = currencySummariesSince(reqRestart)
assert(#reinitSummaries == 1, "re-Init must flush previous session tail bucket")
assert(reinitSummaries[1].payload.cumulativeSource == 1.5e16)
assert(reinitSummaries[1].payload.cumulativeSourceAd == 1e16)
assert(reinitSummaries[1].payload.cumulativeSpent == 2e15)

-- Track in restarted live session -> cumulative totals continue monotonically from persisted values
local reqLive3 = #eventRequests + 1
assert(GameAlgo.TrackCurrency("gold", 1e15, "gameplay", 1.4e16) == true)
GameAlgo.TrackSessionEnd()
GameAlgo.Flush()
local live3Summaries = currencySummariesSince(reqLive3)
assert(#live3Summaries == 1)
assert(live3Summaries[1].payload.cumulativeSource == 1.6e16, "expected 1.6e16 after restart, got " .. tostring(live3Summaries[1].payload.cumulativeSource))
assert(live3Summaries[1].payload.cumulativeSourceAd == 1e16)
assert(live3Summaries[1].payload.cumulativeSpent == 2e15)

-- Debug mode for the SAME user MUST have strictly isolated lifetimeTotals starting from 0
local reqDbg = #eventRequests + 1
initSdk({ userId = "econ-user-persist", sessionId = "sess-dbg-1", isDebug = true })
assert(GameAlgo.TrackCurrency("gold", 77, "ad", 77) == true)
GameAlgo.TrackSessionEnd()
GameAlgo.Flush()
local dbgSummaries = currencySummariesSince(reqDbg)
assert(#dbgSummaries == 1)
assert(dbgSummaries[1].isDebug == true)
assert(dbgSummaries[1].payload.cumulativeSource == 77, "debug namespace must be isolated from live totals")
assert(dbgSummaries[1].payload.cumulativeSourceAd == 77)
assert(dbgSummaries[1].payload.cumulativeSpent == 0)

-- Non-blocking check: even when normal batch HTTP is held/slow, background session_end ships immediately
initSdk({ userId = "econ-user-nonblock", sessionId = "sess-nb" })
GameAlgo.TrackCurrency("gold", 50, "gameplay", 50)
holdNormalBatch = true
local reqNb = #eventRequests + 1
eventSubscriptions.AppWillEnterBackground()
local sawUrgentEnd = false
for i = reqNb, #eventRequests do
    for _, ev in ipairs(eventRequests[i].events) do
        if ev.eventType == "session_end" then sawUrgentEnd = true end
    end
end
assert(sawUrgentEnd, "session_end must dispatch immediately without waiting on currency_summary HTTP")
holdNormalBatch = false
for _, cb in ipairs(heldNormalCallbacks) do cb() end
heldNormalCallbacks = {}

-- 7. Queue full during flushBucketsToQueue preserves bucket for retry once queue drains
initSdk({ userId = "econ-user-qfull", sessionId = "sess-qfull", maxBatchSize = 5, maxQueueSize = 10 })
holdNormalBatch = true
for i = 1, 10 do
    GameAlgo.TrackEvent("filler", { idx = i })
end
assert(GameAlgo.TrackCurrency("gold", 420, "gameplay", 420) == true)
local reqQFull = #eventRequests + 1
-- Background flush cannot enqueue currency_summary while queue is full, so bucket must stay in memory
eventSubscriptions.AppWillEnterBackground()
assert(#currencySummariesSince(reqQFull) == 0, "currency_summary cannot enqueue while queue is full")
-- Drain queued events, then flush again -> preserved bucket MUST emit with original 420
holdNormalBatch = false
for _, cb in ipairs(heldNormalCallbacks) do cb() end
heldNormalCallbacks = {}
GameAlgo.Flush()
advanceForegroundSeconds(35)
eventSubscriptions.AppWillEnterBackground()
GameAlgo.Flush()
local recovered = currencySummariesSince(reqQFull)
assert(#recovered == 1, "preserved bucket must flush after queue frees space, got " .. tostring(#recovered))
assert(recovered[1].payload.sourceTotal == 420, "expected preserved sourceTotal 420, got " .. tostring(recovered[1].payload.sourceTotal))
assert(recovered[1].payload.balanceBefore == 0 and recovered[1].payload.balanceAfter == 420)

-- 8. Dropped native reward ad callback is cleared on NewSession and by 5m safety ceiling,
--    and a late callback from an expired ad cannot decrement a newer ad's in-flight count
initSdk({ userId = "econ-user-stuckad", sessionId = "sess-stuck-1" })
local capturedCallbacks = {}
_G.sdk = {
    ShowRewardVideoAd = function(_, cb)
        table.insert(capturedCallbacks, cb)
        return true
    end,
}
assert(GameAlgo.ShowRewardVideoAd("gap_0123456789abcdef0123456789abcdef", function() end) == true)
local staleAdACallback = capturedCallbacks[#capturedCallbacks]
GameAlgo.TrackCurrency("gold", 111, "gameplay", 111)
local reqStuck = #eventRequests + 1
eventSubscriptions.AppWillEnterBackground()
assert(#currencySummariesSince(reqStuck) == 0, "fresh in-flight ad suppresses background flush")
-- A subsequent ad request at +200s must NOT reset the 5m ceiling timer of the earlier stuck ad
now = now + 200000
assert(GameAlgo.ShowRewardVideoAd("gap_0123456789abcdef0123456789abcdef", function() end) == true)
capturedCallbacks[#capturedCallbacks]({ success = true, trackId = "ok-mid" })
-- Total elapsed since ad A started is now 301s (> 5m ceiling), so counter auto-releases despite intermediate ad
now = now + 101000
eventSubscriptions.AppWillEnterBackground()
GameAlgo.Flush()
local afterCeiling = currencySummariesSince(reqStuck)
assert(#afterCeiling == 1 and afterCeiling[1].payload.sourceTotal == 111, "5m safety ceiling must release stuck rewardAdInFlightCount even after intermediate ad")

-- Start a new ad C; then ad A's late callback fires -> must NOT clear ad C's in-flight suppression!
assert(GameAlgo.ShowRewardVideoAd("gap_0123456789abcdef0123456789abcdef", function() end) == true)
local adCCallback = capturedCallbacks[#capturedCallbacks]
staleAdACallback({ success = true, trackId = "late-a" })
GameAlgo.TrackCurrency("gold", 333, "gameplay", 444)
now = now + 40000
local reqWhileAdC = #eventRequests + 1
eventSubscriptions.AppWillEnterBackground()
assert(#currencySummariesSince(reqWhileAdC) == 0, "late callback from expired ad A must not cancel ad C in-flight suppression")
adCCallback({ success = true, trackId = "ok-c" })

-- NewSession also resets stuck rewardAdInFlightCount immediately
assert(GameAlgo.ShowRewardVideoAd("gap_0123456789abcdef0123456789abcdef", function() end) == true)
GameAlgo.NewSession("sess-stuck-2")
GameAlgo.TrackCurrency("gold", 222, "gameplay", 666)
local reqAfterNewSession = #eventRequests + 1
eventSubscriptions.AppWillEnterBackground()
GameAlgo.Flush()
local afterRotate = currencySummariesSince(reqAfterNewSession)
assert(#afterRotate == 1 and afterRotate[1].payload.sourceTotal == 222, "NewSession must reset stuck rewardAdInFlightCount")

-- 9. P2 #1: Full-queue NewSession preserves failed currency_summary in deferred retry queue with ORIGINAL sessionId
do
    local heldCallbacks = {}
    local holdBatch = false
    local customEventReqs = {}
    local qTransport = {
        Request = function(req, cb)
            if req.url:find("/v1/config", 1, true) then
                cb(nil, {
                    status = 200,
                    body = cjson.encode({ contextId = "ctx-defer-" .. tostring(#customEventReqs), configVersion = "v1", ttlSeconds = 300, experiments = {}, configFiles = {} }),
                    headers = {},
                })
                return
            end
            local parsed = cjson.decode(req.body)
            customEventReqs[#customEventReqs + 1] = parsed
            local done = function()
                cb(nil, { status = 200, body = cjson.encode({ ok = true, accepted = #(parsed.events or {}), rejected = 0, duplicates = 0 }), headers = {} })
            end
            if holdBatch then
                heldCallbacks[#heldCallbacks + 1] = done
            else
                done()
            end
        end,
    }
    local sdk = dofile("lua/GameAlgo.lua")
    sdk.Init({
        gameKey = "ga_live_econ_defer",
        userId = "u-econ-defer",
        sessionId = "sess-A",
        experimentIntegrationVersion = 1,
        transport = qTransport,
        maxQueueSize = 10,
        maxBatchSize = 5,
        autoFetch = false,
        preloadConfigFiles = false,
        nowMs = function() return now end,
        logger = function() end,
    })
    sdk.FetchConfig(function(e) assert(e == nil, tostring(e)) end)
    holdBatch = true
    -- Fill queue to 9 (leaving 1 reserved slot for session_end so NewSession succeeds, while currency_summary is rejected!)
    for i = 1, 9 do
        assert(sdk.TrackEvent("filler", { idx = i }) == true)
    end
    assert(sdk.TrackCurrency("gold", 420, "gameplay", 420) == true)
    local nextSess = sdk.NewSession("sess-B")
    assert(nextSess == "sess-B", "NewSession should succeed using reserved session_end slot")
    -- Now drain in-flight HTTP and flush deferred currency summaries
    holdBatch = false
    for _, finish in ipairs(heldCallbacks) do finish() end
    sdk.Update()
    sdk.Flush()
    local foundDeferred = nil
    for _, req in ipairs(customEventReqs) do
        for _, ev in ipairs(req.events or {}) do
            if ev.eventType == "currency_summary" and ev.payload and ev.payload.sourceTotal == 420 then
                foundDeferred = ev
            end
        end
    end
    assert(foundDeferred ~= nil, "deferred currency_summary must survive full-queue NewSession")
    assert(foundDeferred.sessionId == "sess-A", "deferred currency_summary must retain original sessionId sess-A, got " .. tostring(foundDeferred.sessionId))
end

-- 10. P2 #5: Mixed balanceAfter derivation matches net delta, and math.mininteger never overflows to negative sinkTotal
initSdk({ userId = "econ-user-bal-int", sessionId = "sess-bal-int" })
local reqBal = #eventRequests + 1
assert(GameAlgo.TrackCurrency("gold", 100, "gameplay") == true)
assert(GameAlgo.TrackCurrency("gold", 20, "gameplay", 120) == true)
assert(GameAlgo.TrackCurrency("gold", -30, "gameplay") == true)
if math.mininteger then
    assert(GameAlgo.TrackCurrency("gems", math.mininteger, "gameplay") == true)
end
GameAlgo.NewSession("sess-bal-int-2")
GameAlgo.Flush()
local balSummaries = currencySummariesSince(reqBal)
local goldSum, gemsSum = nil, nil
for _, ev in ipairs(balSummaries) do
    if ev.payload.currency == "gold" then goldSum = ev.payload end
    if ev.payload.currency == "gems" then gemsSum = ev.payload end
end
assert(goldSum ~= nil, "expected gold summary")
assert(goldSum.sourceTotal == 120 and goldSum.sinkTotal == 30)
assert(goldSum.balanceBefore == 0 and goldSum.balanceAfter == 90,
    "expected balanceBefore=0, balanceAfter=90 matching net +90, got before=" .. tostring(goldSum.balanceBefore) .. " after=" .. tostring(goldSum.balanceAfter))
if math.mininteger then
    assert(gemsSum ~= nil and gemsSum.sinkTotal > 0, "math.mininteger must produce positive float sinkTotal, got " .. tostring(gemsSum and gemsSum.sinkTotal))
end

print("Lua TrackCurrency economy monitoring tests passed")
