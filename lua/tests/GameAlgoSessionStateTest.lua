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
    equal(recovered.payload.playerPhase, "monetization")
    equal(recovered.payload.pageTrail[1], "home")
    equal(recovered.payload.pageTrail[2], "ad_revive")
    equal(recovered.payload.customState.hp, 12)
    equal(recovered.payload.customState.revived, false)
    equal(recovered.payload.sessionCounters.levelsStarted, 1)
end

print("Lua session state tests passed")
