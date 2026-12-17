local cjson = require("cjson")

package.path = "lua/?.lua;lua/?/init.lua;" .. package.path

local files = {}
FILE_READ = 1
FILE_WRITE = 2

function File(name, mode)
    local readable = mode == FILE_READ and files[name] ~= nil
    local writable = mode == FILE_WRITE
    local buffer = files[name] or ""
    return {
        IsOpen = function() return readable or writable end,
        ReadString = function() return buffer end,
        WriteString = function(_, value)
            buffer = value
            files[name] = value
        end,
        Flush = function() files[name] = buffer end,
        Close = function() end,
    }
end

lobby = {
    GetMyUserId = function() return "lua-session-state-user" end,
}

local subscribedHandlers = {}
function Node()
    return {
        CreateScriptObject = function(_, className)
            assert(className == "LuaScriptObject")
            return {
                SubscribeToEvent = function(_, eventName, handler)
                    subscribedHandlers[eventName] = handler
                end,
            }
        end,
    }
end

local function tickForeground(seconds)
    local handler = subscribedHandlers["Update"]
    assert(handler ~= nil, "expected Update handler")
    handler(nil, "Update", {
        GetFloat = function(_, key)
            if key == "TimeStep" then return seconds end
            return 0
        end,
    })
end

local function triggerBackground()
    local handler = subscribedHandlers["AppWillEnterBackground"]
    assert(handler ~= nil, "expected AppWillEnterBackground handler")
    handler(nil, "AppWillEnterBackground", {})
end

local function triggerForeground()
    local handler = subscribedHandlers["AppWillEnterForeground"]
    assert(handler ~= nil, "expected AppWillEnterForeground handler")
    handler(nil, "AppWillEnterForeground", {})
end

local function equal(actual, expected, message)
    assert(actual == expected, (message or "values differ")
        .. ": expected=" .. tostring(expected) .. ", actual=" .. tostring(actual))
end

