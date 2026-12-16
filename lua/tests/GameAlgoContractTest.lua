local cjson = require("cjson")

package.path = "lua/?.lua;lua/?/init.lua;" .. package.path

local files = {}

FILE_READ = 1
FILE_WRITE = 2
fileSystem = {
    FileExists = function(_, name) return files[name] ~= nil end,
}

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
    GetMyUserId = function() return "maker-account-001" end,
}

local function readFile(path)
    local handle = assert(io.open(path, "rb"))
    local value = handle:read("*a")
    handle:close()
    return value
end

local configFixture = readFile("protocol/fixtures/config-response.json")
local configCount = 0
local eventFailuresRemaining = 0
local eventRequests = {}
local eventGuardDiagnostics = {}
local logs = {}

local transport = {}

function transport.Request(options, callback)
    if options.url:match("/v1/config$") then
        configCount = configCount + 1
        local config = cjson.decode(configFixture)
        config.contextId = configCount == 1 and "ctx-fixture-001" or "ctx-fixture-002"
        callback(nil, { status = 200, body = cjson.encode(config), headers = {} })
        return
    end
    if options.url:match("/v1/events/batch$") then
        local requestBody = cjson.decode(options.body)
        table.insert(eventRequests, requestBody)
        if eventFailuresRemaining > 0 then
            eventFailuresRemaining = eventFailuresRemaining - 1
            callback("simulated network failure", nil)
        else
            callback(nil, { status = 200, body = cjson.encode({ ok = true, accepted = #requestBody.events }), headers = {} })
        end
        return
    end
    if options.url:match("/v1/diagnostics/sdk$") then
        table.insert(eventGuardDiagnostics, cjson.decode(options.body))
        callback(nil, { status = 200, body = '{"ok":true,"accepted":1}', headers = {} })
        return
    end
    callback("unexpected request: " .. tostring(options.url), nil)
end

local GameAlgo = require("GameAlgo")

do
    local invalidVersions = { false, 0, -1, 1.5, 0 / 0, math.huge, "1", {} }
    local okMissing, errMissing = pcall(GameAlgo.Init, {
        gameKey = "ga_live_fixture_key",
        userId = "invalid-version-user",
        sessionId = "session-invalid-missing",
        transport = transport,
        autoFetch = false,
        preloadConfigFiles = false,
    })
    assert(not okMissing and tostring(errMissing):find("experimentIntegrationVersion must be a positive integer", 1, true),
        "missing experimentIntegrationVersion must fail: " .. tostring(errMissing))
    for _, invalid in ipairs(invalidVersions) do
        local okInvalid, errInvalid = pcall(GameAlgo.Init, {
            gameKey = "ga_live_fixture_key",
            userId = "invalid-version-user",
            sessionId = "session-invalid",
            experimentIntegrationVersion = invalid,
            transport = transport,
            autoFetch = false,
            preloadConfigFiles = false,
        })
        assert(not okInvalid and tostring(errInvalid):find("experimentIntegrationVersion must be a positive integer", 1, true),
            "invalid experimentIntegrationVersion (" .. tostring(invalid) .. ") must fail: " .. tostring(errInvalid))
    end
end

GameAlgo.Init({
    gameKey = "ga_live_fixture_key",
    userId = "milestone-user",
    sessionId = "session-fixture-001",
    experimentIntegrationVersion = 1,
    transport = transport,
    autoFetch = false,
    preloadConfigFiles = false,
})

local configError = nil
local config = nil
GameAlgo.FetchConfig(function(error, value)
    configError = error
    config = value
end)

assert(configError == nil, tostring(configError))
assert(config.contextId == "ctx-fixture-001")
assert(config.experiments[1].script.versionId == "sv_fixture_001")
assert(config.experiments[1].script.url == "/v1/scripts/sv_fixture_001")

local payload = {
    level = 7,
    nested = { mode = "classic", success = true },
}
assert(GameAlgo.TrackEvent("fixture_action", payload))
payload.level = 99
payload.nested.mode = "mutated"

local cycle = {}
cycle.self = cycle
local cycleAccepted, cycleError = GameAlgo.TrackEvent("cyclic", cycle)
assert(cycleAccepted == false)
assert(tostring(cycleError):find("cycle", 1, true) ~= nil)

eventFailuresRemaining = 3
for _ = 1, 3 do
    local flushError = nil
    GameAlgo.Flush(function(error) flushError = error end)
    assert(flushError == "simulated network failure")
end

local savedEventsFromFiles = require("tests.support.PersistedEvents")
local snapshot = require("tests.support.PersistedSnapshot")(files)
local persistedEvent = assert(savedEventsFromFiles(files)[1])
assert(persistedEvent.contextId == "ctx-fixture-001")
assert(persistedEvent.accountUserId == "maker-account-001")
assert(persistedEvent.payload.level == 7)
assert(persistedEvent.payload.nested.mode == "classic")

local refreshError = nil
GameAlgo.FetchConfig(function(error) refreshError = error end)
assert(refreshError == nil)
assert(eventRequests[#eventRequests].events[1].contextId == "ctx-fixture-001")

local finalFlushError = "not-called"
GameAlgo.Flush(function(error) finalFlushError = error end)
assert(finalFlushError == nil)

snapshot = require("tests.support.PersistedSnapshot")(files)
assert(#savedEventsFromFiles(files) == 0)

assert(GameAlgo.TrackMilestone("new_user", "完成引导", {
    milestoneType = "ignored",
    milestonePoint = "ignored",
    elapsedSinceRegistrationMs = 999999,
}))
local duplicateMilestone, duplicateMilestoneError = GameAlgo.TrackMilestone("new_user", "完成引导")
assert(duplicateMilestone == false)
assert(duplicateMilestoneError == "duplicate milestone")
GameAlgo.Flush(function(error) assert(error == nil, tostring(error)) end)
local milestoneEvents = eventRequests[#eventRequests].events
assert(#milestoneEvents == 1)
assert(milestoneEvents[1].eventType == "milestone")
assert(milestoneEvents[1].payload.milestoneType == "new_user")
assert(milestoneEvents[1].payload.milestonePoint == "完成引导")
assert(type(milestoneEvents[1].payload.elapsedSinceRegistrationMs) == "number")
assert(milestoneEvents[1].payload.elapsedSinceRegistrationMs ~= 999999)
snapshot = require("tests.support.PersistedSnapshot")(files)
local persistedMilestones = nil
for key, value in pairs(snapshot.data) do
    if key:match(":milestones$") then persistedMilestones = value end
end
assert(type(persistedMilestones) == "string" and persistedMilestones ~= "")

assert(GameAlgo.TrackEvent("bound_session_one", { sequence = 1 }))
local sessionTwo = GameAlgo.NewSession("session-fixture-002")
assert(sessionTwo == "session-fixture-002")
assert(GameAlgo.TrackEvent("new_session_unbound", { sequence = 2 }))
GameAlgo.Flush(function(error) finalFlushError = error end)
assert(finalFlushError == nil)
local previousSessionEvents = eventRequests[#eventRequests - 1].events
local currentSessionEvents = eventRequests[#eventRequests].events
assert(#previousSessionEvents == 2)
assert(#currentSessionEvents == 1)
assert(previousSessionEvents[1].eventType == "_bound_session_one")
assert(previousSessionEvents[1].contextId == "ctx-fixture-002")
assert(previousSessionEvents[1].sessionId == "session-fixture-001")
assert(previousSessionEvents[2].eventType == "session_end")
assert(previousSessionEvents[2].sessionId == "session-fixture-001")
assert(previousSessionEvents[2].contextId == "ctx-fixture-002")
assert(previousSessionEvents[2].payload.reason == "new_session")
assert(currentSessionEvents[1].eventType == "_new_session_unbound")
assert(currentSessionEvents[1].contextId == "ctx-fixture-002")
assert(currentSessionEvents[1].sessionId == "session-fixture-002")

for _ = 1, 1000 do assert(GameAlgo.TrackEvent("frame_sample", {})) end
local quotaAccepted, quotaError = GameAlgo.TrackEvent("frame_sample", {})
assert(quotaAccepted == false)
assert(tostring(quotaError):find("context_event_type", 1, true) ~= nil)
assert(GameAlgo.TrackEvent("frame_sample", {}) == false)
assert(#eventGuardDiagnostics == 1)
assert(eventGuardDiagnostics[1].stage == "event_guard")
assert(eventGuardDiagnostics[1].reasonDetail:find("eventType=_frame_sample;scope=context_event_type;limit=1000", 1, true) ~= nil)

local contextQuotaDiagnostics = {}
local quotaConfig = cjson.decode(configFixture)
quotaConfig.contextId = "ctx-quota"
quotaConfig.eventQuota = {
    mode = "enforce",
    policyVersion = 4,
    ordinaryEventLimit = 2,
    quotaDate = "2026-10-15",
    resetAt = "2026-10-16T00:00:00.000Z",
    exemptEventTypes = { "purchase", "ad_view" },
}
local quotaTransport = {}
function quotaTransport.Request(options, callback)
    if options.url:match("/v1/config$") then
        callback(nil, { status = 200, body = cjson.encode(quotaConfig), headers = {} })
        return
    end
    if options.url:match("/v1/diagnostics/sdk$") then
        table.insert(contextQuotaDiagnostics, cjson.decode(options.body))
        callback(nil, { status = 200, body = '{"ok":true,"accepted":1}', headers = {} })
        return
    end
    callback("unexpected request: " .. tostring(options.url), nil)
end
GameAlgo.Init({
    gameKey = "ga_live_fixture_key",
    userId = "quota-user",
    sessionId = "session-quota",
    experimentIntegrationVersion = 1,
    transport = quotaTransport,
    autoFetch = false,
    preloadConfigFiles = false,
})
GameAlgo.FetchConfig(function(error) assert(error == nil, tostring(error)) end)
assert(GameAlgo.TrackLevelStart({}))
assert(GameAlgo.TrackLevelEnd({}))
local contextQuotaAccepted, contextQuotaError = GameAlgo.TrackEvent("overflow", {})
assert(contextQuotaAccepted == false)
assert(tostring(contextQuotaError):find("context event quota exceeded", 1, true) ~= nil)
assert(GameAlgo.TrackEvent("overflow", {}) == false)
assert(GameAlgo.TrackPurchase("sku", 1, "USD", {}))
assert(GameAlgo.TrackAdPlacement("gap_0123456789abcdef0123456789abcdef", 1, {}))
assert(#contextQuotaDiagnostics == 1)
assert(contextQuotaDiagnostics[1].reasonCode == "context_event_quota_exceeded")
assert(contextQuotaDiagnostics[1].reasonDetail:find("limit=2;observed=3;policyVersion=4", 1, true) ~= nil)

local preloadConfig = cjson.decode(configFixture)
preloadConfig.contextId = "ctx-preload"
preloadConfig.configFiles = {}
preloadConfig.experiments[1].script.name = "wrong.js"
preloadConfig.experiments[1].script.contentType = "text/plain; charset=utf-8"
local preloadTransport = {}
function preloadTransport.Request(options, callback)
    if options.url:match("/v1/config$") then
        callback(nil, { status = 200, body = cjson.encode(preloadConfig), headers = {} })
        return
    end
    if options.url:match("/v1/events/batch$") then
        callback(nil, { status = 200, body = '{"ok":true,"accepted":0}', headers = {} })
        return
    end
    callback("unexpected request: " .. tostring(options.url), nil)
end

GameAlgo.Init({
    gameKey = "ga_live_fixture_key",
    userId = "milestone-user",
    sessionId = "session-preload",
    experimentIntegrationVersion = 1,
    transport = preloadTransport,
    autoFetch = false,
    logger = function(message) table.insert(logs, message) end,
})
GameAlgo.FetchConfig(function(error) assert(error == nil, tostring(error)) end)
local restoredMilestone, restoredMilestoneError = GameAlgo.Track("milestone", {
    milestoneType = "new_user",
    milestonePoint = "完成引导",
})
local restoredSnapshot = GameAlgo.Snapshot()
assert(restoredMilestone == false, "expected persisted milestone dedupe, got "
    .. tostring(restoredMilestone) .. ": " .. tostring(restoredMilestoneError)
    .. ", user=" .. tostring(restoredSnapshot.userId)
    .. ", game=" .. tostring(restoredSnapshot.config and restoredSnapshot.config.gameId)
    .. ", stored=" .. tostring(persistedMilestones))
assert(restoredMilestoneError == "duplicate milestone")
local preloadFailureLogged = false
for _, message in ipairs(logs) do
    if message:find("script preload failed:", 1, true)
        and message:find("sv_fixture_001", 1, true)
        and message:find("unsupported Lua SDK script type", 1, true) then
        preloadFailureLogged = true
    end
end
assert(preloadFailureLogged, "expected script preload failure log")

local retryTasks = {}
local retryScheduler = {}
function retryScheduler:Schedule(delayMs, callback)
    local handle = { delayMs = delayMs, callback = callback }
    table.insert(retryTasks, handle)
    return handle
end
function retryScheduler:Cancel(handle)
    handle.cancelled = true
end
function retryScheduler:IsAutomatic()
    return true
end
function retryScheduler:Update()
end
function retryScheduler:Shutdown()
end

local retryConfigRequests = 0
local retryTransport = {}
function retryTransport.Request(options, callback)
    if options.url:match("/v1/config$") then
        retryConfigRequests = retryConfigRequests + 1
        if retryConfigRequests <= 2 then
            callback("temporary unavailable", { status = 503, body = "" })
        else
            local retryConfig = cjson.decode(configFixture)
            retryConfig.contextId = "ctx-after-retry"
            callback(nil, { status = 200, body = cjson.encode(retryConfig), headers = {} })
        end
        return
    end
    if options.url:match("/v1/events/batch$") then
        callback(nil, { status = 200, body = '{"ok":true,"accepted":0}', headers = {} })
        return
    end
    callback("unexpected request: " .. tostring(options.url), nil)
end

GameAlgo.Init({
    gameKey = "ga_live_fixture_key",
    sessionId = "session-config-retry",
    experimentIntegrationVersion = 1,
    transport = retryTransport,
    autoFetch = false,
    preloadConfigFiles = false,
    _scheduler = retryScheduler,
})
local retryCallbackCount = 0
local retryConfigError = "not-called"
local retryConfig = nil
GameAlgo.FetchConfig(function(error, value)
    retryCallbackCount = retryCallbackCount + 1
    retryConfigError = error
    retryConfig = value
end)
GameAlgo.FetchConfig(function(error, value)
    retryCallbackCount = retryCallbackCount + 1
    retryConfigError = error
    retryConfig = value
end)
assert(retryConfigRequests == 1)
assert(retryCallbackCount == 0)
assert(#retryTasks == 1)
assert(retryTasks[1].delayMs == 1000)
retryTasks[1].callback()
assert(retryConfigRequests == 2)
assert(retryCallbackCount == 0)
assert(#retryTasks == 2)
assert(retryTasks[2].delayMs == 2000)
retryTasks[2].callback()
assert(retryConfigRequests == 3)
assert(retryCallbackCount == 2)
assert(retryConfigError == nil)
assert(retryConfig.contextId == "ctx-after-retry")

-- Old/new status belongs to the player, not the current save slot or SDK launch.
for _, first in ipairs({true, false}) do
    local user = "old-user-contract-" .. tostring(first)
    local body
    local oldUserTransport = { Request = function(options, callback)
        body = cjson.decode(options.body)
        callback(nil, { status = 200, body = configFixture, headers = {} })
    end }
    local function initialize(value)
        GameAlgo.Init({ gameKey = "ga_live_fixture_key", userId = user, experimentIntegrationVersion = 1,
            transport = oldUserTransport, autoFetch = false, preloadConfigFiles = false,
            isOldUser = value })
        GameAlgo.FetchConfig(function(error) assert(error == nil, tostring(error)) end)
    end
    initialize(nil)
    assert(body.isOldUser == nil, "omitted flag must stay absent")
    initialize(first)
    assert(body.isOldUser == first, "explicit false must be retained")
    initialize(not first)
    assert(body.isOldUser == first, "restart must preserve first classification")
    initialize(nil)
    assert(body.isOldUser == first, "later omission must retain persisted classification")
end
assert(not pcall(GameAlgo.Init, { gameKey = "ga_live_fixture_key", isOldUser = "false" }))

File = nil
FILE_READ = nil
FILE_WRITE = nil

local initOrder = {}
lobby = {
    GetMyUserId = function()
        table.insert(initOrder, "maker_user_id")
        return "maker-account-local"
    end,
}
clientCloud = nil

local initTasks = {}
local initScheduler = {}
function initScheduler:Schedule(delayMs, callback)
    local handle = { delayMs = delayMs, callback = callback }
    table.insert(initTasks, handle)
    return handle
end
function initScheduler:Cancel(handle)
    handle.cancelled = true
end
function initScheduler:IsAutomatic()
    return true
end
function initScheduler:Update()
end
function initScheduler:Shutdown()
end

local initDiagnostics = {}
local initConfigRequests = 0
local initConfigShouldFail = true
local initTransport = {}
function initTransport.Request(options, callback)
    if options.url:match("/v1/diagnostics/init$") then
        table.insert(initDiagnostics, cjson.decode(options.body))
        callback(nil, { status = 200, body = '{"ok":true,"accepted":1}', headers = {} })
        return
    end
    if options.url:match("/v1/config$") then
        initConfigRequests = initConfigRequests + 1
        if initConfigShouldFail then
            callback("HTTP 503", { status = 503, body = "" })
        else
            local recoveredConfig = cjson.decode(configFixture)
            recoveredConfig.contextId = "ctx-after-init-recovery"
            callback(nil, { status = 200, body = cjson.encode(recoveredConfig), headers = {} })
        end
        return
    end
    if options.url:match("/v1/events/batch$") then
        callback(nil, { status = 200, body = '{"ok":true,"accepted":0}', headers = {} })
        return
    end
    callback("unexpected request: " .. tostring(options.url), nil)
end

GameAlgo.Init({
    gameKey = "ga_live_fixture_key",
    sessionId = "session-init-diagnostics",
    experimentIntegrationVersion = 1,
    transport = initTransport,
    preloadConfigFiles = false,
    _scheduler = initScheduler,
})
assert(initOrder[1] == "maker_user_id")
assert(GameAlgo.Snapshot().storage.ready)
assert(initConfigRequests == 1)
assert(#initDiagnostics == 0)
assert(#initTasks == 2)
assert(initTasks[1].delayMs == 10000)
assert(initTasks[2].delayMs == 1000)
initTasks[2].callback()
assert(initConfigRequests == 2)
assert(#initTasks == 3 and initTasks[3].delayMs == 2000)
initTasks[3].callback()
assert(initConfigRequests == 3)
assert(#initDiagnostics == 0)
assert(#initTasks == 4 and initTasks[4].delayMs == 4000)

initTasks[1].callback()
assert(#initDiagnostics == 1)
assert(initDiagnostics[1].accountUserId == "maker-account-local")
assert(initDiagnostics[1].contextId == nil)
assert(initDiagnostics[1].stage == "config")
assert(initDiagnostics[1].status == "failed")
assert(initDiagnostics[1].reasonCode == "initialization_timeout")
initTasks[1].callback()
assert(#initDiagnostics == 1)

initConfigShouldFail = false
local recoveredError = "not-called"
GameAlgo.FetchConfig(function(error) recoveredError = error end)
assert(recoveredError == "not-called")
initTasks[4].callback()
assert(recoveredError == nil)
assert(#initDiagnostics == 1)

local guardedTasks = {}
local guardedScheduler = {}
function guardedScheduler:Schedule(delayMs, callback)
    local handle = { delayMs = delayMs, callback = callback }
    table.insert(guardedTasks, handle)
    return handle
end
function guardedScheduler:Cancel(handle)
    handle.cancelled = true
end
function guardedScheduler:IsAutomatic()
    return true
end
function guardedScheduler:Update()
end
function guardedScheduler:Shutdown()
end

local guardedRequestCount = 0
local guardedFirstRequest = nil
local guardedTransport = {}
function guardedTransport.Request(options, callback)
    if options.url:match("/v1/config$") then
        guardedRequestCount = guardedRequestCount + 1
        if guardedRequestCount == 1 then
            guardedFirstRequest = { cancelled = false }
            return guardedFirstRequest
        end
        if guardedRequestCount == 2 then
            callback(nil, { status = 200, body = '{}', headers = {} })
            return nil
        end
        local guardedConfig = cjson.decode(configFixture)
        guardedConfig.contextId = "ctx-after-timeout-and-invalid-response"
        callback(nil, { status = 200, body = cjson.encode(guardedConfig), headers = {} })
        return nil
    end
    if options.url:match("/v1/events/batch$") then
        callback(nil, { status = 200, body = '{"ok":true,"accepted":0}', headers = {} })
        return nil
    end
    callback("unexpected request: " .. tostring(options.url), nil)
end
function guardedTransport.Cancel(handle)
    handle.cancelled = true
end

clientCloud = nil
GameAlgo.Init({
    gameKey = "ga_live_fixture_key",
    sessionId = "session-config-timeout-guard",
    experimentIntegrationVersion = 1,
    transport = guardedTransport,
    autoFetch = false,
    preloadConfigFiles = false,
    _scheduler = guardedScheduler,
})
local guardedCallbackCount = 0
local guardedError = "not-called"
local guardedConfig = nil
GameAlgo.FetchConfig(function(error, value)
    guardedCallbackCount = guardedCallbackCount + 1
    guardedError = error
    guardedConfig = value
end)
assert(guardedRequestCount == 1)
assert(#guardedTasks == 1 and guardedTasks[1].delayMs == 12000)
guardedTasks[1].callback()
assert(guardedFirstRequest.cancelled == true)
assert(guardedCallbackCount == 0)
assert(#guardedTasks == 2 and guardedTasks[2].delayMs == 1000)
guardedTasks[2].callback()
assert(guardedRequestCount == 2)
assert(guardedCallbackCount == 0)
assert(#guardedTasks == 3 and guardedTasks[3].delayMs == 2000)
guardedTasks[3].callback()
assert(guardedRequestCount == 3)
assert(guardedCallbackCount == 1)
assert(guardedError == nil)
assert(guardedConfig.contextId == "ctx-after-timeout-and-invalid-response")

-- Local initialization needs neither a cloud callback nor a timeout task.
local MakerAutoStorage = require("MakerAutoStorage")
local storage = assert(MakerAutoStorage.New({ scheduler = {
    Schedule = function() error("local storage must not schedule hydration") end,
} }))
local readyCount = 0
storage:OnReady(function() readyCount = readyCount + 1 end)
assert(storage:IsReady() and readyCount == 1)
assert(not storage:Diagnostics().persistentStorageAvailable)
assert(storage:SetItem("memory-value", "retained") == false)
assert(storage:GetItem("memory-value") == "retained")

-- The iPhone probe reports iOS correctly but GetOSVersion returns a Darwin
-- description. Only recognized platform names should be collected by default.
local previousNativePlatform, previousPlatform, previousOSVersion = GetNativePlatform, GetPlatform, GetOSVersion
local osVersionCalls = 0
GetOSVersion = function() osVersionCalls = osVersionCalls + 1; return "macOS/Mac OS X Unknown (Darwin kernel 25.5.0)" end
local deviceCases = {
    { native = "iOS", platform = "Android", expected = "ios" },
    { native = "macOS", expected = "macos" },
    { native = "Windows", expected = "windows" },
    { native = "Linux", expected = "linux" },
    { native = "HarmonyOS", expected = "harmonyos" },
    { native = "Web", platform = "iOS", expected = "ios" },
    { throws = true, platform = "Android", expected = "android" },
    { native = "unknown", platform = "Web" },
    { native = "iOS", expected = "manual", device = { os = "manual", osVersion = "26.5", custom = "kept" } },
}
for index, case in ipairs(deviceCases) do
    GetNativePlatform = function() if case.throws then error("native API unavailable") end; return case.native end
    GetPlatform = function() return case.platform end
    local deviceOptions = case.device or { custom = "kept" }
    local request
    local deviceTransport = { Request = function(options, callback)
        assert(options.url:match("/v1/config$"), options.url)
        request = cjson.decode(options.body)
        callback(nil, {status = 200, body = configFixture, headers = {}})
    end }
    GameAlgo.Init({
        gameKey = "ga_live_fixture_key", userId = "device-user-" .. index,
        sessionId = "device-session-" .. index, experimentIntegrationVersion = 1, device = deviceOptions,
        transport = deviceTransport, autoFetch = false, preloadConfigFiles = false,
    })
    GameAlgo.FetchConfig(function(error) assert(error == nil, tostring(error)) end)
    assert(request and request.platform == "maker")
    assert(request.device.os == case.expected, "unexpected OS in device case " .. index)
    assert(request.device.custom == "kept")
    assert(request.device.osVersion == deviceOptions.osVersion)
    assert(deviceOptions.os == (case.device and "manual" or nil), "caller device table was mutated")
    if index == 1 then
        GetNativePlatform = function() return "Android" end
        GameAlgo.FetchConfig(function(error) assert(error == nil, tostring(error)) end)
        assert(request.device.os == "android", "refresh must read the current native platform")
    end
end
assert(osVersionCalls == 0, "the unreliable Maker version API must not be called")
GetNativePlatform, GetPlatform, GetOSVersion = previousNativePlatform, previousPlatform, previousOSVersion

local schedulerNowMs = 1000
local schedulerUpdateHandler = nil
local schedulerUnsubscribed = false
Node = function()
    return {
        CreateScriptObject = function(_, className)
            assert(className == "LuaScriptObject")
            return {
                SubscribeToEvent = function(_, eventName, callback)
                    assert(eventName == "Update")
                    schedulerUpdateHandler = callback
                end,
                UnsubscribeFromAllEvents = function()
                    schedulerUnsubscribed = true
                end,
            }
        end,
    }
end

local makerScheduler = MakerAutoStorage.NewScheduler({
    nowMs = function() return schedulerNowMs end,
})
assert(makerScheduler:IsAutomatic() == true)
local scheduledCallbackCount = 0
makerScheduler:Schedule(1000, function()
    scheduledCallbackCount = scheduledCallbackCount + 1
end)
schedulerNowMs = 1999
schedulerUpdateHandler()
assert(scheduledCallbackCount == 0)
schedulerNowMs = 2000
schedulerUpdateHandler()
assert(scheduledCallbackCount == 1)
makerScheduler:Shutdown()
assert(schedulerUnsubscribed == true)


-- Ensure GameAlgo.lua keeps top-level local variable headroom well below Lua's 200-local limit
-- so Maker/UrhoX module loaders or future hotfixes never hit "too many local variables".
do
    local sourceHandle = assert(io.open("lua/GameAlgo.lua", "rb"))
    local source = sourceHandle:read("*a")
    sourceHandle:close()
    local pad = {}
    for i = 1, 15 do pad[i] = "local _loader_pad_" .. tostring(i) .. " = " .. tostring(i) end
    local loader = loadstring or load
    local compiled, compileErr = loader(table.concat(pad, "\n") .. "\n" .. source, "@wrapped_GameAlgo.lua")
    assert(compiled ~= nil, "GameAlgo.lua must retain >= 15 top-level local slots of headroom: " .. tostring(compileErr))
end

print("Lua SDK contract tests passed")
