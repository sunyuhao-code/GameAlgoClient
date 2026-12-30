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
local function readFile(path)
    local handle = assert(io.open(path, "rb"))
    local value = handle:read("*a")
    handle:close()
    return value
end
local eventRequests = {}
local transport = {}
function transport.Request(options, callback)
    if options.url:match("/v1/config$") then
        callback(nil, {status = 200, body = readFile("protocol/fixtures/config-response.json"), headers = {}})
    elseif options.url:match("/v1/events/batch$") then
        local body = cjson.decode(options.body)
        table.insert(eventRequests, body)
        callback(nil, {status = 200, body = cjson.encode({ok = true, accepted = #body.events}), headers = {}})
    elseif options.url:match("/v1/diagnostics/sdk$") then
        callback(nil, {status = 200, body = '{"ok":true,"accepted":1}', headers = {}})
    else error("unexpected request: " .. options.url) end
end
local GameAlgo = require("GameAlgo")
assert(GameAlgo.TrackAd == nil, "new SDK exposes only registered placement tracking")
local adPlacementFixture = cjson.decode(readFile("protocol/fixtures/ad-placement-event.json"))
GameAlgo.Init({ gameKey = "ga_live_fixture_key", userId = "registered-ad-user", sessionId = "registered-ad-session", experimentIntegrationVersion = 1, transport = transport, autoFetch = false, preloadConfigFiles = false })
GameAlgo.FetchConfig(function(error) assert(error == nil, tostring(error)) end)
local requestsBeforeRegisteredAd = #eventRequests
for _, id in ipairs(adPlacementFixture.invalidIds) do
    assert(GameAlgo.TrackAdPlacement(id, 0, { trackId = "fallback-track" }) == true)
    local fallbackEvent = eventRequests[#eventRequests].events[1]
    assert(fallbackEvent.eventType == "ad_view")
    assert(fallbackEvent.payload.adPlacementId == nil)
    assert(fallbackEvent.payload.adPlacementUnregistered == true)
    assert(fallbackEvent.payload.trackId == "fallback-track")
    assert(fallbackEvent.payload.adType == "unknown")
    local trimmed = id:match("^%s*(.-)%s*$") or ""
    assert(fallbackEvent.payload.placement == (trimmed ~= "" and trimmed or "未登记广告位"))
end
assert(GameAlgo.TrackAdPlacement(nil, 0, { trackId = "nil-track" }) == true)
assert(eventRequests[#eventRequests].events[1].payload.placement == "未登记广告位")
assert(eventRequests[#eventRequests].events[1].payload.trackId == "nil-track")
local requestsAfterFallbackAds = #eventRequests
assert(GameAlgo.TrackAdPlacement(adPlacementFixture.adPlacementId, 0 / 0) == false)
assert(GameAlgo.TrackAdPlacement(adPlacementFixture.adPlacementId, math.huge) == false)
assert(#eventRequests == requestsAfterFallbackAds)
requestsBeforeRegisteredAd = requestsAfterFallbackAds
assert(GameAlgo.TrackAdPlacement(adPlacementFixture.adPlacementId, adPlacementFixture.revenue, adPlacementFixture.network, adPlacementFixture.payload))
local registeredAd = nil
for index = requestsBeforeRegisteredAd + 1, #eventRequests do
    for _, event in ipairs(eventRequests[index].events) do
        if event.eventType == "ad_view" and event.payload.adPlacementId == adPlacementFixture.adPlacementId then
            assert(registeredAd == nil, "registered ad must not upload twice")
            registeredAd = event
        end
    end
end
assert(registeredAd ~= nil)
assert(registeredAd.eventType == "ad_view")
for key, value in pairs(adPlacementFixture.expectedPayload) do assert(registeredAd.payload[key] == value, key) end
assert(registeredAd.payload.placement == nil and registeredAd.payload.adType == nil and registeredAd.payload.currency == nil)
assert(adPlacementFixture.payload.placement == "legacy-name" and adPlacementFixture.payload.revenue == 999)
assert(GameAlgo.TrackAdPlacement(adPlacementFixture.adPlacementId, 0, { trackId = "zero" }))
assert(eventRequests[#eventRequests].events[1].payload.trackId == "zero")
assert(GameAlgo.TrackAdPlacement(adPlacementFixture.adPlacementId, 0))
assert(eventRequests[#eventRequests].events[1].payload.revenue == 0)

local function adCount()
    local count = 0
    for _, request in ipairs(eventRequests) do
        for _, event in ipairs(request.events) do if event.eventType == "ad_view" then count = count + 1 end end
    end
    return count
end
local function eventsOfType(eventType)
    local list = {}
    for _, request in ipairs(eventRequests) do
        for _, event in ipairs(request.events) do
            if event.eventType == eventType then list[#list + 1] = event end
        end
    end
    return list
end
local id = adPlacementFixture.adPlacementId
local callbacks, businessResults = {}, {}
sdk = { ShowRewardVideoAd = function(_, callback)
    callbacks[#callbacks + 1] = callback
    return true
end }
for _, result in ipairs({
    { success = true, extra = '{"trackId":"completed"}' },
    { success = false, msg = "embed manual close", trackId = "skipped" },
    { success = false, code = 500, msg = "non-success", track_id = "non-success" },
    { success = false },
}) do
    local before = adCount()
    local payload = { level_no = 7, trackId = "stale-caller-track", revenue = 999 }
    assert(GameAlgo.ShowRewardVideoAd(id, function(value)
        assert(value == result, "business result must be passed through unchanged")
        assert(adCount() == before + 1, "report before invoking business code")
        businessResults[#businessResults + 1] = value
    end, payload) == true)
    assert(adCount() == before, "request acceptance is not an exposure")
    payload.level_no = 999
    local callback = callbacks[#callbacks]
    local businessBefore = #businessResults
    callback(result); callback(result)
    assert(adCount() == before + 1 and #businessResults == businessBefore + 1)
    local event = eventRequests[#eventRequests].events[1]
    assert(event.payload.trackId == GameAlgo.ExtractAdTrackId(result))
    assert(event.payload.rewarded == (result.success == true), "ad_view.rewarded must reflect result.success")
    assert(event.payload.level_no == 7 and event.payload.revenue == 0 and event.payload.network == "taptap")
    assert(payload.trackId == "stale-caller-track", "caller payload is not mutated")
end

local before, called = adCount(), 0
local nativeReturned = false
local syncResult = { success = true, trackId = "synchronous" }
sdk.ShowRewardVideoAd = function(_, callback)
    callback(syncResult); callback(syncResult)
    nativeReturned = true
    return true
end
assert(GameAlgo.ShowRewardVideoAd(id, function(result)
    assert(nativeReturned and result == syncResult, "wait for the native acceptance result")
    called = called + 1
end))
assert(called == 1 and adCount() == before + 1)

local failsBefore = #eventsOfType("ad_fail")
before, called = adCount(), 0
local refusedResult = { success = false, msg = "request not accepted", trackId = "must-not-report" }
sdk.ShowRewardVideoAd = function(_, callback)
    callbacks[#callbacks + 1] = callback
    callback(refusedResult)
    return false
end
assert(GameAlgo.ShowRewardVideoAd(id, function(result)
    assert(result == refusedResult); called = called + 1
end) == false)
callbacks[#callbacks]({ success = true, trackId = "late-refused" })
assert(called == 1 and adCount() == before, "synchronous rejection is not a close/exposure")

local late
sdk.ShowRewardVideoAd = function(_, callback) late = callback; return false end
assert(GameAlgo.ShowRewardVideoAd(id, function(result)
    assert(result == refusedResult); called = called + 1
end) == false)
assert(called == 1, "do not invent a callback when the host does not issue one")
late(refusedResult); late(refusedResult)
assert(called == 2 and adCount() == before, "late callbacks from rejected requests never report")

sdk.ShowRewardVideoAd = function() error("native request threw") end
local accepted, requestError = GameAlgo.ShowRewardVideoAd(id, function() error("unexpected invented result") end)
assert(accepted == false and requestError:find("native request threw") and adCount() == before)
sdk = nil
assert(GameAlgo.ShowRewardVideoAd(id) == false and adCount() == before)
GameAlgo.Flush()
local failEvents = eventsOfType("ad_fail")
assert(#failEvents == failsBefore + 4, "each rejected/thrown/unavailable ShowRewardVideoAd emits exactly 1 ad_fail")
assert(failEvents[failsBefore + 1].payload.reason == "request_rejected")
assert(failEvents[failsBefore + 1].payload.errorMessage == "request not accepted")
assert(failEvents[failsBefore + 1].payload.adPlacementId == id)
assert(failEvents[failsBefore + 2].payload.reason == "request_rejected")
assert(failEvents[failsBefore + 3].payload.reason == "show_failed")
assert(failEvents[failsBefore + 3].payload.errorMessage:find("native request threw"))
assert(failEvents[failsBefore + 4].payload.reason == "host_unavailable")

local nativeCalls = 0
sdk = { ShowRewardVideoAd = function(_, callback) nativeCalls = nativeCalls + 1; callback(syncResult); return true end }
assert(GameAlgo.ShowRewardVideoAd(id, "invalid") == false)
assert(GameAlgo.ShowRewardVideoAd(id, nil, { invalid = 0/0 }) == false)
assert(nativeCalls == 0)
assert(adCount() == before, "invalid callback/payload arguments do not request or report an ad")
GameAlgo.Flush()
assert(#eventsOfType("ad_fail") == failsBefore + 4, "invalid arguments do not report ad_fail")
assert(GameAlgo.ShowRewardVideoAd("stamina", function() end) == true)
assert(nativeCalls == 1)
assert(adCount() == before + 1, "unregistered adPlacementId still shows ad and preserves ad_view")
local latestAdView = eventsOfType("ad_view")
latestAdView = latestAdView[#latestAdView]
assert(latestAdView.payload.adPlacementUnregistered == true)
assert(latestAdView.payload.placement == "stamina")
assert(latestAdView.payload.adType == "reward")
assert(latestAdView.payload.trackId == "synchronous")
assert(latestAdView.payload.rewarded == true)
before = adCount()
assert(GameAlgo.ShowRewardVideoAd(id, function() error("business failure") end))
assert(adCount() == before + 1, "business exceptions do not suppress tracking or change acceptance")

local originalTrack = GameAlgo.TrackAdPlacement
GameAlgo.TrackAdPlacement = function() error("tracking failure") end
called = 0
assert(GameAlgo.ShowRewardVideoAd(id, function(result) assert(result == syncResult); called = called + 1 end))
assert(called == 1, "tracking failures do not stop the game's callback")
GameAlgo.TrackAdPlacement = originalTrack

-- The Maker wrapper measures the native request/result flow, with no timer or
-- foreground-clock dependency. Callback/transport latency cannot inflate it.
do
    local now, mode = 1000, "valid"
    local timed = dofile("lua/GameAlgo.lua")
    timed.Init({ gameKey = "ga_live_timed_ad_fixture", userId = "timed-ad-user", sessionId = "timed-ad-session", experimentIntegrationVersion = 1,
        transport = transport, autoFetch = false, preloadConfigFiles = false, logger = function() end,
        nowMs = function()
            if mode == "throw" then error("clock unavailable") end
            if mode == "nan" then return 0/0 end
            if mode == "inf" then return math.huge end
            return now
        end })
    timed.FetchConfig(function(error) assert(not error) end)
    local resultCallback
    sdk = { ShowRewardVideoAd = function(_, callback) resultCallback = callback; return true end }
    local payload = { adElapsedMs = 999999, adElapsedSource = "stale", source = "revive" }
    local count = adCount()
    assert(timed.ShowRewardVideoAd(id, function() now = now + 90000 end, payload))
    now = 18234
    resultCallback({ success = false, trackId = "timed-maker-close" })
    resultCallback({ success = true, trackId = "duplicate-maker-close" })
    assert(adCount() == count + 1)
    local event = eventRequests[#eventRequests].events[1]
    assert(event.payload.adElapsedMs == 17234)
    assert(event.payload.adElapsedSource == "request_to_result")
    assert(payload.adElapsedMs == 999999 and payload.adElapsedSource == "stale")

    sdk.ShowRewardVideoAd = function(_, callback)
        now = now + 250; callback(syncResult)
        now = now + 10000 -- Work after the callback, before native acceptance returns.
        return true
    end
    assert(timed.ShowRewardVideoAd(id))
    assert(eventRequests[#eventRequests].events[1].payload.adElapsedMs == 250)

    for _, clockMode in ipairs({ "rollback", "throw", "nan", "inf" }) do
        now, mode = 10000, "valid"
        sdk.ShowRewardVideoAd = function(_, callback) resultCallback = callback; return true end
        assert(timed.ShowRewardVideoAd(id, nil, payload))
        if clockMode == "rollback" then now = 9000 else mode = clockMode end
        local before = adCount(); resultCallback(syncResult)
        assert(adCount() == before + 1, "invalid clocks must not suppress native results")
        local body = eventRequests[#eventRequests].events[1].payload
        assert(body.adElapsedMs == nil and body.adElapsedSource == nil)
    end
    mode = "valid"
    assert(timed.TrackAdPlacement(id, 0))
    assert(eventRequests[#eventRequests].events[1].payload.adElapsedMs == nil,
        "manual tracking has no native request boundary to measure")

    local originalRequest, failedEvent = transport.Request, nil
    transport.Request = function(options, callback)
        if options.url:match("/v1/events/batch$") and not failedEvent then
            failedEvent = cjson.decode(options.body).events[1]
            callback("offline", nil)
        else return originalRequest(options, callback) end
    end
    now = 200000
    sdk.ShowRewardVideoAd = function(_, callback) resultCallback = callback; return true end
    assert(timed.ShowRewardVideoAd(id))
    now = 205000; resultCallback(syncResult)
    assert(failedEvent.payload.adElapsedMs == 5000)
    now = 999000; timed.Flush()
    local replayed = eventRequests[#eventRequests].events[1]
    assert(replayed.eventId == failedEvent.eventId and replayed.timestamp == failedEvent.timestamp)
    assert(replayed.payload.adElapsedMs == 5000 and replayed.payload.adElapsedSource == "request_to_result")
    transport.Request = originalRequest

    -- TrackAdOffer: 1s debounce + per-flush in-memory aggregation + NewSession flush.
    local offersBefore = #eventsOfType("ad_offer")
    now = 300000
    -- 20 rapid calls within < 1000ms -> debounced to 1, buffered in memory (0 uploaded yet)
    for i = 1, 20 do
        now = 300000 + (i - 1) * 40
        assert(timed.TrackAdOffer(id, { scene = "shop" }) == true)
    end
    assert(#eventsOfType("ad_offer") == offersBefore, "ad_offer stays buffered in memory until flush")
    -- Two more calls separated by >= 1000ms in the SAME flush cycle -> accumulated into offerCount=3
    now = 301500
    assert(timed.TrackAdOffer(id, { scene = "shop" }) == true)
    now = 303000
    assert(timed.TrackAdOffer(id, { scene = "shop" }) == true)
    -- Another placement in the same flush cycle stays separate
    local id2 = "gap_fedcba9876543210fedcba9876543210"
    assert(timed.TrackAdOffer(id2) == true)
    -- Invalid offerCount is rejected
    assert(timed.TrackAdOffer(id, { offerCount = 0 }) == false)
    assert(timed.TrackAdOffer(id, { offerCount = 10001 }) == false)
    timed.Flush()
    local offers = eventsOfType("ad_offer")
    assert(#offers == offersBefore + 2, "each placement emits at most 1 ad_offer per flush cycle")
    assert(offers[offersBefore + 1].payload.adPlacementId == id)
    assert(offers[offersBefore + 1].payload.offerCount == 3)
    assert(offers[offersBefore + 1].payload.scene == "shop")
    assert(offers[offersBefore + 2].payload.adPlacementId == id2)
    assert(offers[offersBefore + 2].payload.offerCount == 1)

    -- NewSession flushes pending offers under previous session before rotating.
    now = 310000
    assert(timed.TrackAdOffer(id) == true)
    now = 311500
    assert(timed.TrackAdOffer(id) == true)
    local prevSessionId = timed.Snapshot().sessionId
    timed.NewSession("ad-offer-next-session")
    local afterRotate = eventsOfType("ad_offer")
    assert(#afterRotate == offersBefore + 3)
    assert(afterRotate[#afterRotate].sessionId == prevSessionId)
    assert(afterRotate[#afterRotate].payload.offerCount == 2)

    -- 120s independent aggregation window: 5s/60s Update does NOT flush early,
    -- ad playback immediately flushes ONLY the clicked placement's offer,
    -- and >= 120s Update auto-flushes the remaining buffered placement.
    timed.FetchConfig(function(err) assert(not err) end)
    local windowOffersBefore = #eventsOfType("ad_offer")
    now = 500000
    assert(timed.TrackAdOffer(id, { scene = "battle" }) == true)
    assert(timed.TrackAdOffer(id2, { scene = "hud" }) == true)
    now = 506000 -- > 5s ordinary flush interval, < 120s offer window
    timed.Update()
    assert(#eventsOfType("ad_offer") == windowOffersBefore, "5s auto-flush must not break 120s ad_offer window")
    now = 560000 -- 60s, still < 120s
    assert(timed.TrackAdOffer(id, { scene = "battle" }) == true)
    timed.Update()
    assert(#eventsOfType("ad_offer") == windowOffersBefore, "60s auto-flush must still keep ad_offer aggregated")
    -- Playing ad for `id` immediately flushes `id`'s buffered ad_offer alongside ad_view, leaving `id2` buffered.
    sdk = { ShowRewardVideoAd = function(_, cb) cb({ success = true, trackId = "offer-pair" }); return true end }
    assert(timed.ShowRewardVideoAd(id) == true)
    local afterPlay = eventsOfType("ad_offer")
    assert(#afterPlay == windowOffersBefore + 1, "playing ad must flush that placement's buffered ad_offer")
    assert(afterPlay[#afterPlay].payload.adPlacementId == id)
    assert(afterPlay[#afterPlay].payload.offerCount == 2)
    -- At >= 120s since id2's first offer (500000 + 120000 = 620000), Update auto-flushes id2.
    now = 621000
    timed.Update()
    local afterWindow = eventsOfType("ad_offer")
    assert(#afterWindow == windowOffersBefore + 2, "120s window expiry auto-flushes remaining ad_offer")
    assert(afterWindow[#afterWindow].payload.adPlacementId == id2)
    assert(afterWindow[#afterWindow].payload.offerCount == 1)

    -- Multiple due placements at 120s flush together in ONE HTTP batch, and distinct pending placements are capped at 128.
    local reqBeforeBatch = #eventRequests
    now = 800000
    assert(timed.TrackAdOffer(id, { scene = "batch_a" }) == true)
    assert(timed.TrackAdOffer(id2, { scene = "batch_b" }) == true)
    now = 921000
    timed.Update()
    assert(#eventRequests == reqBeforeBatch + 1, "multiple due ad_offer placements must flush in one HTTP batch")
    assert(#eventRequests[#eventRequests].events == 2)

    local offersBeforeCap = #eventsOfType("ad_offer")
    now = 1100000
    for i = 1, 200 do
        local ok = timed.TrackAdOffer(string.format("gap_%032x", i), { scene = "cap" })
        if i <= 128 then assert(ok == true) else assert(ok == false) end
    end
    timed.Flush()
    assert(#eventsOfType("ad_offer") == offersBeforeCap + 128, "pending ad_offer placements must be capped at 128")

    -- Colon-call compatibility (e.g. GameAlgo:ShowRewardVideoAd / TrackAdOffer / TrackAdPlacement)
    -- protects Maker games porting directly from sdk:ShowRewardVideoAd(cb).
    local colonOffersBefore = #eventsOfType("ad_offer")
    local colonViewsBefore = #eventsOfType("ad_view")
    now = 1300000
    assert(timed:TrackAdOffer(id, { scene = "colon_offer" }) == true)
    local colonCbResult
    sdk = { ShowRewardVideoAd = function(_, cb) cb({ success = true, trackId = "colon-show" }); return true end }
    assert(timed:ShowRewardVideoAd(id, function(res) colonCbResult = res end, { scene = "colon_show" }) == true)
    assert(colonCbResult and colonCbResult.trackId == "colon-show")
    assert(timed:TrackAdPlacement(id, 0.25, "taptap", { scene = "colon_manual" }) == true)
    timed.Flush()
    local colonOffers = eventsOfType("ad_offer")
    assert(#colonOffers == colonOffersBefore + 1)
    assert(colonOffers[#colonOffers].payload.adPlacementId == id)
    assert(colonOffers[#colonOffers].payload.scene == "colon_offer")
    local colonViews = eventsOfType("ad_view")
    assert(#colonViews == colonViewsBefore + 2)
    assert(colonViews[colonViewsBefore + 1].payload.trackId == "colon-show")
    assert(colonViews[colonViewsBefore + 1].payload.scene == "colon_show")
    assert(colonViews[colonViewsBefore + 2].payload.revenue == 0.25)
    assert(colonViews[colonViewsBefore + 2].payload.scene == "colon_manual")

    -- Queue full during Flush preserves pending ad_offer entries instead of dropping them
    local heldCallbacks = {}
    local holdEvents = false
    local fullTransport = {
        Request = function(req, complete)
            if req.url:find("/v1/config", 1, true) then
                complete(nil, { status = 200, body = readFile("protocol/fixtures/config-response.json"), headers = {} })
                return
            end
            local body = cjson.decode(req.body)
            eventRequests[#eventRequests + 1] = body
            local finish = function()
                complete(nil, { status = 200, body = cjson.encode({ ok = true, accepted = #body.events, rejected = 0, duplicates = 0 }), headers = {} })
            end
            if holdEvents then
                heldCallbacks[#heldCallbacks + 1] = finish
            else
                finish()
            end
        end,
    }
    -- Queue full WITHOUT an active HTTP flush: verify ad_offer 5s retry backoff truly prevents per-frame retries,
    -- retries after 5s, and flushes both entries once queue drains.
    local qfullLogs = {}
    local function countOfferRejectLogs()
        local n = 0
        for _, m in ipairs(qfullLogs) do
            if m:find("event rejected: ad_offer", 1, true) then n = n + 1 end
        end
        return n
    end
    now = 1500000
    timed.Init({
        baseUrl = "https://sdk.example.test",
        gameKey = "ga_live_ad_offer_qfull_test",
        userId = "ad-offer-qfull-user",
        sessionId = "ad-offer-qfull-session",
        experimentIntegrationVersion = 1,
        maxBatchSize = 5,
        maxQueueSize = 10,
        transport = fullTransport,
        nowMs = function() return now end,
        autoFetch = false, -- Keep contextId=nil so events stay queued with activeFlush=nil
        preloadConfigFiles = false,
        logger = function(m) qfullLogs[#qfullLogs + 1] = m end,
    })
    for i = 1, 10 do
        timed.TrackEvent("filler", { idx = i })
    end
    local offersBeforeQFull = #eventsOfType("ad_offer")
    assert(timed.TrackAdOffer(id, { scene = "qfull_a" }) == true)
    assert(timed.TrackAdOffer(id2, { scene = "qfull_b" }) == true)
    -- Advance to 120s window expiry while queue is full and activeFlush == nil
    now = now + 120000
    timed.Update()
    assert(#eventsOfType("ad_offer") == offersBeforeQFull, "ad_offer cannot enqueue while queue is full")
    local rejectsAfterFirstDue = countOfferRejectLogs()
    assert(rejectsAfterFirstDue == 2, "expected 2 rejected logs on first due attempt, got " .. tostring(rejectsAfterFirstDue))
    -- Repeated Update() ticks within the 5s backoff window (4.9s total) must produce ZERO new retries
    for _ = 1, 49 do
        now = now + 100
        timed.Update()
    end
    assert(countOfferRejectLogs() == rejectsAfterFirstDue, "ad_offer retry must respect 5s backoff instead of spinning per frame")
    -- Advancing past 5s backoff retries once (still full -> +2 rejects)
    now = now + 200
    timed.Update()
    assert(countOfferRejectLogs() == rejectsAfterFirstDue + 2, "expected retry once after 5s backoff elapsed")
    -- Now fetch config so queued filler events drain, advance past next 5s backoff -> both preserved ad_offer entries emit
    timed.FetchConfig(function(err) assert(err == nil, tostring(err)) end)
    timed.Flush()
    now = now + 5100
    timed.Update()
    local afterQFullDrain = eventsOfType("ad_offer")
    assert(#afterQFullDrain == offersBeforeQFull + 2, "preserved ad_offer entries must flush after queue frees space and backoff elapses, got " .. tostring(#afterQFullDrain - offersBeforeQFull))
    assert(afterQFullDrain[#afterQFullDrain - 1].payload.adPlacementId == id)
    assert(afterQFullDrain[#afterQFullDrain].payload.adPlacementId == id2)

    -- Quota exemption: ad_offer and ad_fail must NOT consume or be blocked by ordinary event quota
    -- even when server config omits them from exemptEventTypes.
    local quotaConfig = cjson.decode(readFile("protocol/fixtures/config-response.json"))
    quotaConfig.eventQuota = { mode = "enforce", ordinaryEventLimit = 1, policyVersion = 1, quotaDate = "2026-12-16", exemptEventTypes = {} }
    local quotaTransport = {
        Request = function(req, complete)
            if req.url:find("/v1/config", 1, true) then
                complete(nil, { status = 200, body = cjson.encode(quotaConfig), headers = {} })
                return
            end
            if req.url:find("/v1/events/batch", 1, true) then
                local body = cjson.decode(req.body)
                eventRequests[#eventRequests + 1] = body
                complete(nil, { status = 200, body = cjson.encode({ ok = true, accepted = #body.events, rejected = 0, duplicates = 0 }), headers = {} })
                return
            end
            complete(nil, { status = 200, body = '{"ok":true,"accepted":1}', headers = {} })
        end,
    }
    now = 2000000
    timed.Init({
        baseUrl = "https://sdk.example.test",
        gameKey = "ga_live_ad_quota_exempt_test",
        userId = "ad-quota-user",
        sessionId = "ad-quota-session",
        experimentIntegrationVersion = 1,
        transport = quotaTransport,
        nowMs = function() return now end,
        autoFetch = true,
        preloadConfigFiles = false,
        logger = function() end,
    })
    assert(timed.TrackEvent("ordinary_1", { n = 1 }) == true)
    assert(timed.TrackEvent("ordinary_2_blocked", { n = 2 }) == false, "2nd ordinary event must be blocked by ordinaryEventLimit=1")
    local offersBeforeQuota = #eventsOfType("ad_offer")
    local failsBeforeQuota = #eventsOfType("ad_fail")
    assert(timed.TrackAdOffer(id, { scene = "quota_exempt" }) == true)
    sdk = { ShowRewardVideoAd = function() return false end }
    assert(timed.ShowRewardVideoAd(id, function() end, { scene = "quota_exempt" }) == false)
    timed.Flush()
    assert(#eventsOfType("ad_offer") == offersBeforeQuota + 1, "ad_offer must be exempt from ordinary event quota")
    assert(#eventsOfType("ad_fail") == failsBeforeQuota + 1, "ad_fail must be exempt from ordinary event quota")

    -- UTF-8-safe byte truncation (<= 128B) for oversized unregistered adPlacementId
    local longUtf8Id = ("<中>"):rep(30) -- 150 bytes; byte 127-129 is a 3-byte '中'
    local expectedTruncated = ("<中>"):rep(25) .. "<" -- 126 bytes, no split UTF-8 codepoint
    local viewsBeforeUtf8 = #eventsOfType("ad_view")
    local offersBeforeUtf8 = #eventsOfType("ad_offer")
    assert(timed.TrackAdPlacement(longUtf8Id, 0, "taptap") == true)
    assert(timed.TrackAdOffer(longUtf8Id, { scene = "utf8_trunc" }) == true)
    timed.Flush()
    local viewsAfterUtf8 = eventsOfType("ad_view")
    assert(#viewsAfterUtf8 == viewsBeforeUtf8 + 1)
    local lastViewPayload = viewsAfterUtf8[#viewsAfterUtf8].payload
    assert(#lastViewPayload.invalidAdPlacementId <= 128, "invalidAdPlacementId must stay within 128 bytes")
    assert(lastViewPayload.invalidAdPlacementId == expectedTruncated,
        "invalidAdPlacementId must truncate on UTF-8 boundary, got len=" .. tostring(#lastViewPayload.invalidAdPlacementId))
    assert(lastViewPayload.placement == expectedTruncated)
    local offersAfterUtf8 = eventsOfType("ad_offer")
    assert(#offersAfterUtf8 == offersBeforeUtf8 + 1)
    assert(offersAfterUtf8[#offersAfterUtf8].payload.invalidAdPlacementId == expectedTruncated)

    -- UTF-8-safe offerPlacementKey aggregation: two IDs differing at byte 127-128 ('中'=E4 B8 AD vs '字'=E5 AD 97)
    -- share the same 126B valid UTF-8 prefix and must coalesce into one ad_offer with offerCount=2.
    local longUtf8IdA = ("<中>"):rep(25) .. "<中>"
    local longUtf8IdB = ("<中>"):rep(25) .. "<字>"
    local offersBeforeKeyMerge = #eventsOfType("ad_offer")
    now = now + 5000
    assert(timed.TrackAdOffer(longUtf8IdA, { scene = "utf8_key_merge" }) == true)
    now = now + 2000
    assert(timed.TrackAdOffer(longUtf8IdB, { scene = "utf8_key_merge" }) == true)
    timed.Flush()
    local offersAfterKeyMerge = eventsOfType("ad_offer")
    assert(#offersAfterKeyMerge == offersBeforeKeyMerge + 1, "oversized UTF-8 IDs sharing 126B prefix must share offerPlacementKey")
    assert(offersAfterKeyMerge[#offersAfterKeyMerge].payload.offerCount == 2)
    assert(offersAfterKeyMerge[#offersAfterKeyMerge].payload.invalidAdPlacementId == expectedTruncated)

    -- UTF-8-safe truncation of errorMessage in ad_fail (<= 256 bytes)
    sdk = { ShowRewardVideoAd = function() error(("错误"):rep(60), 0) end } -- 360 bytes; byte 256 is inside a character
    local failsBeforeUtf8 = #eventsOfType("ad_fail")
    assert(timed.ShowRewardVideoAd(id, function() end, { scene = "utf8_fail" }) == false)
    timed.Flush()
    local failMessages = eventsOfType("ad_fail")
    assert(#failMessages == failsBeforeUtf8 + 1)
    local failMessage = failMessages[#failMessages].payload.errorMessage
    assert(failMessage == ("错误"):rep(42) .. "错",
        "errorMessage must truncate on UTF-8 boundary within 256 bytes, got len=" .. tostring(failMessage and #failMessage))

    -- ad_fail.errorMessage scrubs URL query/fragment, Bearer tokens, and ga_* API keys
    sdk = {
        ShowRewardVideoAd = function()
            error("failed https://ads.example.test/show?token=secret#frag Bearer tok_999 ga_live_abc123", 0)
        end,
    }
    assert(timed.ShowRewardVideoAd(id, function() end, { scene = "scrub_fail" }) == false)
    timed.Flush()
    local scrubbedFailMsg = eventsOfType("ad_fail")[#eventsOfType("ad_fail")].payload.errorMessage
    assert(not scrubbedFailMsg:find("token=secret", 1, true), "ad_fail errorMessage leaked URL query")
    assert(not scrubbedFailMsg:find("tok_999", 1, true), "ad_fail errorMessage leaked Bearer token")
    assert(not scrubbedFailMsg:find("ga_live_abc123", 1, true), "ad_fail errorMessage leaked API key")
    assert(scrubbedFailMsg:find("https://ads.example.test/show", 1, true), "base URL should remain readable")

    -- P3 #1: Rejecting the 129th pending ad_offer placement MUST NOT update debounce timestamp
    now = now + 20000
    for i = 1, 128 do
        assert(timed.TrackAdOffer(string.format("gap_%032x", 1000 + i), { scene = "deb_cap" }) == true)
    end
    local rejectedId = string.format("gap_%032x", 1999)
    local ok129, err129 = timed.TrackAdOffer(rejectedId, { scene = "deb_cap" })
    assert(ok129 == false and tostring(err129):find("too many pending", 1, true))
    timed.Flush()
    local offersBeforeRetry129 = #eventsOfType("ad_offer")
    -- Immediately retry rejectedId at the exact same timestamp -> must be accepted and emitted!
    assert(timed.TrackAdOffer(rejectedId, { scene = "deb_cap" }) == true)
    timed.Flush()
    local offersAfterRetry129 = eventsOfType("ad_offer")
    assert(#offersAfterRetry129 == offersBeforeRetry129 + 1, "rejected 129th ad_offer must not be silently debounced on immediate retry")
    assert(offersAfterRetry129[#offersAfterRetry129].payload.adPlacementId == rejectedId)

    -- Hot-path debounce check happens BEFORE preparePayload/cjson.encode (0 JSON encodes on debounced frames)
    now = now + 5000
    assert(timed.TrackAdOffer(id, { scene = "hot_debounce", extra = { a = 1, b = 2 } }) == true)
    local encodeCalls = 0
    local origEncode = cjson.encode
    cjson.encode = function(...)
        encodeCalls = encodeCalls + 1
        return origEncode(...)
    end
    local debouncedOk, debouncedErr = pcall(function()
        for _ = 1, 20 do
            now = now + 16
            assert(timed.TrackAdOffer(id, { scene = "hot_debounce", extra = { a = 1, b = 2 } }) == true)
        end
    end)
    cjson.encode = origEncode
    assert(debouncedOk, debouncedErr)
    assert(encodeCalls == 0, "debounced TrackAdOffer calls must skip preparePayload/cjson.encode, got " .. tostring(encodeCalls))

    -- P2 #2: Pending ad_offer preserves original sessionId across full-queue NewSession AND flushes before re-Init
    local offerHeldCbs = {}
    local offerHold = false
    local offerReqs = {}
    local offerTransport = {
        Request = function(req, cb)
            if req.url:find("/v1/config", 1, true) then
                cb(nil, { status = 200, body = cjson.encode({ contextId = "ctx-offer-" .. tostring(#offerReqs), configVersion = "v1", ttlSeconds = 300, experiments = {}, configFiles = {} }), headers = {} })
                return
            end
            local parsed = cjson.decode(req.body)
            offerReqs[#offerReqs + 1] = parsed
            local finish = function()
                cb(nil, { status = 200, body = cjson.encode({ ok = true, accepted = #(parsed.events or {}), rejected = 0, duplicates = 0 }), headers = {} })
            end
            if offerHold then offerHeldCbs[#offerHeldCbs + 1] = finish else finish() end
        end,
    }
    local offerSdk = dofile("lua/GameAlgo.lua")
    local offerNow = 2000000
    offerSdk.Init({
        gameKey = "ga_live_offer_owner",
        userId = "u-offer-owner",
        sessionId = "sess-offer-A",
        experimentIntegrationVersion = 1,
        transport = offerTransport,
        maxQueueSize = 10,
        maxBatchSize = 5,
        autoFetch = false,
        preloadConfigFiles = false,
        nowMs = function() return offerNow end,
        logger = function() end,
    })
    offerSdk.FetchConfig(function(e) assert(e == nil, tostring(e)) end)
    offerHold = true
    for i = 1, 9 do assert(offerSdk.TrackEvent("fill", { i = i }) == true) end
    assert(offerSdk.TrackAdOffer(id, { scene = "owner_keep" }) == true)
    assert(offerSdk.NewSession("sess-offer-B") == "sess-offer-B")
    offerHold = false
    for _, fn in ipairs(offerHeldCbs) do fn() end
    offerNow = offerNow + 10000
    offerSdk.Update()
    offerSdk.Flush()
    local ownerOffer = nil
    for _, req in ipairs(offerReqs) do
        for _, ev in ipairs(req.events or {}) do
            if ev.eventType == "ad_offer" and ev.payload and ev.payload.scene == "owner_keep" then
                ownerOffer = ev
            end
        end
    end
    assert(ownerOffer ~= nil, "pending ad_offer must survive full-queue NewSession")
    assert(ownerOffer.sessionId == "sess-offer-A", "ad_offer must keep original sessionId sess-offer-A, got " .. tostring(ownerOffer.sessionId))

    -- Pending ad_offer is persisted on re-Init instead of being lost
    offerNow = offerNow + 5000
    assert(offerSdk.TrackAdOffer(id2, { scene = "survive_reinit" }) == true)
    offerSdk.Init({
        gameKey = "ga_live_offer_owner",
        userId = "u-offer-owner",
        sessionId = "sess-offer-C",
        experimentIntegrationVersion = 1,
        transport = offerTransport,
        autoFetch = false,
        preloadConfigFiles = false,
        nowMs = function() return offerNow + 1000 end,
        logger = function() end,
    })
    offerSdk.FetchConfig(function(e) assert(e == nil, tostring(e)) end)
    offerSdk.Flush()
    local reinitOffer = nil
    for _, req in ipairs(offerReqs) do
        for _, ev in ipairs(req.events or {}) do
            if ev.eventType == "ad_offer" and ev.payload and ev.payload.scene == "survive_reinit" then
                reinitOffer = ev
            end
        end
    end
    assert(reinitOffer ~= nil, "pending ad_offer must be flushed and persisted before re-Init")
end

-- Pure tracking APIs for native sdk.RewardedVideoAd (TrackRewardAdClose + TrackAdFail + SetAdShowing)
do
    local pureReqs = {}
    local pureTransport = {
        Request = function(options, callback)
            if options.url:match("/v1/config$") then
                callback(nil, {
                    status = 200,
                    body = cjson.encode({
                        contextId = "ctx-pure-ad",
                        configVersion = "v1",
                        ttlSeconds = 60,
                        experiments = {},
                        configFiles = {},
                    }),
                })
            elseif options.url:match("/v1/events/batch$") then
                local body = cjson.decode(options.body)
                table.insert(pureReqs, body)
                callback(nil, { status = 200, body = cjson.encode({ accepted = #(body.events or {}), stored = #(body.events or {}) }) })
            end
        end,
    }
    local pureSdk = dofile("lua/GameAlgo.lua")
    local pureNow = 500000
    pureSdk.Init({
        gameKey = "ga_live_pure_ad_tracking",
        userId = "u-pure-ad",
        sessionId = "sess-pure-ad",
        experimentIntegrationVersion = 1,
        transport = pureTransport,
        autoFetch = false,
        preloadConfigFiles = false,
        nowMs = function() return pureNow end,
        logger = function() end,
    })
    pureSdk.FetchConfig(function(e) assert(e == nil, tostring(e)) end)

    local function pureEventsOf(eventType)
        local out = {}
        for _, req in ipairs(pureReqs) do
            for _, ev in ipairs(req.events or {}) do
                if ev.eventType == eventType then table.insert(out, ev) end
            end
        end
        return out
    end

    -- 1. Offer + SetAdShowing + sdk.RewardedVideoAd onClose (isEnded=true + extra JSON trackId)
    assert(pureSdk.TrackAdOffer(id, { scene = "revive" }) == true)
    pureSdk.SetAdShowing(true)
    assert(pureSdk.TrackRewardAdClose(id, { isEnded = true, extra = '{"trackId":"maker_trk_100"}' }, { scene = "revive" }) == true)
    -- Duplicate trackId must be ignored
    assert(pureSdk.TrackRewardAdClose(id, { isEnded = true, trackId = "maker_trk_100" }) == false)
    -- Early close (isEnded=false) still tracks ad_view with rewarded=false
    assert(pureSdk.TrackRewardAdClose(id, { isEnded = false, track_id = "maker_trk_101" }) == true)
    -- Colon syntax + legacy success=true also works
    assert(pureSdk:TrackRewardAdClose(id, { success = true, trackId = "maker_trk_102" }) == true)

    -- 2. TrackAdFail with raw error table (1004 -> no_fill), explicit reason string, and colon syntax
    assert(pureSdk.TrackAdFail(id, { errCode = 1004, errMsg = "no suitable ad" }, { scene = "shop" }) == true)
    assert(pureSdk.TrackAdFail(id, "load_failed", { errorCode = 1003, errorMessage = "network error" }) == true)
    assert(pureSdk:TrackAdFail(id, "request timed out") == true)

    pureSdk.Flush()

    local views = pureEventsOf("ad_view")
    assert(#views == 3, "expected 3 ad_view events, got " .. tostring(#views))
    assert(views[1].payload.adPlacementId == id)
    assert(views[1].payload.network == "taptap")
    assert(views[1].payload.revenue == 0)
    assert(views[1].payload.trackId == "maker_trk_100")
    assert(views[1].payload.rewarded == true)
    assert(views[2].payload.trackId == "maker_trk_101")
    assert(views[2].payload.rewarded == false)
    assert(views[3].payload.trackId == "maker_trk_102")
    assert(views[3].payload.rewarded == true)

    local offers = pureEventsOf("ad_offer")
    assert(#offers == 1 and offers[1].payload.offerCount == 1, "pending ad_offer flushed on TrackRewardAdClose")

    local fails = pureEventsOf("ad_fail")
    assert(#fails == 3, "expected 3 ad_fail events, got " .. tostring(#fails))
    assert(fails[1].payload.reason == "no_fill")
    assert(fails[1].payload.errorCode == 1004)
    assert(fails[1].payload.errorMessage == "no suitable ad")
    assert(fails[1].payload.scene == "shop")
    assert(fails[2].payload.reason == "load_failed")
    assert(fails[2].payload.errorCode == 1003)
    assert(fails[3].payload.reason == "load_timeout")
end

print("Lua registered ad placements and Maker reward ad wrapper contracts passed")