local function makeSdk(uploaded, options)
    options = options or {}
    local currentTime = options.startTime or 1000
    local transport = {}
    function transport.Request(request, callback)
        if request.url:match("/v1/config$") then
            callback(nil, {
                status = 200,
                body = cjson.encode({
                    contextId = options.contextId or "ctx-lua-state",
                    gameId = "game-lua-state",
                    configVersion = "1",
                    experiments = {},
                    configFiles = {},
                }),
                headers = {},
            })
            return nil
        end
        local batch = cjson.decode(request.body).events
        for _, event in ipairs(batch) do
            table.insert(uploaded, event)
        end
        callback(nil, {
            status = 200,
            body = cjson.encode({ ok = true, accepted = #batch }),
            headers = {},
        })
        return nil
    end
    function transport.Cancel() return true end
    function transport.Update() end

    local sdk = dofile("lua/GameAlgo.lua")
    sdk.Init({
        gameKey = options.gameKey or "ga_live_lua_session_state",
        userId = options.userId or "u-lua-state",
        sessionId = options.sessionId or "s-lua-1",
        experimentIntegrationVersion = 1,
        transport = transport,
        autoFetch = false,
        preloadConfigFiles = false,
        flushIntervalMs = 5000,
        nowMs = function() return currentTime end,
        logger = function() end,
    })
    if not options.skipConfig then
        sdk.FetchConfig(function(err) assert(err == nil, tostring(err)) end)
    end
    return sdk, function(ms) currentTime = currentTime + ms end
end

local function findLastSessionEnd(events, sessionId)
    for i = #events, 1, -1 do
        local e = events[i]
        if e.eventType == "session_end" and (sessionId == nil or e.sessionId == sessionId) then
            return e
        end
    end
    return nil
end

-- 1. SetPage, playerPhase, currentPageDurationMs (foreground via Update), pageTrail dedup & max 5
do
    files = {}
    subscribedHandlers = {}
    local uploaded = {}
    local sdk, advanceTime = makeSdk(uploaded)

    sdk.SetPage("  loading  ", { phase = "loading" })
    tickForeground(0.5)
    sdk.SetPage("home", "lobby")
    tickForeground(1.0)
    -- Repeat same page keeps dwell duration and updates phase
    sdk.SetPage("home", { phase = "onboarding" })
    tickForeground(0.5)
    -- Switch without phase clears stale phase
    sdk.SetPage("shop")
    tickForeground(0.2)
    sdk.SetPage("battle", { phase = "gameplay" })
    tickForeground(0.8)
    -- Call SetPage BEFORE showing ad -> background snapshot attributes to ad_revive
    sdk.SetPage("ad_revive", { phase = "monetization" })
    tickForeground(0.4)
    triggerBackground()
    local bgEnd = findLastSessionEnd(uploaded, "s-lua-1")
    assert(bgEnd ~= nil, "expected background session_end snapshot")
    equal(bgEnd.payload.currentPage, "ad_revive")
    equal(bgEnd.payload.playerPhase, "monetization")
    equal(bgEnd.payload.currentPageDurationMs, 400)

    sdk.SetPage("settlement", { phase = "settlement" })
    tickForeground(0.6)
    advanceTime(5000)

    sdk.TrackSessionEnd()
    sdk.Flush()

    local endEvent = findLastSessionEnd(uploaded, "s-lua-1")
    assert(endEvent ~= nil, "expected session_end")
    equal(endEvent.payload.currentPage, "settlement")
    equal(endEvent.payload.playerPhase, "settlement")
    equal(endEvent.payload.currentPageDurationMs, 600)
    equal(#endEvent.payload.pageTrail, 5)
    equal(endEvent.payload.pageTrail[1], "home")
    equal(endEvent.payload.pageTrail[2], "shop")
    equal(endEvent.payload.pageTrail[3], "battle")
    equal(endEvent.payload.pageTrail[4], "ad_revive")
    equal(endEvent.payload.pageTrail[5], "settlement")
end

-- 2. SetSessionState, ClearSessionState, scalar validation, 16-key and 1024-byte caps
do
    files = {}
    local uploaded = {}
    local sdk = makeSdk(uploaded)

    sdk.SetSessionState({
        gold = 350,
        is_vip = true,
        mode = "hard",
        longStr = string.rep("x", 80),
        nested = { bad = 1 },
        ["1bad"] = "no",
        ["bad-key"] = "no",
    })
    sdk.TrackSessionEnd()
    sdk.Flush()

    local first = findLastSessionEnd(uploaded, "s-lua-1")
    equal(first.payload.customState.gold, 350)
    equal(first.payload.customState.is_vip, true)
    equal(first.payload.customState.mode, "hard")
    equal(#first.payload.customState.longStr, 64)
    equal(first.payload.customState.nested, nil)
    equal(first.payload.customState["1bad"], nil)

    sdk.NewSession("s-lua-2")
    local patch = {}
    for i = 1, 16 do patch["k" .. i] = i end
    sdk.SetSessionState(patch)
    sdk.SetSessionState({ k17 = 17, k18 = 18 })
    sdk.SetSessionState({ k1 = cjson.null, k17 = 17 })
    sdk.ClearSessionState({ "k2" })
    sdk.TrackSessionEnd()
    sdk.Flush()

    local second = findLastSessionEnd(uploaded, "s-lua-2")
    local count = 0
    for _ in pairs(second.payload.customState) do count = count + 1 end
    equal(count, 15)
    equal(second.payload.customState.k1, nil)
    equal(second.payload.customState.k2, nil)
    equal(second.payload.customState.k17, 17)
    equal(second.payload.customState.k18, nil)

    sdk.NewSession("s-lua-3")
    local heavy = {}
    for i = 1, 16 do heavy["p_" .. i] = string.rep("中", 30) end
    sdk.SetSessionState(heavy)
    sdk.TrackSessionEnd()
    sdk.Flush()
    local third = findLastSessionEnd(uploaded, "s-lua-3")
    local encoded = cjson.encode(third.payload.customState)
    assert(#encoded <= 1024, "customState exceeded 1024 bytes: " .. tostring(#encoded))
end

-- 3. Auto sessionCounters and reset across NewSession
do
    files = {}
    local uploaded = {}
    local sdk = makeSdk(uploaded)

    sdk.SetPage("battle", { phase = "gameplay" })
    sdk.SetSessionState({ score = 99 })
    sdk.TrackLevelStart({ level_attempt_id = "a1" })
    sdk.TrackLevelEnd({ level_attempt_id = "a1", result = "win" })
    sdk.TrackLevelStart({ level_attempt_id = "a2" })
    sdk.TrackLevelEnd({ level_attempt_id = "a2", result = "lose" })
    sdk.TrackAdPlacement("gap_0123456789abcdef0123456789abcdef", 0, "taptap")
    sdk.TrackPurchase("starter", 6, "CNY")
    tickForeground(1.2)

    sdk.NewSession("s-lua-next")
    tickForeground(0.5)
    sdk.TrackSessionEnd()
    sdk.Flush()

    local oldEnd = findLastSessionEnd(uploaded, "s-lua-1")
    equal(oldEnd.payload.currentPage, "battle")
    equal(oldEnd.payload.currentPageDurationMs, 1200)
    equal(oldEnd.payload.sessionCounters.levelsStarted, 2)
    equal(oldEnd.payload.sessionCounters.levelsCompleted, 1)
    equal(oldEnd.payload.sessionCounters.levelsFailed, 1)
    equal(oldEnd.payload.sessionCounters.adsViewed, 1)
    equal(oldEnd.payload.sessionCounters.purchases, 1)
    equal(oldEnd.payload.customState.score, 99)

    local newEnd = findLastSessionEnd(uploaded, "s-lua-next")
    equal(newEnd.payload.currentPage, nil)
    equal(newEnd.payload.playerPhase, nil)
    equal(newEnd.payload.pageTrail, nil)
    equal(newEnd.payload.sessionCounters, nil)
    equal(newEnd.payload.customState, nil)
end

-- 4. Crash recovery checkpoint preserves last page, phase, trail, counters, and customState
do
    files = {}
    local uploaded1 = {}
    local sdk1, advanceTime1 = makeSdk(uploaded1, { sessionId = "s-crash-1", contextId = "ctx-crash-1", startTime = 1000 })
    sdk1.SetPage("home", { phase = "lobby" })
    tickForeground(1.0)
    advanceTime1(2000)
    sdk1.SetPage("ad_revive", { phase = "monetization" })
    sdk1.SetSessionState({ hp = 12, revived = false })
    sdk1.TrackLevelStart({ level_attempt_id = "c1" })
    advanceTime1(2000)
    tickForeground(1.0)
    -- Simulate abrupt kill without TrackSessionEnd/NewSession

    local uploaded2 = {}
    local sdk2 = makeSdk(uploaded2, { sessionId = "s-crash-2", contextId = "ctx-crash-2", startTime = 50000 })
    sdk2.Flush()

    local recovered = findLastSessionEnd(uploaded2, "s-crash-1")
    assert(recovered ~= nil, "expected crash_recovery session_end")
    equal(recovered.payload.reason, "crash_recovery")
    equal(recovered.payload.currentPage, "ad_revive")
    equal(recovered.payload.previousPage, "home")
    equal(recovered.payload.playerPhase, "monetization")
    equal(recovered.payload.pageTrail[1], "home")
    equal(recovered.payload.pageTrail[2], "ad_revive")
    equal(recovered.payload.customState.hp, 12)
    equal(recovered.payload.customState.revived, false)
    equal(recovered.payload.sessionCounters.levelsStarted, 1)
    equal(recovered.payload.snapshotSeq, 1)
    equal(recovered.payload.sessionSeq, 1)
end

-- 5. previousPage, snapshotSeq, sessionSeq persistence across NewSession & cold restarts
do
    files = {}
    subscribedHandlers = {}
    local uploaded1 = {}
    local sdk1, advanceTime1 = makeSdk(uploaded1, { sessionId = "s-seq-1", contextId = "ctx-seq-1", startTime = 1000 })
    sdk1.SetPage("home", "lobby")
    tickForeground(0.5)
    triggerBackground()
    local snap1 = findLastSessionEnd(uploaded1, "s-seq-1")
    equal(snap1.payload.currentPage, "home")
    equal(snap1.payload.previousPage, nil)
    equal(snap1.payload.snapshotSeq, 1)
    equal(snap1.payload.sessionSeq, 1)

    -- Short background (< 30 min) keeps same session and advances snapshotSeq
    advanceTime1(5 * 60 * 1000)
    triggerForeground()
    equal(sdk1.Snapshot().sessionId, "s-seq-1")
    sdk1.SetPage("battle", "gameplay")
    tickForeground(0.5)
    sdk1.TrackSessionEnd()
    sdk1.Flush()
    local snap2 = findLastSessionEnd(uploaded1, "s-seq-1")
    equal(snap2.payload.currentPage, "battle")
    equal(snap2.payload.previousPage, "home")
    equal(snap2.payload.snapshotSeq, 2)
    equal(snap2.payload.sessionSeq, 1)

    -- NewSession resets snapshotSeq to 1 and increments persisted sessionSeq to 2
    sdk1.NewSession("s-seq-2")
    sdk1.TrackSessionEnd()
    sdk1.Flush()
    local snap3 = findLastSessionEnd(uploaded1, "s-seq-2")
    equal(snap3.payload.snapshotSeq, 1)
    equal(snap3.payload.sessionSeq, 2)

    -- Cold restart for same user continues sessionSeq at 3
    local uploaded2 = {}
    local sdk2 = makeSdk(uploaded2, { sessionId = "s-seq-3", contextId = "ctx-seq-3", startTime = 900000 })
    sdk2.TrackSessionEnd()
    sdk2.Flush()
    local snap4 = findLastSessionEnd(uploaded2, "s-seq-3")
    equal(snap4.payload.snapshotSeq, 1)
    equal(snap4.payload.sessionSeq, 3)
end

-- 6. Background idle >= 30 min auto-rotates session without redundant new_session end, and ignores backward clock jump
do
    files = {}
    subscribedHandlers = {}
    local uploaded = {}
    local configRequests = 0
    local currentTime = 100000
    local transport = {
        Request = function(request, callback)
            if request.url:match("/v1/config$") then
                configRequests = configRequests + 1
                callback(nil, {
                    status = 200,
                    body = cjson.encode({
                        contextId = "ctx-idle-" .. tostring(configRequests),
                        gameId = "game-idle",
                        configVersion = "1",
                        experiments = {},
                        configFiles = {},
                    }),
                    headers = {},
                })
                return nil
            end
            local batch = cjson.decode(request.body).events
            for _, event in ipairs(batch) do table.insert(uploaded, event) end
            callback(nil, { status = 200, body = cjson.encode({ ok = true, accepted = #batch }), headers = {} })
            return nil
        end,
        Cancel = function() return true end,
        Update = function() end,
    }
    local sdk = dofile("lua/GameAlgo.lua")
    sdk.Init({
        gameKey = "ga_live_lua_idle",
        userId = "u-lua-idle",
        sessionId = "s-idle-1",
        experimentIntegrationVersion = 1,
        transport = transport,
        autoFetch = false,
        preloadConfigFiles = false,
        flushIntervalMs = 5000,
        nowMs = function() return currentTime end,
        logger = function() end,
    })
    sdk.FetchConfig(function(err) assert(err == nil, tostring(err)) end)
    equal(configRequests, 1)

    -- Backward clock jump in background must NOT rotate
    triggerBackground()
    currentTime = currentTime - 60000
    triggerForeground()
    equal(sdk.Snapshot().sessionId, "s-idle-1")
    equal(configRequests, 1)

    -- Background >= 30 min rotates on foreground without emitting redundant new_session end
    local endsBefore = 0
    for _, e in ipairs(uploaded) do
        if e.eventType == "session_end" and e.sessionId == "s-idle-1" then endsBefore = endsBefore + 1 end
    end
    triggerBackground()
    currentTime = currentTime + (30 * 60 * 1000)
    triggerForeground()
    local nextSession = sdk.Snapshot().sessionId
    assert(nextSession ~= "s-idle-1", "expected auto-rotated sessionId after 30 min background idle")
    equal(configRequests, 2, "auto-rotation fetches a fresh config context")

    -- Verify no redundant reason=new_session end was emitted for s-idle-1
    local oldEndsAfter = 0
    for _, e in ipairs(uploaded) do
        if e.eventType == "session_end" and e.sessionId == "s-idle-1" then
            oldEndsAfter = oldEndsAfter + 1
            assert(e.payload.reason ~= "new_session", "must not emit redundant new_session end after background snapshot")
        end
    end
    equal(oldEndsAfter, endsBefore + 1, "only the background snapshot was emitted for s-idle-1")

    -- New session carries sessionSeq = 2 and snapshotSeq = 1
    sdk.TrackSessionEnd()
    sdk.Flush()
    local newEnd = findLastSessionEnd(uploaded, nextSession)
    assert(newEnd ~= nil, "expected session_end for auto-rotated session")
    equal(newEnd.payload.sessionSeq, 2)
    equal(newEnd.payload.snapshotSeq, 1)
end

-- 6. Session-state checkpoint writes respect exponential retry backoff when disk writes fail
do
    local savedFile = _G.File
    local writeAttempts = 0
    local failWrites = false
    local memFiles = {}
    _G.File = function(name, mode)
        local buf = memFiles[name] or ""
        return {
            IsOpen = function()
                if mode == FILE_WRITE and failWrites then
                    writeAttempts = writeAttempts + 1
                    return false
                end
                return mode == FILE_WRITE or memFiles[name] ~= nil
            end,
            ReadString = function() return buf end,
            WriteString = function(_, v) buf = v; memFiles[name] = v end,
            Flush = function() memFiles[name] = buf end,
            Close = function() end,
        }
    end
    local ok, err = pcall(function()
        local currentTime = 500000
        local transport = {
            Request = function(req, cb)
                if req.url:find("/v1/config", 1, true) then
                    cb(nil, { status = 200, body = cjson.encode({ contextId = "ctx-backoff", configVersion = "v1", ttlSeconds = 300, experiments = {}, configFiles = {} }), headers = {} })
                else
                    local b = cjson.decode(req.body)
                    cb(nil, { status = 200, body = cjson.encode({ ok = true, accepted = b.events and #b.events or 0 }), headers = {} })
                end
            end,
        }
        local sdk = dofile("lua/GameAlgo.lua")
        sdk.Init({
            gameKey = "ga_live_lua_backoff",
            userId = "u-backoff",
            sessionId = "s-backoff",
            experimentIntegrationVersion = 1,
            transport = transport,
            autoFetch = false,
            preloadConfigFiles = false,
            flushIntervalMs = 60000,
            nowMs = function() return currentTime end,
            logger = function() end,
        })
        sdk.FetchConfig(function(e) assert(e == nil, tostring(e)) end)
        failWrites = true
        -- First failure on SetPage triggers 2s backoff (2000ms)
        sdk.SetPage("关卡1", { phase = "gameplay" })
        local attemptsAfterFirst = writeAttempts
        assert(attemptsAfterFirst >= 1, "first dirty SetPage must attempt checkpoint write")
        -- Second failure at +2.1s triggers 4s backoff (4000ms)
        currentTime = currentTime + 2100
        tickForeground(2.1)
        local attemptsAfterSecond = writeAttempts
        assert(attemptsAfterSecond > attemptsAfterFirst, "must retry once after 2s backoff")
        -- Within 4s backoff (+1.6s and +3.2s, both > 1.5s throttle), Update and SetPage MUST NOT bypass backoff
        currentTime = currentTime + 1600
        tickForeground(1.6)
        sdk.SetPage("关卡2", { phase = "gameplay" })
        currentTime = currentTime + 1600
        tickForeground(1.6)
        equal(writeAttempts, attemptsAfterSecond, "must not bypass 4s exponential retry backoff via 1.5s session-state throttle")
        -- After 4s backoff elapses (+1.0s => 4.2s since 2nd attempt), retries once more
        currentTime = currentTime + 1000
        tickForeground(1.0)
        assert(writeAttempts > attemptsAfterSecond, "must retry once after 4s backoff elapses")
    end)
    _G.File = savedFile
    assert(ok, err)
end

-- P2 #4: Idle rotation must NOT reuse a stale earlier background snapshot when the latest background failed,
-- and a failed idle rotation (queue full) must retry automatically once queue drains.
do
    local heldCbs = {}
    local holdEvents = false
    local idleReqs = {}
    local idleTime = 1797408000000
    local idleTransport = {
        Request = function(req, cb)
            if req.url:find("/v1/config", 1, true) then
                cb(nil, {
                    status = 200,
                    body = cjson.encode({ contextId = "ctx-idle-" .. tostring(#idleReqs), configVersion = "v1", ttlSeconds = 300, experiments = {}, configFiles = {} }),
                    headers = {},
                })
                return
            end
            local parsed = cjson.decode(req.body)
            idleReqs[#idleReqs + 1] = parsed
            local finish = function()
                cb(nil, { status = 200, body = cjson.encode({ ok = true, accepted = #(parsed.events or {}), rejected = 0, duplicates = 0 }), headers = {} })
            end
            if holdEvents then heldCbs[#heldCbs + 1] = finish else finish() end
        end,
    }
    local idleSdk = dofile("lua/GameAlgo.lua")
    idleSdk.Init({
        gameKey = "ga_live_idle_retry",
        userId = "u-idle-retry",
        sessionId = "sess-idle-1",
        experimentIntegrationVersion = 1,
        transport = idleTransport,
        maxQueueSize = 10,
        maxBatchSize = 5,
        sessionIdleTimeoutMs = 30000,
        autoFetch = false,
        preloadConfigFiles = false,
        nowMs = function() return idleTime end,
        logger = function() end,
    })
    idleSdk.FetchConfig(function(e) assert(e == nil, tostring(e)) end)
    -- 1. Fill 8 ordinary slots (held in-flight) + 2 background snapshots at 2s to reach 10/10 full queue
    holdEvents = true
    for i = 1, 8 do assert(idleSdk.TrackEvent("fill_idle", { i = i }) == true) end
    tickForeground(2)
    idleTime = idleTime + 2000
    triggerBackground() -- slot 9 (2s snapshot succeeds)
    idleTime = idleTime + 500
    idleSdk.Update() -- brief foreground return (< 30s)
    triggerBackground() -- slot 10 (queue is now 10/10 full!)
    -- 2. Return to foreground and play 10 more seconds (total 12s), then enter background while 10/10 full -> FAILS!
    idleTime = idleTime + 500
    tickForeground(10)
    idleTime = idleTime + 10000
    triggerBackground()
    -- 3. Stay in background past 30s idle timeout, then return to foreground while queue is STILL full
    idleTime = idleTime + 35000
    idleSdk.Update()
    equal(idleSdk.Snapshot().sessionId, "sess-idle-1", "idle rotation must defer while queue is completely full")
    -- 4. Drain in-flight batch and advance past retry backoff -> idle rotation retries automatically and emits fresh 12s session_end!
    holdEvents = false
    for _, fn in ipairs(heldCbs) do fn() end
    idleTime = idleTime + 6000
    idleSdk.Update()
    idleSdk.Flush()
    assert(idleSdk.Snapshot().sessionId ~= "sess-idle-1", "idle rotation must succeed automatically on retry after queue drains")
    local maxDurForSess1 = 0
    for _, req in ipairs(idleReqs) do
        for _, ev in ipairs(req.events or {}) do
            if ev.eventType == "session_end" and ev.sessionId == "sess-idle-1" then
                local dur = ev.payload and ev.payload.sessionDurationMs or 0
                if dur > maxDurForSess1 then maxDurForSess1 = dur end
            end
        end
    end
    assert(maxDurForSess1 >= 12000, "idle rotation must emit fresh >=12000ms session_end instead of reusing stale 2s snapshot, got " .. tostring(maxDurForSess1))
end

print("Lua session state tests passed")
