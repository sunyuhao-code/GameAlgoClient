---@meta
--- ============================================================
--- GameAlgo.lua — TapTap mini-game Lua SDK business layer
--- ============================================================
--- Responsibilities: read experiments/configuration and queue/report events.
--- Network requests go directly to the GameAlgo HTTP API.
---
--- Design constraints:
--- - Sends the Client Game Key in the X-GameAlgo-Key header.
--- - Initialization does not block gameplay; local defaults remain on remote failure.
--- - Downloads Lua experiments by immutable versionId, verifies them, and runs them in a restricted environment.
--- ============================================================

local cjson = require("cjson")

local moduleName = ...

local function localSdkModuleName(name)
    if type(moduleName) == "string" then
        local prefix, separator = moduleName:match("^(.*)([./])[^./]+$")
        if prefix and prefix ~= "" then return prefix .. separator .. name end
    end
    return "sdk." .. name
end

local function requireSdkModule(name)
    local localName = localSdkModuleName(name)
    local ok, value = pcall(require, localName)
    if ok then return value end
    local makerName = "sdk." .. name
    if localName ~= makerName then
        ok, value = pcall(require, makerName)
        if ok then return value end
    end
    return require(name)
end

local HttpTransport = requireSdkModule("HttpTransport")
local LuaScriptRuntime = requireSdkModule("LuaScriptRuntime")
local Sha256 = requireSdkModule("Sha256")
local DDA = requireSdkModule("DDA")
local MakerAutoStorage = requireSdkModule("MakerAutoStorage")

local GameAlgo = {}
local unpackArgs = table.unpack or unpack

local SDK_VERSION = "2.10.0-lua"
local CONST = {
    DEFAULT_BASE_URL = "https://game-algo-sdk.dictapis.cn",
    DEFAULT_FLUSH_INTERVAL_MS = 5000,
    DEFAULT_FLUSH_TIMEOUT_MS = 15000,
    MAX_HTTP_BATCH_SIZE = 100,
    DEFAULT_MAX_QUEUE_SIZE = 500,
    MAX_CRITICAL_QUEUE_RESERVE = 8,
    MAX_AD_PRIORITY_BATCH_SIZE = 20,
    DEFAULT_MAX_PENDING_FLUSH_CALLBACKS = 1000,
    QUEUE_PERSIST_INTERVAL_MS = 5000,
    QUEUE_PERSIST_EVENT_COUNT = 100,
    CONFIG_FETCH_RETRY_BASE_MS = 1000,
    CONFIG_FETCH_RETRY_MAX_MS = 30000,
    CONFIG_FETCH_TIMEOUT_MS = 12000,
    INIT_WATCHDOG_MS = 10000,
    SESSION_CHECKPOINT_MIN_FOREGROUND_MS = 5000,
    SESSION_CHECKPOINT_INTERVAL_MS = 15000,
    SESSION_STATE_CHECKPOINT_THROTTLE_MS = 1500,
    SESSION_CHECKPOINT_RETRY_BASE_MS = 2000,
    SESSION_CHECKPOINT_RETRY_MAX_MS = 30000,
    SESSION_HEARTBEAT_INITIAL_MS = 30000,
    SESSION_HEARTBEAT_INTERVAL_MS = 120000,
    DEFAULT_SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000,
    MAX_PAGE_ID_LENGTH = 64,
    MAX_PAGE_TRAIL_LENGTH = 5,
    MAX_CUSTOM_STATE_KEYS = 16,
    MAX_CUSTOM_STATE_STRING_LENGTH = 64,
    MAX_CUSTOM_STATE_BYTES = 1024,
    PLAYER_PHASES = {
        loading = true,
        onboarding = true,
        lobby = true,
        gameplay = true,
        settlement = true,
        monetization = true,
        paused = true,
    },
    TAPDB_CONTEXT_LINK_EVENT = "gamealgo_context_link",
    TAPDB_CONTEXT_LINK_DISCOVERY_INTERVAL_MS = 500,
    TAPDB_CONTEXT_LINK_DISCOVERY_WINDOW_MS = 10000,
    QUOTA_EXEMPT_EVENT_TYPES = {
        purchase = true,
        ad_view = true,
        session_end = true,
        ad_offer = true,
        ad_fail = true,
        currency_summary = true,
    },
}
local STANDARD_EVENT_TYPES = {
    _sdk_perf_environment=true, _sdk_perf_window=true, _sdk_perf_loading=true, _sdk_perf_fault=true,
    session_end = true, level_start = true, level_end = true,
    ad_view = true, ad_offer = true, ad_fail = true, purchase = true, milestone = true,
    currency_summary = true,
    experiment_exposure = true, experiment_execution = true,
}
local adFunnel_ = {
    DEBOUNCE_MS = 1000,
    AGGREGATE_WINDOW_MS = 120000,
    RETRY_BACKOFF_MS = 5000,
    MAX_OFFER_COUNT = 10000,
    MAX_PENDING_OFFERS = 128,
    MAX_LAST_SEEN = 256,
    MAX_ERROR_MESSAGE_LENGTH = 256,
    economy = {
        MAX_CURRENCIES_PER_SESSION = 16,
        MAX_PERSISTED_CURRENCIES = 64,
        MAX_CURRENCY_KEY_LENGTH = 64,
        BACKGROUND_COOLDOWN_MS = 30000,
        REWARD_AD_IN_FLIGHT_CEILING_MS = 300000,
        FIRST_THRESHOLD_MS = 60000,
        SECOND_THRESHOLD_MS = 180000,
        THIRD_THRESHOLD_MS = 300000,
        STEP_THRESHOLD_MS = 300000,
    },
}

local state_ = {
    baseUrl = CONST.DEFAULT_BASE_URL,
    gameKey = nil,
    appVersion = nil,
    experimentIntegrationVersion = 0,
    platform = "maker",
    timezone = nil,
    device = {},
    isDebug = false,
    userId = nil,
    userCreatedAt = nil,
    userCreatedLocalAt = nil,
    isOldUser = nil,
    initialIsOldUser = nil,
    oldUserStateUserId = nil,
    oldUserPendingWrite = false,
    accountUserId = nil,
    accountUserCreatedAt = nil,
    prefetchedMakerUserId = nil,
    sessionId = nil,
    sessionStartMs = nil,
    foregroundTimeMs = 0,
    sessionForegroundStartMs = 0,
    sessionHasEnd = false,
    sessionCheckpointForegroundMs = 0,
    sessionCheckpointWritten = false,
    sessionCheckpointEnded = false,
    sessionCheckpointFailures = 0,
    sessionCheckpointNextRetryAtMs = nil,
    sessionCoveredDurationMs = 0,
    sessionAckedEndDurationMs = 0,
    sessionAckedTerminalEnd = false,
    pendingRecoveryCheckpoint = nil,
    pendingRecoveryEventId = nil,
    pendingCheckpointReconcile = false,
    sessionHeartbeatEnabled = true,
    sessionHeartbeatEmitted = false,
    sessionHeartbeatLastForegroundMs = 0,
    sessionIdleTimeoutMs = CONST.DEFAULT_SESSION_IDLE_TIMEOUT_MS,
    sessionSnapshotSeq = 0,
    sessionSeq = 1,
    backgroundEnteredAtMs = nil,
    sessionHasBackgroundSnapshot = false,
    sessionEndEventsThisRun = {},
    currentPage = nil,
    pageEnteredForegroundMs = 0,
    playerPhase = nil,
    pageTrail = {},
    sessionCounters = {
        levelsStarted = 0,
        levelsCompleted = 0,
        levelsFailed = 0,
        adsViewed = 0,
        purchases = 0,
    },
    customState = {},
    sessionStateDirtyForCheckpoint = false,
    sessionStateLastCheckpointAtMs = 0,
    contextId = nil,
    config = nil,
    configFiles = {},
    configFileRequests = {},
    scripts = {},
    scriptRequests = {},
    ddaControllers = {},
    queue = {},
    flushableEvents = 0,
    eventQueueStorage = nil,
    flushing = false,
    activeFlush = nil,
    activeEndFlush = nil,
    activeAdFlush = nil,
    pendingEndSnapshot = nil,
    pendingAdFlush = false,
    adPriorityHandled = {},
    adOfferPending = {},
    adOfferLastSeenAtMs = {},
    adOfferOrder = 0,
    currencyDeferredSummaries = {},
    leaderboardBestCache = {},
    leaderboardSubmitSeq = 0,
    cloudBaseUrl = nil,
    cloudEtagCache = {},
    cloudEtagOrder = {},
    backgroundWillSnapshotPending = false,
    pendingIdleRotation = false,
    pendingIdleRotationNextRetryAtMs = nil,
    pendingIdleRotationSkipSnapshot = false,
    flushSequence = 0,
    lifecycleGeneration = 0,
    flushRequested = false,
    pendingFlushCallbacks = {},
    pendingFlushAccepted = 0,
    pendingFlushRejected = 0,
    maxBatchSize = CONST.MAX_HTTP_BATCH_SIZE,
    maxQueueSize = CONST.DEFAULT_MAX_QUEUE_SIZE,
    maxPendingFlushCallbacks = CONST.DEFAULT_MAX_PENDING_FLUSH_CALLBACKS,
    flushIntervalMs = CONST.DEFAULT_FLUSH_INTERVAL_MS,
    flushTimeoutMs = CONST.DEFAULT_FLUSH_TIMEOUT_MS,
    nextAutoFlushAtMs = nil,
    retryFlushAtMs = nil,
    clock = nil,
    internalUpdateSubscribed = false,
    internalUpdateNode = nil,
    internalUpdateObject = nil,
    lifecycleFlushPending = false,
    preloadConfigFiles = true,
    storage = nil,
    storageReady = false,
    initializationComplete = false,
    fetchConfigRequested = false,
    pendingFetchConfigCallbacks = {},
    configFetchCallbacks = {},
    configFetchBodies = {},
    configFetchBody = nil,
    configFetchInFlight = false,
    configFetchAttempt = 0,
    configFetchRetryHandle = nil,
    configFetchRequestHandle = nil,
    configFetchTimeoutHandle = nil,
    initWatchdogHandle = nil,
    initDiagnosticReported = false,
    tapDbContextLinkAttempted = false,
    tapDbContextLinkProperties = nil,
    tapDbContextLinkNextCheckAtMs = 0,
    tapDbContextLinkDiscoveryUntilMs = 0,
    gamealgoStandardReportingEnabled = true,
    gamealgoCustomReportingEnabled = true,
    tapdbStandardReportingEnabled = false,
    tapdbCustomReportingEnabled = false,
    directCompleted = {},
    directCompletedRing = {},
    directCompletedNext = 1,
    tapdbAttemptedKeys = {},
    tapdbAttemptedRing = {},
    tapdbAttemptedNext = 1,
    pendingFlushSkipped = 0,
    pendingFlushTapdbAttempted = 0,
    customEventCounts = {},
    ordinaryEventCounts = {},
    eventQuota = nil,
    eventGuardDiagnosticKeys = {},
    eventGuardDiagnosticCount = 0,
    reachedMilestoneKeys = {},
    pendingMilestoneKeys = {},
    currencyWindowBuckets = {},
    currencyTrackedSet = {},
    currencyTrackedCount = 0,
    currencyCapWarned = false,
    currencyBucketOrder = 0,
    currencyLifetimeTotals = {},
    currencyTotalsDirty = false,
    currencyNextScheduledFgMs = 60000,
    currencySessionFlushCount = 0,
    currencyLastBackgroundFlushAtMs = nil,
    rewardAdInFlightCount = 0,
    rewardAdInFlightSinceMs = nil,
    rewardAdInFlightGeneration = 0,
    reportedAdTrackIds = {},
    reportedAdTrackOrder = {},
    showRewardVideoAdDeprecatedLogged = false,
    pendingTracks = {},
    consecutiveFlushFailures = 0,
    queuePersistenceDirty = false,
    persistentStorageAvailable = false,
    milestoneMarkersDirty = false,
    deferredMilestoneAcks = {},
    queueEventsSincePersist = 0,
    lastQueuePersistAtMs = 0,
    logger = nil,
    transport = HttpTransport,
    scheduler = nil,
}

local function logTo(logger, message)
    local line = "[GameAlgoSDK] " .. tostring(message)
    if type(logger) == "function" then
        local ok, loggerError = pcall(logger, line)
        if not ok then
            print(line)
            print("[GameAlgoSDK] logger failed: " .. tostring(loggerError))
        end
    else
        print(line)
    end
end

local function log(message)
    logTo(state_.logger, message)
end

local function safeCallback(callback, ...)
    if type(callback) ~= "function" then return true end
    local ok, callbackError = pcall(callback, ...)
    if not ok then log("callback failed: " .. tostring(callbackError)) end
    return ok
end

local function cancelTransportRequest(transport, handle)
    if handle == nil or type(transport) ~= "table" then return end
    if type(transport.Cancel) == "function" then
        pcall(transport.Cancel, handle)
        return
    end
    local cancel = nil
    pcall(function() cancel = handle.Cancel or handle.Abort end)
    if type(cancel) == "function" then pcall(cancel, handle) end
end

local function isoNow()
    return os.date("!%Y-%m-%dT%H:%M:%SZ")
end

-- Count Gregorian calendar days directly. os.time interprets its table in the
-- host timezone and cannot unambiguously represent both sides of a DST change.
local monthStarts = { 0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334, 365 }
local function calendarSeconds(year, month, day, hour, minute, second)
    if month < 1 or month > 12 or hour > 23 or minute > 59 or second > 59 then return nil end
    local leap = year % 4 == 0 and (year % 100 ~= 0 or year % 400 == 0)
    local daysInMonth = monthStarts[month + 1] - monthStarts[month] + (leap and month == 2 and 1 or 0)
    if day < 1 or day > daysInMonth then return nil end
    local y = year - 1
    local days = 365 * y + math.floor(y / 4) - math.floor(y / 100) + math.floor(y / 400)
        - 719162 + monthStarts[month] + (leap and month > 2 and 1 or 0) + day - 1
    return ((days * 24 + hour) * 60 + minute) * 60 + second
end

local function epochMsFromIso(value)
    if type(value) ~= "string" then return nil end
    local year, month, day, hour, minute, second, suffix = value:match(
        "^(%d%d%d%d)%-(%d%d)%-(%d%d)T(%d%d):(%d%d):(%d%d)(.*)$")
    if not year then return nil end
    local timestamp = calendarSeconds(tonumber(year), tonumber(month), tonumber(day),
        tonumber(hour), tonumber(minute), tonumber(second))
    if not timestamp then return nil end
    local fraction, zone = suffix:match("^%.(%d+)(.*)$")
    zone = zone or suffix
    if zone ~= "Z" then
        local sign, h, m = zone:match("^([+-])(%d%d):?(%d%d)$")
        if not sign or tonumber(h) > 23 or tonumber(m) > 59 then return nil end
        local offset = (tonumber(h) * 60 + tonumber(m)) * 60
        timestamp = timestamp - (sign == "+" and offset or -offset)
    end
    return timestamp * 1000 + tonumber(((fraction or "") .. "000"):sub(1, 3))
end

local function localIsoNow(timestamp)
    timestamp = timestamp or os.time()
    local t = os.date("*t", timestamp)
    local localSeconds = calendarSeconds(t.year, t.month, t.day, t.hour, t.min, t.sec)
    local minutes = math.floor(math.abs(localSeconds - timestamp) / 60)
    return string.format("%04d-%02d-%02dT%02d:%02d:%02d%s%02d:%02d", t.year, t.month,
        t.day, t.hour, t.min, t.sec, localSeconds >= timestamp and "+" or "-", math.floor(minutes / 60), minutes % 60)
end

local function localIsoFromUtc(value)
    local milliseconds = epochMsFromIso(value)
    if milliseconds then return localIsoNow(math.floor(milliseconds / 1000)) end
end

local function nowMs()
    local ok, value = pcall(function()
        if Time and type(Time.GetTimeSinceEpochMs) == "function" then
            return Time:GetTimeSinceEpochMs()
        end
        if Time then
            local systemTime = tonumber(Time.systemTime)
            if systemTime then return systemTime * 1000 end
        end
        return nil
    end)
    local milliseconds = tonumber(value)
    if ok and milliseconds and milliseconds == milliseconds and milliseconds < math.huge then
        return math.floor(milliseconds)
    end
    return math.floor(os.time() * 1000)
end

local function clockMs()
    local clock = state_.clock
    if type(clock) == "function" then
        local ok, value = pcall(clock)
        value = ok and tonumber(value)
        if value and value == value and math.abs(value) < math.huge then return math.floor(value) end
    end
    return nowMs()
end

local randomIdCounter = 0
local randomIdEntropy = tostring({})

local function randomId(prefix)
    randomIdCounter = randomIdCounter + 1
    -- Do not reseed or touch the game's shared math.random state. Combine
    -- per-call and per-VM entropy instead.
    local address = tostring({}):match("0x(%x+)") or "0"
    randomIdEntropy = Sha256.hex(table.concat({
        randomIdEntropy,
        tostring(os.time()),
        tostring(os.clock()),
        tostring(randomIdCounter),
        address,
    }, ":"))
    return (prefix or "id") .. "_" .. randomIdEntropy:sub(1, 24)
end

local function trimSlash(value)
    return tostring(value or ""):gsub("/+$", "")
end

local function urlEncode(value)
    return tostring(value):gsub("([^%w%-%_%.%~])", function(char)
        return string.format("%%%02X", string.byte(char))
    end)
end

local function storageGet(key)
    local storage = state_.storage
    if not storage then return nil end
    local ok, value = pcall(function() return storage:GetItem(key) end)
    if ok then return value end
    return nil
end

local function storageSet(key, value)
    local storage = state_.storage
    if not storage then return false end
    local ok, persisted = pcall(function() return storage:SetItem(key, value) end)
    return ok and persisted ~= false
end

local cachedGameKey, cachedGameNamespace, cachedUserId, cachedUserNamespace

local function gameStorageNamespace()
    local gameKey = tostring(state_.gameKey or "anonymous")
    if cachedGameKey ~= gameKey then
        cachedGameKey = gameKey
        cachedGameNamespace = "gamealgo:v2:game:" .. Sha256.hex(gameKey)
        cachedUserNamespace = nil
    end
    return cachedGameNamespace
end

local function identityStorageKey(name)
    return gameStorageNamespace() .. ":identity:" .. tostring(name)
end

local function userStorageNamespace()
    local gameNamespace = gameStorageNamespace()
    local userId = tostring(state_.userId or "anonymous")
    if not cachedUserNamespace or cachedUserId ~= userId then
        cachedUserId = userId
        cachedUserNamespace = gameNamespace .. ":user:" .. Sha256.hex(userId)
    end
    return cachedUserNamespace
end

local function queueStorageKey()
    return userStorageNamespace() .. ":events:jsonl"
end

local function milestoneStorageKey()
    return userStorageNamespace() .. ":milestones"
end

local function sessionCheckpointStorageKey()
    return userStorageNamespace() .. ":session_checkpoint"
end

local function resolveMakerUserId()
    -- Maker exposes some globals through the Lua environment metatable, so the
    -- lookup must preserve the environment's normal index behavior.
    local okLobby, makerLobby = pcall(function() return lobby end)
    if not okLobby or makerLobby == nil then return nil end

    local okGetter, getter = pcall(function() return makerLobby.GetMyUserId end)
    if not okGetter or type(getter) ~= "function" then return nil end

    local okUserId, userId = pcall(function() return makerLobby:GetMyUserId() end)
    if not okUserId or userId == nil then return nil end

    local normalized = tostring(userId)
    if normalized == "" then return nil end
    return normalized
end

local function syncOldUserClassification()
    if not state_.storageReady or not state_.userId or state_.userId == "" then return end
    local oldUserKey = identityStorageKey("is_old_user:" .. state_.userId)
    if state_.oldUserStateUserId ~= state_.userId then
        state_.isOldUser = nil
        state_.oldUserPendingWrite = false
        state_.oldUserStateUserId = state_.userId
    end
    if state_.isOldUser ~= nil then return end
    if not state_.oldUserPendingWrite then
        local stored = storageGet(oldUserKey)
        if stored == "true" or stored == "false" then
            state_.isOldUser = stored == "true"
            return
        end
    end
    if state_.initialIsOldUser ~= nil then
        -- On hosts with persistent storage, never send an unpersisted first-time
        -- classification that could flip to the opposite value after a restart.
        -- MakerAutoStorage keeps failed SetItem values in memory, so track
        -- oldUserPendingWrite until SetItem actually commits to disk.
        if not state_.persistentStorageAvailable then
            state_.isOldUser = state_.initialIsOldUser
            state_.oldUserPendingWrite = false
        else
            state_.oldUserPendingWrite = true
            if storageSet(oldUserKey, tostring(state_.initialIsOldUser)) then
                state_.isOldUser = state_.initialIsOldUser
                state_.oldUserPendingWrite = false
            end
        end
    end
end

local function ensureIdentity(explicitUserId, explicitUserCreatedAt, explicitUserCreatedLocalAt)
    if state_.userId then return end
    local legacyUser = storageGet(identityStorageKey("user_id"))
    local globalUser = storageGet("gamealgo_user_id")
    state_.userId = explicitUserId and explicitUserId ~= "" and tostring(explicitUserId)
        or storageGet(identityStorageKey("last_user_id")) or legacyUser or globalUser or randomId("ga_user")
    local key = userStorageNamespace() .. ":registration"
    local saved = storageGet(key)
    if type(saved) ~= "table" then saved = {} end
    local utc, localTime = saved.utc, saved.localTime
    if state_.userId == legacyUser then
        utc = utc or storageGet(identityStorageKey("user_created_at"))
        localTime = localTime or storageGet(identityStorageKey("user_created_local_at"))
    end
    if state_.userId == globalUser then
        utc = utc or storageGet("gamealgo_user_created_at")
        localTime = localTime or storageGet("gamealgo_user_created_local_at")
    end
    if explicitUserCreatedAt and explicitUserCreatedAt ~= "" then
        utc, localTime = tostring(explicitUserCreatedAt), nil
    end
    if utc and utc ~= "" then
        state_.userCreatedAt = utc
        state_.userCreatedLocalAt = explicitUserCreatedLocalAt and explicitUserCreatedLocalAt ~= "" and tostring(explicitUserCreatedLocalAt)
            or localTime or localIsoFromUtc(state_.userCreatedAt) or localIsoNow()
        if saved.utc ~= state_.userCreatedAt or saved.localTime ~= state_.userCreatedLocalAt then
            storageSet(key, { utc = state_.userCreatedAt, localTime = state_.userCreatedLocalAt })
        end
    else
        state_.userCreatedAt = nil
        state_.userCreatedLocalAt = nil
    end
    storageSet(identityStorageKey("last_user_id"), state_.userId)
    syncOldUserClassification()
    local seqKey = userStorageNamespace() .. ":session_seq"
    local savedSeq = tonumber(storageGet(seqKey))
    local prevSeq = (savedSeq and savedSeq >= 1 and math.floor(savedSeq) == savedSeq) and savedSeq or 0
    state_.sessionSeq = prevSeq + 1
    storageSet(seqKey, state_.sessionSeq)
end

local function calibrateRegistrationFromServerTime(serverTime)
    if state_.userCreatedAt and state_.userCreatedAt ~= "" then return end
    if type(serverTime) ~= "string" or serverTime == "" then return end
    if not epochMsFromIso(serverTime) then return end
    state_.userCreatedAt = serverTime
    state_.userCreatedLocalAt = localIsoFromUtc(serverTime) or localIsoNow()
    storageSet(userStorageNamespace() .. ":registration", {
        utc = state_.userCreatedAt,
        localTime = state_.userCreatedLocalAt,
    })
end

local function ensureAccountIdentity(explicitAccountUserId, explicitCreatedAt)
    local accountUserId = explicitAccountUserId
    if accountUserId == nil or accountUserId == "" then accountUserId = resolveMakerUserId() end
    if accountUserId == nil or accountUserId == "" then
        state_.accountUserId = nil
        state_.accountUserCreatedAt = nil
        return
    end

    state_.accountUserId = tostring(accountUserId)
    local accountKey = identityStorageKey("account_created_at:" .. Sha256.hex(state_.accountUserId))
    state_.accountUserCreatedAt = explicitCreatedAt
        or storageGet(accountKey)
    if state_.accountUserCreatedAt and state_.accountUserCreatedAt ~= "" then
        storageSet(accountKey, state_.accountUserCreatedAt)
    end
end

local TELEMETRY_PATHS = {
    ["/v1/events/batch"] = true, ["/v1/attribution"] = true,
    ["/v1/context-identifiers"] = true, ["/v1/diagnostics/sdk"] = true,
    ["/v1/diagnostics/init"] = true,
}

-- Keep each native property below 256 bytes without splitting a UTF-8 codepoint.
local function tapdbParts(value)
    local parts, first = {}, 1
    while first <= #value do
        local last = math.min(#value, first + 239)
        while last < #value do
            local nextByte = value:byte(last + 1)
            if nextByte < 128 or nextByte >= 192 then break end
            last = last - 1
        end
        table.insert(parts, value:sub(first, last))
        first = last + 1
    end
    if #parts == 0 then parts[1] = "" end
    return parts
end

local function tapdbEnvelope(envelope, event)
    local parts = tapdbParts(cjson.encode(envelope))
    local properties = {
        gamealgo_envelope_version = "1", gamealgo_part_count = tostring(#parts),
        gamealgo_event_id = tapdbParts(tostring(event.eventId or ""))[1],
        gamealgo_event_type = tapdbParts(tostring(event.eventType or ""))[1],
        gamealgo_context_id = tapdbParts(tostring(event.contextId or ""))[1],
        gamealgo_device_id = tapdbParts(tostring(event.userId or ""))[1],
        gamealgo_session_id = tapdbParts(tostring(event.sessionId or ""))[1],
        gamealgo_is_debug = event.isDebug == true,
    }
    for index, part in ipairs(parts) do properties["gamealgo_part_" .. tostring(index - 1)] = part end
    return properties
end

local function telemetryEnabled(channel, event)
    local standard = not event or STANDARD_EVENT_TYPES[event.eventType]
    if channel == "gamealgo" then
        return (standard and state_.gamealgoStandardReportingEnabled
            or not standard and state_.gamealgoCustomReportingEnabled)
    end
    return (standard and state_.tapdbStandardReportingEnabled
        or not standard and state_.tapdbCustomReportingEnabled)
end

local function directEventKey(event)
    return tostring(event.isDebug == true) .. ":" .. tostring(event.eventId)
end

local function rememberDirectEvents(events)
    for _, event in ipairs(events) do
        local key, slot = directEventKey(event), state_.directCompletedNext
        local previous = state_.directCompletedRing[slot]
        if previous and state_.directCompleted[previous] == slot then state_.directCompleted[previous] = nil end
        state_.directCompletedRing[slot] = key
        state_.directCompleted[key] = slot
        state_.directCompletedNext = slot % math.max(1000, state_.maxQueueSize * 2) + 1
    end
end

local function forwardTapdbTelemetry(path, body)
    if not state_.tapdbStandardReportingEnabled and not state_.tapdbCustomReportingEnabled then return 0, true end
    local found, host, logEvent = pcall(function()
        local value = sdk
        if value == nil then return nil end
        return value, value.LogEvent
    end)
    local available = found and type(logEvent) == "function"
    local count, generation, allAccepted = 0, state_.lifecycleGeneration, true
    local function forward(name, key, envelope, event)
        local categoryEvent = path == "/v1/events/batch" and event or nil
        if not telemetryEnabled("tapdb", categoryEvent) then return end
        local required = not telemetryEnabled("gamealgo", categoryEvent)
        if generation ~= state_.lifecycleGeneration or not available then
            if required then allAccepted = false end
            return
        end
        local previousStatus = state_.tapdbAttemptedKeys[key]
        if previousStatus and (previousStatus.state ~= "failed" or not required) then
            if required and previousStatus.state ~= "accepted" then allAccepted = false end
            return
        end
        local encoded, properties = pcall(tapdbEnvelope, envelope, event)
        if not encoded then if required then allAccepted = false end; log("TapDB telemetry encode failed"); return end
        -- Bounded, in-memory retry guard. No per-frame scan or extra disk writes.
        local slot = state_.tapdbAttemptedNext
        local previous = state_.tapdbAttemptedRing[slot]
        if previous and state_.tapdbAttemptedKeys[previous] and state_.tapdbAttemptedKeys[previous].slot == slot then
            state_.tapdbAttemptedKeys[previous] = nil
        end
        state_.tapdbAttemptedRing[slot] = key
        local entry = { state = "pending", slot = slot }
        state_.tapdbAttemptedKeys[key] = entry
        state_.tapdbAttemptedNext = slot % math.max(1000, state_.maxQueueSize * 2) + 1
        count = count + 1
        -- Exactly the verified Maker signature, without an extra callback.
        local ok, accepted = pcall(logEvent, host, name, properties)
        if generation ~= state_.lifecycleGeneration then allAccepted = false; return end
        if ok and accepted == true then entry.state = "accepted"
        else entry.state = "failed"; if required then allAccepted = false end; log("TapDB telemetry handoff failed") end
    end
    if path == "/v1/events/batch" then
        for _, event in ipairs(body.events or {}) do
            forward("gamealgo_event", "event:" .. tostring(event.eventId),
                { schemaVersion = 1, path = path, event = event }, event)
        end
    else
        local requestId = Sha256.hex(cjson.encode({ path = path, body = body }))
        forward("gamealgo_request", "request:" .. requestId,
            { schemaVersion = 1, path = path, requestId = requestId, body = body },
            { eventId = body.diagnosticId or requestId, eventType = path, contextId = body.contextId,
                userId = body.userId, sessionId = body.sessionId, isDebug = body.isDebug })
    end
    return count, allAccepted
end

local function httpRequest(method, path, bodyTable, callback)
    callback = callback or function() end
    if method == "POST" and TELEMETRY_PATHS[path] then
        local generation = state_.lifecycleGeneration
        local originalBody, directEvents, directIndices = bodyTable or {}, nil, {}
        local direct = telemetryEnabled("gamealgo")
        if path == "/v1/events/batch" then
            directEvents = {}
            for index, event in ipairs(originalBody.events or {}) do
                if telemetryEnabled("gamealgo", event) and not state_.directCompleted[directEventKey(event)] then
                    table.insert(directEvents, event)
                    table.insert(directIndices, index - 1)
                end
            end
            direct = #directEvents > 0
        end
        local attempted, allAccepted = forwardTapdbTelemetry(path, originalBody)
        if generation ~= state_.lifecycleGeneration then
            safeCallback(callback, "SDK reinitialized during telemetry handoff", nil, { status = 0 })
            return nil
        end
        if not direct then
            if allAccepted == false then
                safeCallback(callback, "TapDB telemetry handoff failed", nil, { status = 0, localOnly = true })
                return nil
            end
            safeCallback(callback, nil, { ok = true, accepted = 0,
                skipped = path == "/v1/events/batch" and #(originalBody.events or {}) or 1,
                tapdbAttempted = attempted }, { status = 200, localOnly = true })
            return nil
        end
        if directEvents and #directEvents < #originalBody.events then
            bodyTable = {}
            for key, value in pairs(originalBody) do bodyTable[key] = value end
            bodyTable.events = directEvents
            local originalCallback = callback
            callback = function(error, result, response)
                if generation ~= state_.lifecycleGeneration then return end
                if error then safeCallback(originalCallback, error, nil, response); return end
                local accepted = type(result) == "table" and tonumber(result.accepted) or nil
                local rejected = type(result) == "table" and result.rejected or nil
                local valid = accepted and accepted >= 0 and accepted <= #directEvents and accepted % 1 == 0
                    and result.ok ~= false and response and tonumber(response.status) == 200
                if valid and accepted == 0 then
                    valid = type(rejected) == "table" and #rejected == #directEvents
                    if valid then for _, row in ipairs(rejected) do if type(row) ~= "table" then valid = false; break end end end
                end
                if not valid then safeCallback(originalCallback, "invalid telemetry batch acknowledgement", nil, response); return end
                rememberDirectEvents(directEvents)
                if not allAccepted then safeCallback(originalCallback, "TapDB telemetry handoff failed", nil, response); return end
                -- Native rejection indices refer to the filtered subset, so restore the caller's batch indices.
                if type(rejected) == "table" then
                    for _, row in ipairs(rejected) do
                        if type(row) == "table" and type(row.index) == "number" then row.index = directIndices[row.index + 1] end
                    end
                end
                result.skipped = #originalBody.events - #directEvents
                result.tapdbAttempted = attempted
                response.localOnly = true
                safeCallback(originalCallback, nil, result, response)
            end
        elseif directEvents then
            local originalCallback = callback
            callback = function(error, result, response)
                if type(result) == "table" then result.tapdbAttempted = attempted end
                safeCallback(originalCallback, error, result, response)
            end
        end
    end
    local headers = {
        ["Content-Type"] = "application/json",
    }
    if state_.gameKey and state_.gameKey ~= "" then
        headers["X-GameAlgo-Key"] = state_.gameKey
    end

    local body = ""
    if bodyTable ~= nil then
        local encodeOk, encoded = pcall(cjson.encode, bodyTable)
        if not encodeOk then
            safeCallback(callback, "request encode failed: " .. tostring(encoded), nil, nil)
            return nil
        end
        body = encoded
    end

    local settled = false
    local function complete(error, response)
        if settled then return end
        settled = true
        if error then
            safeCallback(callback, error, nil, response)
            return
        end
        local body = response and response.body or ""
        local decoded = nil
        if body ~= "" then
            local ok, value = pcall(cjson.decode, body)
            if ok then decoded = value end
        end
        safeCallback(callback, nil, decoded, response)
    end

    local requestOk, requestOrError = pcall(function()
        return state_.transport.Request({
            method = method,
            url = trimSlash(state_.baseUrl) .. path,
            headers = headers,
            body = body,
        }, complete)
    end)
    if not requestOk then
        complete("request failed: " .. tostring(requestOrError), nil)
        return nil
    end
    return requestOrError
end

local function reportInitTimeout()
    state_.initWatchdogHandle = nil
    if state_.contextId and state_.contextId ~= "" then return end
    if state_.initDiagnosticReported then return end
    state_.initDiagnosticReported = true
    httpRequest("POST", "/v1/diagnostics/init", {
        diagnosticId = randomId("ga_diag"),
        userId = state_.userId,
        accountUserId = state_.accountUserId or state_.prefetchedMakerUserId,
        sessionId = state_.sessionId,
        platform = state_.platform,
        sdkVersion = SDK_VERSION,
        appVersion = state_.appVersion,
        stage = "config",
        status = "failed",
        reasonCode = "initialization_timeout",
        reasonDetail = "context not ready after 10000ms",
        createdAt = isoNow(),
        createdLocalAt = localIsoNow(),
        isDebug = state_.isDebug,
    }, function(error)
        if error then log("init timeout diagnostic upload failed: " .. tostring(error)) end
    end)
end

local function tryTapDbContextLink()
    local properties = state_.tapDbContextLinkProperties
    if state_.tapDbContextLinkAttempted or properties == nil then return end
    state_.tapDbContextLinkNextCheckAtMs = clockMs() + CONST.TAPDB_CONTEXT_LINK_DISCOVERY_INTERVAL_MS
    local found, host, logEvent = pcall(function()
        -- Maker can expose sdk through the environment metatable.
        local value = sdk
        if value == nil then return nil end
        return value, value.LogEvent
    end)
    if not found or type(logEvent) ~= "function" then return end
    -- One best-effort native call per Init, even if the host rejects it.
    -- Set the guard before calling out so refreshes cannot duplicate the link.
    state_.tapDbContextLinkAttempted = true
    state_.tapDbContextLinkProperties = nil
    -- Keep the tested two-argument signature: older hosts reject callbacks.
    local ok, accepted = pcall(logEvent, host, CONST.TAPDB_CONTEXT_LINK_EVENT, properties)
    if not ok then
        log("TapDB context link failed: " .. tostring(accepted))
    elseif accepted == false then
        log("TapDB context link rejected")
    end
end

local function reportTapDbContextLink(config, requestBody)
    if config.tapdbContextLinkEnabled ~= true or not state_.tapdbStandardReportingEnabled then
        state_.tapDbContextLinkProperties = nil
        state_.tapDbContextLinkNextCheckAtMs = 0
        state_.tapDbContextLinkDiscoveryUntilMs = 0
        return
    end
    if state_.tapDbContextLinkAttempted then return end
    if state_.tapDbContextLinkProperties == nil then
        -- Preserve the first config request identity while the host is loading.
        state_.tapDbContextLinkProperties = {
            gamealgo_context_id = config.contextId,
            gamealgo_device_id = requestBody.userId,
            gamealgo_is_debug = requestBody.isDebug == true,
        }
    end
    state_.tapDbContextLinkDiscoveryUntilMs = clockMs() + CONST.TAPDB_CONTEXT_LINK_DISCOVERY_WINDOW_MS
    tryTapDbContextLink()
end

local function mergeCustomEventCountBucket(from, to)
    local pending = state_.customEventCounts[from]
    if not pending then return end
    local target = state_.customEventCounts[to] or { total = 0, byType = {}, distinct = 0 }
    target.total = target.total + pending.total
    for eventType, count in pairs(pending.byType) do
        if target.byType[eventType] == nil then target.distinct = target.distinct + 1 end
        target.byType[eventType] = (target.byType[eventType] or 0) + count
    end
    state_.customEventCounts[to] = target
    state_.customEventCounts[from] = nil
end

local function mergeOrdinaryEventCountBucket(from, to)
    local pending = state_.ordinaryEventCounts[from]
    if pending == nil then return end
    state_.ordinaryEventCounts[to] = (state_.ordinaryEventCounts[to] or 0) + pending
    state_.ordinaryEventCounts[from] = nil
end

local function reportEventGuardDiagnostic(eventType, scope, limit, observed, reasonCode, detailSuffix, diagnosticKey)
    local key = diagnosticKey or (tostring(state_.sessionId) .. "\0" .. tostring(eventType) .. "\0" .. tostring(scope))
    if state_.eventGuardDiagnosticKeys[key] or state_.eventGuardDiagnosticCount >= 10 then return end
    state_.eventGuardDiagnosticKeys[key] = true
    state_.eventGuardDiagnosticCount = state_.eventGuardDiagnosticCount + 1
    local safeEventType = tostring(eventType):gsub("[;\r\n]", "_"):sub(1, 96)
    httpRequest("POST", "/v1/diagnostics/sdk", {
        diagnosticId = randomId("ga_diag"),
        userId = state_.userId,
        accountUserId = state_.accountUserId or state_.prefetchedMakerUserId,
        sessionId = state_.sessionId,
        contextId = state_.contextId,
        platform = state_.platform,
        sdkVersion = SDK_VERSION,
        appVersion = state_.appVersion,
        stage = "event_guard",
        status = "degraded",
        reasonCode = reasonCode or "custom_event_quota_exceeded",
        reasonDetail = "eventType=" .. safeEventType .. ";scope=" .. scope .. ";limit=" .. tostring(limit)
            .. ";observed=" .. tostring(observed) .. (detailSuffix or "") .. ";dropped=1",
        createdAt = isoNow(),
        createdLocalAt = localIsoNow(),
        isDebug = state_.isDebug,
    }, function(error)
        if error then log("event guard diagnostic upload failed: " .. tostring(error)) end
    end)
end

local function consumeOrdinaryEventQuota(eventType, consume)
    local quota = state_.eventQuota
    if CONST.QUOTA_EXEMPT_EVENT_TYPES[eventType]
        or (quota and quota.exemptEventTypes and quota.exemptEventTypes[eventType]) then
        return true, nil
    end
    local bucketKey = state_.contextId and state_.contextId ~= ""
        and ("context:" .. state_.contextId) or ("pending:" .. tostring(state_.sessionId))
    local current = state_.ordinaryEventCounts[bucketKey] or 0
    if quota and current >= quota.ordinaryEventLimit then
        reportEventGuardDiagnostic(
            eventType,
            "context_total",
            quota.ordinaryEventLimit,
            current + 1,
            "context_event_quota_exceeded",
            ";policyVersion=" .. tostring(quota.policyVersion) .. ";quotaDate=" .. tostring(quota.quotaDate),
            bucketKey .. "\0context_event_quota"
        )
        return false, "context event quota exceeded (limit=" .. tostring(quota.ordinaryEventLimit) .. ")"
    end
    if consume ~= false then state_.ordinaryEventCounts[bucketKey] = current + 1 end
    return true, nil
end

local function normalizeEventQuota(config)
    local quota = type(config) == "table" and config.eventQuota or nil
    if type(quota) ~= "table" or quota.mode ~= "enforce" then return nil end
    local limit = tonumber(quota.ordinaryEventLimit)
    if limit == nil or limit < 0 or limit % 1 ~= 0 then
        return nil
    end
    local exempt = {}
    for eventType in pairs(CONST.QUOTA_EXEMPT_EVENT_TYPES) do exempt[eventType] = true end
    if type(quota.exemptEventTypes) == "table" then
        for _, eventType in ipairs(quota.exemptEventTypes) do
            if type(eventType) == "string" and eventType ~= "" then exempt[eventType] = true end
        end
    end
    return {
        ordinaryEventLimit = math.floor(limit),
        policyVersion = math.floor(tonumber(quota.policyVersion) or 0),
        quotaDate = tostring(quota.quotaDate or ""),
        resetAt = tostring(quota.resetAt or ""),
        exemptEventTypes = exempt,
    }
end

local function consumeCustomEventQuota(eventType)
    if STANDARD_EVENT_TYPES[eventType] then return true, nil end
    local bucketKey = state_.contextId and state_.contextId ~= ""
        and ("context:" .. state_.contextId) or ("pending:" .. tostring(state_.sessionId))
    local bucket = state_.customEventCounts[bucketKey] or { total = 0, byType = {}, distinct = 0 }
    local current = bucket.byType[eventType] or 0
    local scope, limit, observed = nil, nil, nil
    if bucket.byType[eventType] == nil and bucket.distinct >= 100 then
        scope, limit, observed = "distinct_event_types", 100, bucket.distinct + 1
    elseif current >= 1000 then
        scope, limit, observed = "context_event_type", 1000, current + 1
    elseif bucket.total >= 5000 then
        scope, limit, observed = "context_total", 5000, bucket.total + 1
    end
    if scope then
        reportEventGuardDiagnostic(eventType, scope, limit, observed)
        return false, "custom event quota exceeded (scope=" .. scope .. ", limit=" .. tostring(limit) .. ")"
    end
    if bucket.byType[eventType] == nil then bucket.distinct = bucket.distinct + 1 end
    bucket.byType[eventType] = current + 1
    bucket.total = bucket.total + 1
    state_.customEventCounts[bucketKey] = bucket
    return true, nil
end

-- Only conventional HTTPS authorities can receive the API credential. The
-- transport still enforces its normal resource URL policy for every request.
local function httpsAuthority(url)
    if type(url) ~= "string" or url:find("[%s%c\\]") then return nil end
    local authority = url:lower():match("^https://([^/?#]+)")
    if not authority then return nil end
    local host, port = authority:match("^([%w%.%-]+):(%d+)$")
    if not host then host, port = authority:match("^(%[[%x:%.]+%]):(%d+)$") end
    host = host or authority:match("^([%w%.%-]+)$") or authority:match("^(%[[%x:%.]+%])$")
    if not host then return nil end
    return host .. ":" .. (port or "443")
end

local function rawHttpRequest(method, url, callback)
    callback = callback or function() end
    local headers = {}
    local trusted = httpsAuthority(state_.baseUrl)
    if trusted and trusted == httpsAuthority(url) and state_.gameKey and state_.gameKey ~= "" then
        headers["X-GameAlgo-Key"] = state_.gameKey
    end
    local settled = false
    local function complete(error, response)
        if settled then return end
        settled = true
        safeCallback(callback, error, response)
    end
    local requestOk, requestOrError = pcall(function()
        return state_.transport.Request({
            method = method,
            url = tostring(url or ""),
            headers = headers,
            body = "",
        }, complete)
    end)
    if not requestOk then
        complete("request failed: " .. tostring(requestOrError), nil)
        return nil
    end
    return requestOrError
end

local function snapshotJsonValue(value, seen, path)
    local valueType = type(value)
    if value == nil or valueType == "string" or valueType == "boolean" then return value, nil end
    if valueType == "userdata" and value == cjson.null then return value, nil end
    if valueType == "number" then
        if value ~= value or value == math.huge or value == -math.huge then
            return nil, tostring(path) .. " contains a non-finite number"
        end
        return value, nil
    end
    if valueType ~= "table" then
        return nil, tostring(path) .. " contains unsupported " .. valueType
    end
    if seen[value] then return nil, tostring(path) .. " contains a cycle" end

    seen[value] = true
    local copy = {}
    for key, item in pairs(value) do
        local keyType = type(key)
        if keyType ~= "string" and keyType ~= "number" then
            seen[value] = nil
            return nil, tostring(path) .. " contains unsupported key type " .. keyType
        end
        if keyType == "number" and (key < 1 or key % 1 ~= 0) then
            seen[value] = nil
            return nil, tostring(path) .. " contains a non-positive or fractional array key"
        end
        local itemCopy, itemError = snapshotJsonValue(item, seen, tostring(path) .. "." .. tostring(key))
        if itemError then
            seen[value] = nil
            return nil, itemError
        end
        copy[key] = itemCopy
    end
    seen[value] = nil
    return copy, nil
end

local function normalizePayload(payload)
    if payload == nil then return {}, nil end
    if type(payload) ~= "table" then return nil, "payload must be a table" end
    return snapshotJsonValue(payload, {}, "payload")
end

local function preparePayload(payload)
    local snapshotOk, copy, snapshotError = pcall(normalizePayload, payload)
    if not snapshotOk then
        return nil, "payload snapshot failed: " .. tostring(copy)
    end
    if snapshotError then return nil, snapshotError end
    local encodeOk, encodeError = pcall(cjson.encode, copy)
    if not encodeOk then
        return nil, "payload is not JSON serializable: " .. tostring(encodeError)
    end
    return copy, nil
end

local function milestoneKey(isDebug, milestoneType, milestonePoint)
    local ok, encoded = pcall(cjson.encode, {
        isDebug and "debug" or "live",
        tostring(milestoneType),
        tostring(milestonePoint),
    })
    if ok then return encoded end
    return (isDebug and "debug" or "live") .. "\0"
        .. tostring(milestoneType) .. "\0" .. tostring(milestonePoint)
end

local function persistReachedMilestones()
    local keys = {}
    for key in pairs(state_.reachedMilestoneKeys) do table.insert(keys, key) end
    table.sort(keys)
    local ok, encoded = pcall(cjson.encode, keys)
    return ok and storageSet(milestoneStorageKey(), encoded)
end

local function restoreReachedMilestones()
    state_.reachedMilestoneKeys = {}
    local raw = storageGet(milestoneStorageKey())
    if type(raw) ~= "string" or raw == "" then return end
    local ok, decoded = pcall(cjson.decode, raw)
    if not ok or type(decoded) ~= "table" then
        storageSet(milestoneStorageKey(), "")
        return
    end
    for _, key in pairs(decoded) do
        if type(key) == "string" and key ~= "" then state_.reachedMilestoneKeys[key] = true end
    end
end

function adFunnel_.economy.isFiniteNumber(value)
    return type(value) == "number" and value == value and value > -math.huge and value < math.huge
end

function adFunnel_.economy.normalizeCurrency(currency)
    if type(currency) ~= "string" then return nil end
    local trimmed = currency:match("^%s*(.-)%s*$")
    if not trimmed or trimmed == "" or #trimmed > adFunnel_.economy.MAX_CURRENCY_KEY_LENGTH then return nil end
    return trimmed
end

function adFunnel_.economy.normalizeSource(source)
    if source == "ad" or source == "iap" then return source end
    return "gameplay"
end

function adFunnel_.economy.storageKey()
    return userStorageNamespace() .. ":currency_totals:" .. (state_.isDebug and "debug" or "live")
end

function adFunnel_.economy.nextThresholdMs(fgMs)
    if fgMs < adFunnel_.economy.FIRST_THRESHOLD_MS then return adFunnel_.economy.FIRST_THRESHOLD_MS end
    if fgMs < adFunnel_.economy.SECOND_THRESHOLD_MS then return adFunnel_.economy.SECOND_THRESHOLD_MS end
    if fgMs < adFunnel_.economy.THIRD_THRESHOLD_MS then return adFunnel_.economy.THIRD_THRESHOLD_MS end
    return (math.floor(fgMs / adFunnel_.economy.STEP_THRESHOLD_MS) + 1) * adFunnel_.economy.STEP_THRESHOLD_MS
end

function adFunnel_.economy.resetSessionState()
    state_.currencyWindowBuckets = {}
    state_.currencyTrackedSet = {}
    state_.currencyTrackedCount = 0
    state_.currencyCapWarned = false
    state_.currencyBucketOrder = 0
    state_.currencyNextScheduledFgMs = adFunnel_.economy.FIRST_THRESHOLD_MS
    state_.currencySessionFlushCount = 0
    state_.currencyLastBackgroundFlushAtMs = nil
end

function adFunnel_.economy.persistTotals()
    local payload = {}
    local count = 0
    local keys = {}
    for currency in pairs(state_.currencyLifetimeTotals) do table.insert(keys, currency) end
    table.sort(keys)
    for _, currency in ipairs(keys) do
        if count >= adFunnel_.economy.MAX_PERSISTED_CURRENCIES then break end
        local totals = state_.currencyLifetimeTotals[currency]
        if type(totals) == "table" then
            payload[currency] = {
                cumulativeSource = (adFunnel_.economy.isFiniteNumber(totals.cumulativeSource) and totals.cumulativeSource >= 0) and (totals.cumulativeSource + 0.0) or 0.0,
                cumulativeSourceAd = (adFunnel_.economy.isFiniteNumber(totals.cumulativeSourceAd) and totals.cumulativeSourceAd >= 0) and (totals.cumulativeSourceAd + 0.0) or 0.0,
                cumulativeSpent = (adFunnel_.economy.isFiniteNumber(totals.cumulativeSpent) and totals.cumulativeSpent >= 0) and (totals.cumulativeSpent + 0.0) or 0.0,
            }
            count = count + 1
        end
    end
    local ok, encoded = pcall(cjson.encode, payload)
    return ok and storageSet(adFunnel_.economy.storageKey(), encoded)
end

function adFunnel_.economy.restoreTotals()
    local preInitDeltas = state_.currencyLifetimeTotals or {}
    local merged = {}
    local raw = storageGet(adFunnel_.economy.storageKey())
    if type(raw) == "string" and raw ~= "" then
        local ok, decoded = pcall(cjson.decode, raw)
        if ok and type(decoded) == "table" then
            for currency, entry in pairs(decoded) do
                local key = adFunnel_.economy.normalizeCurrency(currency)
                if key and type(entry) == "table" then
                    merged[key] = {
                        cumulativeSource = (adFunnel_.economy.isFiniteNumber(entry.cumulativeSource) and entry.cumulativeSource >= 0) and (entry.cumulativeSource + 0.0) or 0.0,
                        cumulativeSourceAd = (adFunnel_.economy.isFiniteNumber(entry.cumulativeSourceAd) and entry.cumulativeSourceAd >= 0) and (entry.cumulativeSourceAd + 0.0) or 0.0,
                        cumulativeSpent = (adFunnel_.economy.isFiniteNumber(entry.cumulativeSpent) and entry.cumulativeSpent >= 0) and (entry.cumulativeSpent + 0.0) or 0.0,
                    }
                end
            end
        else
            storageSet(adFunnel_.economy.storageKey(), "")
        end
    end
    local hadPreInit = false
    for currency, deltaTotals in pairs(preInitDeltas) do
        local key = adFunnel_.economy.normalizeCurrency(currency)
        if key and type(deltaTotals) == "table" then
            local existing = merged[key] or { cumulativeSource = 0.0, cumulativeSourceAd = 0.0, cumulativeSpent = 0.0 }
            existing.cumulativeSource = existing.cumulativeSource + ((adFunnel_.economy.isFiniteNumber(deltaTotals.cumulativeSource) and deltaTotals.cumulativeSource >= 0) and deltaTotals.cumulativeSource or 0.0)
            existing.cumulativeSourceAd = existing.cumulativeSourceAd + ((adFunnel_.economy.isFiniteNumber(deltaTotals.cumulativeSourceAd) and deltaTotals.cumulativeSourceAd >= 0) and deltaTotals.cumulativeSourceAd or 0.0)
            existing.cumulativeSpent = existing.cumulativeSpent + ((adFunnel_.economy.isFiniteNumber(deltaTotals.cumulativeSpent) and deltaTotals.cumulativeSpent >= 0) and deltaTotals.cumulativeSpent or 0.0)
            merged[key] = existing
            hadPreInit = true
        end
    end
    state_.currencyLifetimeTotals = merged
    if hadPreInit then state_.currencyTotalsDirty = true end
end

local function eventMilestoneKey(eventType, payload, isDebug)
    if eventType == "milestone" and type(payload) == "table"
        and type(payload.milestoneType) == "string" and payload.milestoneType ~= ""
        and type(payload.milestonePoint) == "string" and payload.milestonePoint ~= "" then
        return milestoneKey(isDebug, payload.milestoneType, payload.milestonePoint)
    end
end

local function prepareMilestone(eventType, payload, occurredAtMs)
    if eventType ~= "milestone" then return payload end
    local registeredAtMs = epochMsFromIso(state_.userCreatedAt)
    payload.elapsedSinceRegistrationMs = registeredAtMs and math.max(0, math.floor(occurredAtMs - registeredAtMs)) or nil
    local key = eventMilestoneKey(eventType, payload, state_.isDebug)
    local bound = state_.contextId ~= nil and state_.contextId ~= ""
    return payload, key, bound, state_.reachedMilestoneKeys[key] or state_.pendingMilestoneKeys[key]
end

local function rememberMilestone(key, bound)
    if not key or state_.reachedMilestoneKeys[key] then return end
    if bound then
        state_.reachedMilestoneKeys[key] = true
        state_.pendingMilestoneKeys[key] = nil
        state_.milestoneMarkersDirty = true
    else
        state_.pendingMilestoneKeys[key] = true
    end
end

local function decodeJsonObject(value)
    if type(value) == "table" then return value end
    if type(value) ~= "string" then return nil end
    if not tostring(value):find("{", 1, true) then return nil end
    local ok, decoded = pcall(cjson.decode, value)
    if ok and type(decoded) == "table" then return decoded end
    return nil
end

local function nonEmptyString(value)
    if value == nil or value == "" then return nil end
    return tostring(value)
end

local function currentAssignment(key)
    local config = state_.config
    local experiments = config and config.experiments or {}
    for _, item in ipairs(experiments) do
        if item.key == key then return item end
    end
    return nil
end

local function scriptCacheKey(script)
    if type(script) ~= "table" then return nil end
    if script.versionId and script.versionId ~= "" then return "version:" .. tostring(script.versionId) end
    return nil
end

local function scriptStorageKey(script)
    local key = scriptCacheKey(script)
    return key and (gameStorageNamespace() .. ":script:" .. key) or nil
end

local function legacyScriptStorageKey(script)
    local key = scriptCacheKey(script)
    return key and ("gamealgo_lua_script_" .. key) or nil
end

local function isLuaScript(script)
    if type(script) ~= "table" then return false end
    local name = tostring(script.name or ""):lower()
    local contentType = tostring(script.contentType or ""):lower()
    return name:sub(-4) == ".lua" or contentType:find("lua", 1, true) ~= nil
end

local function cachedScript(script)
    local key = scriptCacheKey(script)
    local file = key and state_.scripts[key]
    if file and type(script.hash) == "string" and file.hash:lower() == script.hash:lower() then return file end
end

local function copyScript(file)
    if file then
        return { name = file.name, versionId = file.versionId, content = file.content,
            contentType = file.contentType, hash = file.hash }
    end
end

local function tablePath(root, path)
    local value = root
    for part in tostring(path or ""):gmatch("[^%.]+") do
        if type(value) ~= "table" then return nil end
        if value[part] == nil and part:match("^%d+$") then
            value = value[tonumber(part) + 1]
        else
            value = value[part]
        end
        if value == nil then return nil end
    end
    return value
end

local function chunkEvents()
    local batch = {}
    local remaining = {}
    for _, event in ipairs(state_.queue) do
        local criticalInFlight = (state_.activeEndFlush and state_.activeEndFlush.event.eventId == event.eventId)
            or (state_.activeAdFlush and state_.activeAdFlush.ids[event.eventId])
        if not criticalInFlight and #batch < state_.maxBatchSize and event.contextId and event.contextId ~= "" then
            table.insert(batch, event)
        else
            table.insert(remaining, event)
        end
    end
    state_.queue = remaining
    state_.flushableEvents = state_.flushableEvents - #batch
    return batch
end

local function outstandingEventCount()
    local activeCount = state_.activeFlush and #state_.activeFlush.batch or 0
    return activeCount + #state_.queue
end

local function queueAdmissionError(eventType, count, isHeartbeat)
    local maximum = state_.maxQueueSize
    if isHeartbeat then
        -- Always keep at least one exit slot free for explicit TrackSessionEnd / NewSession.
        local heartbeatLimit = math.max(0, maximum - 1)
        if count >= heartbeatLimit then
            return "event queue is full for session_end heartbeat (limit="
                .. tostring(heartbeatLimit) .. ", max=" .. tostring(maximum) .. ")"
        end
        return nil
    end
    if count >= maximum then return "event queue is full (max=" .. tostring(maximum) .. ")" end
    -- Preserve a small exit slot even when ads fill the shared critical reserve.
    -- Tiny custom queues keep their existing capacity; default 500 reserves 8.
    local reserve = math.min(CONST.MAX_CRITICAL_QUEUE_RESERVE, math.floor(maximum / 10))
    local limit = maximum
    if eventType == "ad_view" and reserve > 0 then limit = maximum - 1
    elseif eventType ~= "session_end" then limit = maximum - reserve end
    if count >= limit then
        return "event queue is full for " .. tostring(eventType)
            .. " (limit=" .. tostring(limit) .. ", max=" .. tostring(maximum) .. ")"
    end
    return nil
end

--- Tells whether an event already left the local queue through an HTTP request.
---@param eventId string|nil Event to look up.
---@return boolean inFlight
local function eventInFlight(eventId)
    if eventId == nil then return false end
    if state_.activeEndFlush and state_.activeEndFlush.event.eventId == eventId then return true end
    for _, active in ipairs({ state_.activeFlush, state_.activeAdFlush }) do
        if active then
            for _, sent in ipairs(active.batch) do
                if sent.eventId == eventId then return true end
            end
        end
    end
    return false
end

--- Tells whether a queued event is a heartbeat snapshot that has not been handed to HTTP,
--- so an explicit ending or a newer heartbeat may take its queue slot.
---@param event table Queued event.
---@return boolean evictable
local function isEvictableHeartbeat(event)
    return event.eventType == "session_end"
        and type(event.payload) == "table"
        and event.payload.reason == "heartbeat"
        and not eventInFlight(event.eventId)
end

--- Counts queued heartbeat snapshots of one session that an explicit `session_end` may
--- evict on admission. Other sessions' heartbeats are their only remaining record once
--- their checkpoint is released, so they never count as free space.
---@param sessionId string|nil Session the ending belongs to; nil counts nothing.
---@return number count
local function evictableHeartbeatCount(sessionId)
    if type(sessionId) ~= "string" or sessionId == "" then return 0 end
    local count = 0
    for _, event in ipairs(state_.queue) do
        if event.sessionId == sessionId and isEvictableHeartbeat(event) then count = count + 1 end
    end
    return count
end

--- Drops queued heartbeat snapshots so a session publishes at most one pending duration.
--- A newer heartbeat always carries a longer cumulative duration, so delivering older
--- snapshots would publish stale values for the same session. Events already handed to
--- HTTP are kept because their request cannot be withdrawn.
---@param sessionId string|nil Restrict to one session; nil drops heartbeats of every session.
---   Admission eviction must always pass the ending's own session, because another session's
---   heartbeat can be its last remaining record once that session's checkpoint is released.
---@param contextId string|nil Restrict to one Context when non-empty; nil drops any Context.
---@param keepEventId string|nil Event to keep, normally the newest heartbeat.
---@return number removed
local function dropQueuedHeartbeats(sessionId, contextId, keepEventId)
    local removed = 0
    for index = #state_.queue, 1, -1 do
        local event = state_.queue[index]
        if isEvictableHeartbeat(event)
            and event.eventId ~= keepEventId
            and (sessionId == nil or event.sessionId == sessionId)
            and (contextId == nil or contextId == "" or event.contextId == contextId) then
            table.remove(state_.queue, index)
            if event.contextId and event.contextId ~= "" then
                state_.flushableEvents = math.max(0, state_.flushableEvents - 1)
            end
            if state_.pendingEndSnapshot and state_.pendingEndSnapshot.eventId == event.eventId then
                state_.pendingEndSnapshot = nil
            end
            if state_.eventQueueStorage then
                state_.eventQueueStorage:Remove({ event })
                state_.queuePersistenceDirty = true
            end
            removed = removed + 1
        end
    end
    return removed
end

local function armAutoFlush()
    if state_.flushIntervalMs > 0 and not state_.nextAutoFlushAtMs then
        state_.nextAutoFlushAtMs = clockMs() + state_.flushIntervalMs
    end
end

local reconcileSessionCheckpointAfterPersist

local function persistEventQueue()
    if not state_.eventQueueStorage then return true end
    if not state_.queuePersistenceDirty and not state_.milestoneMarkersDirty and not state_.currencyTotalsDirty then return true end
    local queue = state_.eventQueueStorage
    local memoryOnly = not state_.persistentStorageAvailable
    local ok, persisted = pcall(function()
        -- The event ID must be recoverable before its permanent dedup key.
        if not memoryOnly and not queue:Persist() then return false end
        if state_.milestoneMarkersDirty then
            if not persistReachedMilestones() and not memoryOnly then return false end
            state_.milestoneMarkersDirty = false
        end
        if state_.currencyTotalsDirty then
            if not adFunnel_.economy.persistTotals() and not memoryOnly then return false end
            state_.currencyTotalsDirty = false
        end
        if #state_.deferredMilestoneAcks > 0 then
            queue:Remove(state_.deferredMilestoneAcks)
            state_.deferredMilestoneAcks = {}
            if not memoryOnly then return queue:Persist() end
        end
        return true
    end)
    if not ok then log("event queue persistence failed: " .. tostring(persisted)) end
    state_.queuePersistenceDirty = not (ok and persisted)
    state_.queueEventsSincePersist = 0
    state_.lastQueuePersistAtMs = clockMs()
    local succeeded = not state_.queuePersistenceDirty
    if succeeded and reconcileSessionCheckpointAfterPersist then
        reconcileSessionCheckpointAfterPersist()
    end
    return succeeded
end

local function scheduleEventQueuePersistence()
    local now = clockMs()
    if not state_.queuePersistenceDirty and now - state_.lastQueuePersistAtMs >= CONST.QUEUE_PERSIST_INTERVAL_MS then
        state_.lastQueuePersistAtMs = now
    end
    state_.queuePersistenceDirty = true
    state_.queueEventsSincePersist = state_.queueEventsSincePersist + 1
    if state_.queueEventsSincePersist >= CONST.QUEUE_PERSIST_EVENT_COUNT
        or now - state_.lastQueuePersistAtMs >= CONST.QUEUE_PERSIST_INTERVAL_MS then
        persistEventQueue()
    end
end

local function restoreEventQueue()
    state_.eventQueueStorage = state_.storage:EventQueue(queueStorageKey())
    local restored = 0
    for _, event in ipairs(state_.eventQueueStorage:Events()) do
        table.insert(state_.queue, event)
        if event.eventType == "ad_view" then state_.pendingAdFlush = true end
        local bound = event.contextId ~= nil and event.contextId ~= ""
        if bound then state_.flushableEvents = state_.flushableEvents + 1 end
        rememberMilestone(eventMilestoneKey(event.eventType, event.payload, event.isDebug), bound)
        restored = restored + 1
    end
    if restored > 0 then
        persistEventQueue()
        if state_.flushableEvents > 0 then armAutoFlush() end
        if #state_.queue >= state_.maxBatchSize and state_.flushableEvents > 0 then state_.flushRequested = true end
        log("restored persisted events: " .. tostring(restored))
    end
end

local function bindQueuedEvents(contextId, identity, adoptOrphans)
    if not contextId or contextId == "" then return end
    local changed = false
    for _, event in ipairs(state_.queue) do
        if (not event.contextId or event.contextId == "")
            and event.userId == identity.userId and (event.isDebug == true) == identity.isDebug
            and (event.sessionId == identity.sessionId or adoptOrphans) then
            event.contextId = contextId
            state_.flushableEvents = state_.flushableEvents + 1
            state_.eventQueueStorage:Upsert(event)
            rememberMilestone(eventMilestoneKey(event.eventType, event.payload, event.isDebug), true)
            if event.eventType == "ad_view" then state_.pendingAdFlush = true end
            changed = true
        end
    end
    if changed then armAutoFlush(); scheduleEventQueuePersistence() end
    for _, entry in pairs(state_.adOfferPending) do
        local owner = entry and entry.owner
        if type(owner) == "table" and (not owner.contextId or owner.contextId == "")
            and owner.userId == identity.userId and (owner.isDebug == true) == identity.isDebug
            and (owner.sessionId == identity.sessionId or adoptOrphans) then
            owner.contextId = contextId
        end
    end
    for _, item in ipairs(state_.currencyDeferredSummaries or {}) do
        local owner = item and item.owner
        if type(owner) == "table" and (not owner.contextId or owner.contextId == "")
            and owner.userId == identity.userId and (owner.isDebug == true) == identity.isDebug
            and (owner.sessionId == identity.sessionId or adoptOrphans) then
            owner.contextId = contextId
        end
    end
end

local function sessionAttribution()
    return { queueKey = queueStorageKey(), userId = state_.userId, accountUserId = state_.accountUserId,
        sessionId = state_.sessionId, contextId = state_.contextId, isDebug = state_.isDebug }
end

local function makeEvent(owner, eventType, payload, timestamp, createdLocalAt, explicitEventId)
    return {
        eventId = explicitEventId or randomId("ga_event"), contextId = owner.contextId or "", userId = owner.userId,
        accountUserId = owner.accountUserId, sessionId = owner.sessionId, isDebug = owner.isDebug,
        eventType = eventType, timestamp = timestamp or isoNow(), createdLocalAt = createdLocalAt or localIsoNow(),
        payload = payload,
    }
end

local function enqueueTrack(eventType, payload, timestamp, createdLocalAt, sessionEndSnapshot, owner, suppressEndPriority, options)
    local isHeartbeat = type(options) == "table" and options.isHeartbeat == true
    local allowEvictHeartbeat = type(options) == "table" and options.allowEvictHeartbeat == true
    local explicitEventId = type(options) == "table" and options.eventId or nil
    -- An ending may only replace heartbeats of the session it belongs to. A heartbeat of
    -- another session can be that session's last record, so it must never be evicted here.
    local targetOwner = owner or state_.sessionAttribution
    local admissionError = queueAdmissionError(eventType, outstandingEventCount(), isHeartbeat)
    if admissionError and eventType == "session_end" and not isHeartbeat and allowEvictHeartbeat
        and targetOwner and evictableHeartbeatCount(targetOwner.sessionId) > 0 then
        dropQueuedHeartbeats(targetOwner.sessionId)
        admissionError = queueAdmissionError(eventType, outstandingEventCount(), false)
    end
    if admissionError then
        -- A due heartbeat retries on every Update while the queue stays full. Leave its
        -- dirty queue to the periodic persistence so a failing disk is not written per frame.
        if not isHeartbeat then persistEventQueue() end
        return false, admissionError, nil
    end
    local payloadCopy, payloadError = preparePayload(payload)
    if payloadError then return false, payloadError, nil end
    local event = makeEvent(owner or state_.sessionAttribution, eventType, payloadCopy, timestamp, createdLocalAt, explicitEventId)
    table.insert(state_.queue, event)
    if event.contextId and event.contextId ~= "" then
        state_.flushableEvents = state_.flushableEvents + 1
        armAutoFlush()
    end
    if #state_.queue >= state_.maxBatchSize and state_.flushableEvents > 0 then state_.flushRequested = true end
    state_.eventQueueStorage:Upsert(event)
    if eventType == "session_end" and not sessionEndSnapshot then state_.sessionHasEnd = true end
    if eventType == "session_end" then
        -- Only events created by this run may end it; restored queue entries belong
        -- to an earlier run and must not stop the current session's bookkeeping.
        state_.sessionEndEventsThisRun[event.eventId] = true
    end
    if eventType == "session_end" and not suppressEndPriority then state_.pendingEndSnapshot = event end
    if eventType == "ad_view" then state_.pendingAdFlush = true end
    scheduleEventQueuePersistence()
    return true, nil, event
end

function adFunnel_.snapshotOwner()
    local src = state_.sessionAttribution or sessionAttribution()
    return {
        queueKey = src.queueKey,
        userId = src.userId,
        accountUserId = src.accountUserId,
        sessionId = src.sessionId,
        contextId = src.contextId or state_.contextId,
        isDebug = src.isDebug == true,
    }
end

function adFunnel_.economy.drainDeferredSummaries()
    local deferred = state_.currencyDeferredSummaries
    if not state_.storageReady or type(deferred) ~= "table" or #deferred == 0 then return 0 end
    local remaining = {}
    local drained = 0
    for _, item in ipairs(deferred) do
        if enqueueTrack("currency_summary", item.payload, item.timestamp, item.createdLocalAt, false, item.owner) == true then
            drained = drained + 1
        else
            table.insert(remaining, item)
        end
    end
    state_.currencyDeferredSummaries = remaining
    return drained
end

function adFunnel_.economy.flushBucketsToQueue(reason, force)
    adFunnel_.economy.drainDeferredSummaries()
    local buckets = state_.currencyWindowBuckets
    if type(buckets) ~= "table" or next(buckets) == nil then return 0 end
    if reason == "background" and force ~= true then
        local now = clockMs()
        if (state_.rewardAdInFlightCount or 0) > 0 then
            local sinceMs = state_.rewardAdInFlightSinceMs
            if sinceMs == nil or now < sinceMs or (now - sinceMs) < adFunnel_.economy.REWARD_AD_IN_FLIGHT_CEILING_MS then
                return 0
            end
            state_.rewardAdInFlightCount = 0
            state_.rewardAdInFlightSinceMs = nil
            state_.rewardAdInFlightGeneration = (state_.rewardAdInFlightGeneration or 0) + 1
        end
        if (state_.currencySessionFlushCount or 0) > 0 and state_.currencyLastBackgroundFlushAtMs ~= nil then
            if now >= state_.currencyLastBackgroundFlushAtMs
                and (now - state_.currencyLastBackgroundFlushAtMs) < adFunnel_.economy.BACKGROUND_COOLDOWN_MS then
                return 0
            end
        end
    end
    local entries = {}
    for _, bucket in pairs(buckets) do
        if type(bucket) == "table" and (bucket.txCount or 0) >= 1 then
            table.insert(entries, bucket)
        end
    end
    if #entries == 0 then
        state_.currencyWindowBuckets = {}
        return 0
    end
    table.sort(entries, function(a, b) return (a.order or 0) < (b.order or 0) end)

    local totalFgMs = math.max(0, math.floor((state_.foregroundTimeMs or 0) + 0.5))
    local emitted = 0
    local remainingBuckets = {}
    for _, bucket in ipairs(entries) do
        local totals = state_.currencyLifetimeTotals[bucket.currency]
        local payload = {
            currency = bucket.currency,
            windowDurationMs = math.max(0, totalFgMs - (bucket.windowStartFgMs or totalFgMs)),
            foregroundTimeMs = totalFgMs,
            sourceTotal = (bucket.sourceTotal or 0.0) + 0.0,
            sourceAd = (bucket.sourceAd or 0.0) + 0.0,
            sourceIap = (bucket.sourceIap or 0.0) + 0.0,
            sinkTotal = (bucket.sinkTotal or 0.0) + 0.0,
            txCount = bucket.txCount,
            cumulativeSource = (totals and totals.cumulativeSource or 0.0) + 0.0,
            cumulativeSourceAd = (totals and totals.cumulativeSourceAd or 0.0) + 0.0,
            cumulativeSpent = (totals and totals.cumulativeSpent or 0.0) + 0.0,
        }
        if bucket.hasBalance then
            payload.balanceBefore = (bucket.balanceBefore or 0.0) + 0.0
            payload.balanceAfter = (bucket.balanceAfter or 0.0) + 0.0
        end
        local accepted = false
        if state_.storageReady then
            accepted = enqueueTrack("currency_summary", payload) == true
        else
            if not queueAdmissionError("currency_summary", #state_.pendingTracks) then
                table.insert(state_.pendingTracks, {
                    eventType = "currency_summary",
                    payload = payload,
                    timestamp = isoNow(),
                    createdLocalAt = localIsoNow(),
                    occurredAtMs = clockMs(),
                    sessionId = state_.sessionId,
                })
                accepted = true
            end
        end
        if accepted then
            emitted = emitted + 1
        elseif reason == "new_session" then
            -- Session rotation resets currencyWindowBuckets immediately afterwards;
            -- preserve failed summaries with their original session owner for retry once queue drains.
            state_.currencyDeferredSummaries = state_.currencyDeferredSummaries or {}
            if #state_.currencyDeferredSummaries < 64 then
                table.insert(state_.currencyDeferredSummaries, {
                    payload = payload,
                    owner = adFunnel_.snapshotOwner(),
                    timestamp = isoNow(),
                    createdLocalAt = localIsoNow(),
                })
            end
        else
            remainingBuckets[bucket.currency] = bucket
        end
    end
    state_.currencyWindowBuckets = remainingBuckets
    if emitted > 0 then
        state_.currencySessionFlushCount = (state_.currencySessionFlushCount or 0) + 1
        if reason == "background" then
            state_.currencyLastBackgroundFlushAtMs = clockMs()
        end
    end
    if state_.storageReady and state_.currencyTotalsDirty then
        persistEventQueue()
    end
    return emitted
end

local function sanitizeDurationMs(value)
    local durationMs = tonumber(value)
    if not durationMs or durationMs ~= durationMs or durationMs < 0 or durationMs == math.huge then
        return 0
    end
    return math.floor(durationMs)
end

local function sessionEndEventDurationMs(event)
    if type(event) ~= "table" or type(event.payload) ~= "table" then return 0 end
    return sanitizeDurationMs(event.payload.sessionDurationMs)
end

local function isSnapshotSessionEndEvent(event)
    if type(event) ~= "table" or type(event.payload) ~= "table" then return false end
    local reason = event.payload.reason
    return reason == "heartbeat" or reason == "app_background" or reason == "crash_recovery"
end

local function maxSessionEndDurationInQueue(sessionId, contextId)
    if not sessionId or sessionId == "" then return -1 end
    local best = -1
    local function inspect(list)
        if type(list) ~= "table" then return end
        for _, event in ipairs(list) do
            if event.eventType == "session_end" and event.sessionId == sessionId
                and (not contextId or contextId == "" or event.contextId == contextId) then
                local dur = sessionEndEventDurationMs(event)
                if dur > best then best = dur end
            end
        end
    end
    inspect(state_.queue)
    if state_.activeFlush and state_.activeFlush.batch then
        inspect(state_.activeFlush.batch)
    end
    return best
end

local function hasEventIdInQueue(eventId)
    if not eventId or eventId == "" then return false end
    for _, event in ipairs(state_.queue) do
        if event.eventId == eventId then return true end
    end
    if state_.activeFlush and state_.activeFlush.batch then
        for _, event in ipairs(state_.activeFlush.batch) do
            if event.eventId == eventId then return true end
        end
    end
    return false
end

local function deterministicRecoveryEventId(sessionId, contextId, durationMs)
    return "ga_event_rec_" .. Sha256.hex(
        tostring(sessionId) .. "|" .. tostring(contextId) .. "|" .. tostring(sanitizeDurationMs(durationMs))
    ):sub(1, 24)
end

local function currentSessionForegroundMs()
    return math.max(0, GameAlgo.GetForegroundTimeMs() - state_.sessionForegroundStartMs)
end

local function truncateUtf8(str, maxChars)
    local len = #str
    if len <= maxChars then return str end
    local chars = 0
    local i = 1
    while i <= len do
        local byte = str:byte(i)
        local charBytes = 1
        if byte >= 240 then charBytes = 4
        elseif byte >= 224 then charBytes = 3
        elseif byte >= 192 then charBytes = 2
        end
        chars = chars + 1
        if chars > maxChars then
            return str:sub(1, i - 1)
        end
        i = i + charBytes
    end
    return str
end

local function normalizePageName(pageName)
    if type(pageName) ~= "string" then return nil end
    local trimmed = pageName:match("^%s*(.-)%s*$")
    if not trimmed or trimmed == "" then return nil end
    return truncateUtf8(trimmed, CONST.MAX_PAGE_ID_LENGTH)
end

local function normalizePlayerPhase(phase)
    if type(phase) ~= "string" then return nil end
    local trimmed = phase:match("^%s*(.-)%s*$")
    if trimmed and CONST.PLAYER_PHASES[trimmed] then return trimmed end
    return nil
end

local function isValidCustomStateKey(key)
    return type(key) == "string" and #key >= 1 and #key <= 32 and key:match("^[a-zA-Z][a-zA-Z0-9_]*$") ~= nil
end

local function isFiniteNumber(value)
    return type(value) == "number" and value == value and value ~= math.huge and value ~= -math.huge
end

local function emptySessionCounters()
    return {
        levelsStarted = 0,
        levelsCompleted = 0,
        levelsFailed = 0,
        adsViewed = 0,
        purchases = 0,
    }
end

local function countTableKeys(tbl)
    local count = 0
    for _ in pairs(tbl) do count = count + 1 end
    return count
end

local function hasNonZeroCounters(counters)
    if type(counters) ~= "table" then return false end
    return (counters.levelsStarted or 0) > 0
        or (counters.levelsCompleted or 0) > 0
        or (counters.levelsFailed or 0) > 0
        or (counters.adsViewed or 0) > 0
        or (counters.purchases or 0) > 0
end

local function hasExplicitSessionState()
    return state_.currentPage ~= nil
        or state_.playerPhase ~= nil
        or next(state_.customState) ~= nil
end

local function resetSessionState()
    state_.currentPage = nil
    state_.pageEnteredForegroundMs = GameAlgo.GetForegroundTimeMs()
    state_.playerPhase = nil
    state_.pageTrail = {}
    state_.sessionCounters = emptySessionCounters()
    state_.customState = {}
    state_.sessionStateDirtyForCheckpoint = false
    state_.sessionStateLastCheckpointAtMs = 0
end

local function sessionStateSnapshot()
    local out = {}
    if state_.currentPage ~= nil then
        out.currentPage = state_.currentPage
        out.currentPageDurationMs = math.max(0, GameAlgo.GetForegroundTimeMs() - (state_.pageEnteredForegroundMs or 0))
    end
    if #state_.pageTrail >= 2 then
        out.previousPage = state_.pageTrail[#state_.pageTrail - 1]
    end
    if state_.playerPhase ~= nil then
        out.playerPhase = state_.playerPhase
    end
    if #state_.pageTrail > 0 then
        local trail = {}
        for i = 1, #state_.pageTrail do trail[i] = state_.pageTrail[i] end
        out.pageTrail = trail
    end
    if hasNonZeroCounters(state_.sessionCounters) then
        out.sessionCounters = {
            levelsStarted = state_.sessionCounters.levelsStarted,
            levelsCompleted = state_.sessionCounters.levelsCompleted,
            levelsFailed = state_.sessionCounters.levelsFailed,
            adsViewed = state_.sessionCounters.adsViewed,
            purchases = state_.sessionCounters.purchases,
        }
    end
    if next(state_.customState) ~= nil then
        local copy = {}
        for k, v in pairs(state_.customState) do copy[k] = v end
        out.customState = copy
    end
    return out
end

local function mergeSessionStateIntoPayload(basePayload)
    local merged = sessionStateSnapshot()
    if type(basePayload) == "table" then
        for k, v in pairs(basePayload) do
            merged[k] = v
        end
    end
    state_.sessionSnapshotSeq = (state_.sessionSnapshotSeq or 0) + 1
    merged.snapshotSeq = state_.sessionSnapshotSeq
    merged.sessionSeq = state_.sessionSeq or 1
    return merged
end

local function recordStandardEventCounter(eventType, payload)
    local c = state_.sessionCounters
    if not c then
        c = emptySessionCounters()
        state_.sessionCounters = c
    end
    if eventType == "level_start" then
        c.levelsStarted = c.levelsStarted + 1
    elseif eventType == "level_end" then
        local result = type(payload) == "table" and type(payload.result) == "string"
            and payload.result:match("^%s*(.-)%s*$"):lower() or ""
        if result == "win" then
            c.levelsCompleted = c.levelsCompleted + 1
        elseif result == "lose" then
            c.levelsFailed = c.levelsFailed + 1
        end
    elseif eventType == "ad_view" then
        c.adsViewed = c.adsViewed + 1
    elseif eventType == "purchase" then
        c.purchases = c.purchases + 1
    end
end

local function sanitizeRestoredSessionState(raw)
    if type(raw) ~= "table" then return nil end
    local out = {}
    local page = normalizePageName(raw.currentPage)
    if page then out.currentPage = page end
    local prevPage = normalizePageName(raw.previousPage)
    if prevPage then out.previousPage = prevPage end
    if isFiniteNumber(raw.currentPageDurationMs) and raw.currentPageDurationMs >= 0 then
        out.currentPageDurationMs = math.floor(raw.currentPageDurationMs + 0.5)
    end
    local phase = normalizePlayerPhase(raw.playerPhase)
    if phase then out.playerPhase = phase end
    if type(raw.pageTrail) == "table" then
        local trail = {}
        for i = 1, #raw.pageTrail do
            local item = normalizePageName(raw.pageTrail[i])
            if item and trail[#trail] ~= item then
                trail[#trail + 1] = item
            end
        end
        while #trail > CONST.MAX_PAGE_TRAIL_LENGTH do table.remove(trail, 1) end
        if #trail > 0 then out.pageTrail = trail end
    end
    if out.previousPage == nil and out.pageTrail ~= nil and #out.pageTrail >= 2 then
        out.previousPage = out.pageTrail[#out.pageTrail - 1]
    end
    if type(raw.sessionCounters) == "table" then
        local function counterVal(v)
            return isFiniteNumber(v) and v >= 0 and math.floor(v) or 0
        end
        local counters = {
            levelsStarted = counterVal(raw.sessionCounters.levelsStarted),
            levelsCompleted = counterVal(raw.sessionCounters.levelsCompleted),
            levelsFailed = counterVal(raw.sessionCounters.levelsFailed),
            adsViewed = counterVal(raw.sessionCounters.adsViewed),
            purchases = counterVal(raw.sessionCounters.purchases),
        }
        if hasNonZeroCounters(counters) then out.sessionCounters = counters end
    end
    if type(raw.customState) == "table" then
        local custom = {}
        local keysCount = 0
        for k, v in pairs(raw.customState) do
            if isValidCustomStateKey(k) and keysCount < CONST.MAX_CUSTOM_STATE_KEYS then
                local candidate
                if type(v) == "string" then
                    candidate = truncateUtf8(v, CONST.MAX_CUSTOM_STATE_STRING_LENGTH)
                elseif type(v) == "boolean" or isFiniteNumber(v) then
                    candidate = v
                end
                if candidate ~= nil then
                    custom[k] = candidate
                    local ok, encoded = pcall(cjson.encode, custom)
                    if ok and type(encoded) == "string" and #encoded <= CONST.MAX_CUSTOM_STATE_BYTES then
                        keysCount = keysCount + 1
                    else
                        custom[k] = nil
                    end
                end
            end
        end
        if next(custom) ~= nil then out.customState = custom end
    end
    if next(out) == nil then return nil end
    return out
end

local function persistSessionCheckpoint(ended, options)
    if not state_.storageReady or not state_.persistentStorageAvailable then return false end
    if not state_.sessionId or state_.sessionId == "" or not state_.userId or state_.userId == "" then return false end
    if not state_.contextId or state_.contextId == "" then return false end
    -- Never clobber an unrecovered previous session's checkpoint on disk.
    if state_.pendingRecoveryCheckpoint ~= nil then return false end

    local key = sessionCheckpointStorageKey()
    local durationMs = options and options.durationMs ~= nil and sanitizeDurationMs(options.durationMs)
        or currentSessionForegroundMs()
    local coveredMs = math.max(
        state_.sessionCoveredDurationMs or 0,
        state_.sessionAckedEndDurationMs or 0,
        options and options.coveredDurationMs ~= nil and sanitizeDurationMs(options.coveredDurationMs) or 0
    )

    if ended then
        if not state_.sessionCheckpointWritten then
            local existing = storageGet(key)
            if type(existing) ~= "table" or existing.ended == true or existing.sessionId ~= state_.sessionId then
                state_.sessionCheckpointEnded = true
                if coveredMs > state_.sessionCoveredDurationMs then
                    state_.sessionCoveredDurationMs = coveredMs
                end
                return true
            end
            durationMs = math.max(durationMs, sanitizeDurationMs(existing.sessionDurationMs))
        else
            durationMs = math.max(durationMs, state_.sessionCheckpointForegroundMs)
        end
    else
        local allowBeforeMin = options and options.allowBeforeMinDuration == true
        if not allowBeforeMin and durationMs < CONST.SESSION_CHECKPOINT_MIN_FOREGROUND_MS then return false end
        if state_.sessionHasEnd or state_.sessionAckedTerminalEnd then return false end
        if not allowBeforeMin and durationMs <= coveredMs then return false end
        if not state_.sessionCheckpointWritten then
            local existing = storageGet(key)
            if type(existing) == "table" and existing.ended ~= true
                and existing.sessionId == state_.sessionId
                and sanitizeDurationMs(existing.sessionDurationMs) > durationMs then
                return false
            end
        end
    end

    local stateSnap = sessionStateSnapshot()
    local checkpointRecord = {
        sessionId = state_.sessionId,
        contextId = state_.contextId,
        userId = state_.userId,
        accountUserId = state_.accountUserId,
        isDebug = state_.isDebug == true,
        sessionDurationMs = durationMs,
        snapshotSeq = (state_.sessionSnapshotSeq or 0) + 1,
        sessionSeq = state_.sessionSeq or 1,
        coveredDurationMs = coveredMs,
        recoveryEventId = deterministicRecoveryEventId(state_.sessionId, state_.contextId, durationMs),
        timestamp = isoNow(),
        createdLocalAt = localIsoNow(),
        ended = ended == true,
    }
    if next(stateSnap) ~= nil then
        checkpointRecord.sessionState = stateSnap
    end
    local persisted = storageSet(key, checkpointRecord)
    if persisted then
        state_.sessionCheckpointForegroundMs = math.max(state_.sessionCheckpointForegroundMs, durationMs)
        state_.sessionCheckpointWritten = true
        state_.sessionCheckpointEnded = ended == true
        state_.sessionCheckpointFailures = 0
        state_.sessionCheckpointNextRetryAtMs = nil
        state_.sessionStateDirtyForCheckpoint = false
        state_.sessionStateLastCheckpointAtMs = clockMs()
        if coveredMs > state_.sessionCoveredDurationMs then
            state_.sessionCoveredDurationMs = coveredMs
        end
    else
        state_.sessionCheckpointFailures = state_.sessionCheckpointFailures + 1
        local retryDelay = math.min(
            CONST.SESSION_CHECKPOINT_RETRY_MAX_MS,
            CONST.SESSION_CHECKPOINT_RETRY_BASE_MS * (2 ^ math.min(4, state_.sessionCheckpointFailures - 1))
        )
        state_.sessionCheckpointNextRetryAtMs = clockMs() + retryDelay
    end
    return persisted
end

local function finalizeSessionEndCheckpoint(event, isTerminal, durationMs, persistNow)
    local dur = sanitizeDurationMs(durationMs ~= nil and durationMs or sessionEndEventDurationMs(event))
    local queuePersisted
    if persistNow then
        queuePersisted = persistEventQueue()
    else
        queuePersisted = not state_.queuePersistenceDirty
    end
    if not queuePersisted then
        -- Replacement event is not durably on disk yet; keep any existing checkpoint alive
        -- until the queue commits (Flush / save interval) or HTTP acknowledges the event.
        state_.pendingCheckpointReconcile = true
        return false
    end
    if dur > state_.sessionCoveredDurationMs then
        state_.sessionCoveredDurationMs = dur
    end
    local currentDur = currentSessionForegroundMs()
    local targetDur = math.max(dur, currentDur)
    if isTerminal then
        if not persistSessionCheckpoint(true, { durationMs = targetDur, coveredDurationMs = targetDur }) then
            state_.pendingCheckpointReconcile = true
        end
    elseif dur >= math.max(currentDur, state_.sessionCheckpointForegroundMs) then
        if not persistSessionCheckpoint(true, { durationMs = dur, coveredDurationMs = dur }) then
            state_.pendingCheckpointReconcile = true
        end
    end
    return true
end

--- Drops a `session_end` that could not be committed while closing the previous
--- session for re-Init or NewSession. The event never reached the local checkpoint, so
--- the surviving instance must look unended again and keep sampling its duration;
--- heartbeats evicted to admit this event are superseded snapshots and stay dropped.
---@param event table|nil Event returned by enqueueTrack; nil when admission failed.
local function discardUncommittedSessionEnd(event)
    if type(event) ~= "table" then return end
    for index = #state_.queue, 1, -1 do
        if state_.queue[index] == event then
            table.remove(state_.queue, index)
            break
        end
    end
    if type(event.contextId) == "string" and event.contextId ~= "" then
        state_.flushableEvents = math.max(0, state_.flushableEvents - 1)
    end
    if state_.eventQueueStorage then state_.eventQueueStorage:Remove({ event }) end
    state_.sessionEndEventsThisRun[event.eventId] = nil
    if state_.pendingEndSnapshot == event then state_.pendingEndSnapshot = nil end
    state_.sessionHasEnd = false
    -- The removal itself still has to reach the local chunks.
    state_.queuePersistenceDirty = true
end

local function onSessionEndAcknowledged(event)
    if type(event) ~= "table" or event.eventType ~= "session_end" then return end
    local currentRun = state_.sessionEndEventsThisRun[event.eventId] == true
    if currentRun then state_.sessionEndEventsThisRun[event.eventId] = nil end
    -- An ACK only ends the session that queued it. A restored event, or a stale ACK that
    -- arrives before this run has a Context, must not stop the current run's checkpoints.
    local sameContext = type(state_.contextId) == "string" and state_.contextId ~= ""
        and event.contextId == state_.contextId
    if currentRun and sameContext and event.sessionId == state_.sessionId then
        local dur = sessionEndEventDurationMs(event)
        if dur > state_.sessionAckedEndDurationMs then
            state_.sessionAckedEndDurationMs = dur
        end
        if dur > state_.sessionCoveredDurationMs then
            state_.sessionCoveredDurationMs = dur
        end
        if not isSnapshotSessionEndEvent(event) then
            state_.sessionAckedTerminalEnd = true
            state_.sessionHasEnd = true
            local targetDur = math.max(dur, currentSessionForegroundMs())
            if not persistSessionCheckpoint(true, { durationMs = targetDur, coveredDurationMs = targetDur }) then
                state_.pendingCheckpointReconcile = true
            end
        elseif dur >= math.max(currentSessionForegroundMs(), state_.sessionCheckpointForegroundMs) then
            if not persistSessionCheckpoint(true, { durationMs = dur, coveredDurationMs = dur }) then
                state_.pendingCheckpointReconcile = true
            end
        end
    end
    if state_.pendingRecoveryCheckpoint ~= nil
        and state_.pendingRecoveryEventId ~= nil
        and event.eventId == state_.pendingRecoveryEventId then
        if storageSet(sessionCheckpointStorageKey(), nil) then
            state_.pendingRecoveryCheckpoint = nil
            state_.pendingRecoveryEventId = nil
        end
    end
end

local function recoverUnendedSessionCheckpoint()
    if not state_.storageReady or not state_.persistentStorageAvailable then return end
    local key = sessionCheckpointStorageKey()
    local checkpoint = storageGet(key)
    if type(checkpoint) ~= "table" then
        state_.pendingRecoveryCheckpoint = nil
        state_.pendingRecoveryEventId = nil
        return
    end
    local previousSessionId = type(checkpoint.sessionId) == "string" and checkpoint.sessionId or ""
    local previousContextId = type(checkpoint.contextId) == "string" and checkpoint.contextId or ""
    local previousUserId = type(checkpoint.userId) == "string" and checkpoint.userId or ""
    if previousSessionId == "" or previousContextId == "" or previousUserId == "" then
        storageSet(key, nil)
        state_.pendingRecoveryCheckpoint = nil
        state_.pendingRecoveryEventId = nil
        return
    end
    local durationMs = sanitizeDurationMs(checkpoint.sessionDurationMs)
    local coveredMs = sanitizeDurationMs(checkpoint.coveredDurationMs)
    if checkpoint.ended == true and (checkpoint.coveredDurationMs == nil or coveredMs >= durationMs) then
        storageSet(key, nil)
        state_.pendingRecoveryCheckpoint = nil
        state_.pendingRecoveryEventId = nil
        return
    end

    local recoveryEventId = type(checkpoint.recoveryEventId) == "string" and checkpoint.recoveryEventId ~= ""
        and checkpoint.recoveryEventId
        or deterministicRecoveryEventId(previousSessionId, previousContextId, durationMs)

    local maxQueued = maxSessionEndDurationInQueue(previousSessionId, previousContextId)
    if maxQueued >= durationMs or hasEventIdInQueue(recoveryEventId) then
        -- Replacement event is already durably present in the queue (or recovered on an earlier pass).
        if not state_.queuePersistenceDirty or persistEventQueue() then
            if storageSet(key, nil) then
                state_.pendingRecoveryCheckpoint = nil
                state_.pendingRecoveryEventId = nil
            else
                state_.pendingRecoveryCheckpoint = checkpoint
                state_.pendingRecoveryEventId = recoveryEventId
            end
        else
            state_.pendingRecoveryCheckpoint = checkpoint
            state_.pendingRecoveryEventId = recoveryEventId
        end
        return
    end

    state_.pendingRecoveryCheckpoint = checkpoint
    state_.pendingRecoveryEventId = recoveryEventId
    local owner = {
        queueKey = queueStorageKey(),
        userId = previousUserId,
        accountUserId = type(checkpoint.accountUserId) == "string" and checkpoint.accountUserId ~= "" and checkpoint.accountUserId or nil,
        sessionId = previousSessionId,
        contextId = previousContextId,
        isDebug = checkpoint.isDebug == true,
    }
    local timestamp = type(checkpoint.timestamp) == "string" and checkpoint.timestamp ~= "" and checkpoint.timestamp or isoNow()
    local createdLocalAt = type(checkpoint.createdLocalAt) == "string" and checkpoint.createdLocalAt ~= "" and checkpoint.createdLocalAt or localIsoNow()
    local recoveryPayload = sanitizeRestoredSessionState(checkpoint.sessionState) or {}
    recoveryPayload.reason = "crash_recovery"
    recoveryPayload.sessionDurationMs = durationMs
    local cpSnapSeq = tonumber(checkpoint.snapshotSeq)
    if cpSnapSeq and cpSnapSeq >= 1 and math.floor(cpSnapSeq) == cpSnapSeq then
        recoveryPayload.snapshotSeq = cpSnapSeq
    end
    local cpSessSeq = tonumber(checkpoint.sessionSeq)
    if cpSessSeq and cpSessSeq >= 1 and math.floor(cpSessSeq) == cpSessSeq then
        recoveryPayload.sessionSeq = cpSessSeq
    end
    local ok = enqueueTrack("session_end", recoveryPayload, timestamp, createdLocalAt, true, owner, true, {
        eventId = recoveryEventId,
        allowEvictHeartbeat = true,
    })
    if not ok then
        -- Queue is full; keep checkpoint on disk until space frees up or next cold start.
        return
    end
    if persistEventQueue() then
        if storageSet(key, nil) then
            state_.pendingRecoveryCheckpoint = nil
            state_.pendingRecoveryEventId = nil
        end
        log("recovered unended session_end for previous session: " .. previousSessionId)
    end
end

reconcileSessionCheckpointAfterPersist = function()
    if not state_.storageReady or not state_.persistentStorageAvailable then return end
    if state_.pendingRecoveryCheckpoint ~= nil and state_.pendingRecoveryEventId ~= nil then
        if hasEventIdInQueue(state_.pendingRecoveryEventId) then
            if storageSet(sessionCheckpointStorageKey(), nil) then
                state_.pendingRecoveryCheckpoint = nil
                state_.pendingRecoveryEventId = nil
            end
        end
    end
    if state_.pendingCheckpointReconcile and state_.pendingRecoveryCheckpoint == nil then
        local maxQueued = maxSessionEndDurationInQueue(state_.sessionId, state_.contextId)
        local bestCovered = math.max(state_.sessionCoveredDurationMs, state_.sessionAckedEndDurationMs, maxQueued)
        if bestCovered > state_.sessionCoveredDurationMs then
            state_.sessionCoveredDurationMs = bestCovered
        end
        local currentDur = currentSessionForegroundMs()
        if state_.sessionHasEnd or state_.sessionAckedTerminalEnd then
            if persistSessionCheckpoint(true, { durationMs = math.max(currentDur, bestCovered), coveredDurationMs = math.max(currentDur, bestCovered) }) then
                state_.pendingCheckpointReconcile = false
            end
        elseif bestCovered >= math.max(currentDur, state_.sessionCheckpointForegroundMs) and bestCovered > 0 then
            if persistSessionCheckpoint(true, { durationMs = bestCovered, coveredDurationMs = bestCovered }) then
                state_.pendingCheckpointReconcile = false
            end
        else
            state_.pendingCheckpointReconcile = false
        end
    end
end

local function updateSessionCheckpointAndHeartbeat()
    if not state_.storageReady or state_.sessionHasEnd then return end
    if not state_.contextId or state_.contextId == "" then return end
    local durationMs = currentSessionForegroundMs()
    local now = clockMs()
    if state_.sessionStateDirtyForCheckpoint
        and state_.persistentStorageAvailable
        and state_.pendingRecoveryCheckpoint == nil
        and (state_.sessionCheckpointNextRetryAtMs == nil or now >= state_.sessionCheckpointNextRetryAtMs)
        and (state_.sessionStateLastCheckpointAtMs == 0
            or now - state_.sessionStateLastCheckpointAtMs >= CONST.SESSION_STATE_CHECKPOINT_THROTTLE_MS) then
        persistSessionCheckpoint(false, { allowBeforeMinDuration = true })
    end
    if durationMs < CONST.SESSION_CHECKPOINT_MIN_FOREGROUND_MS then return end

    if durationMs >= (state_.currencyNextScheduledFgMs or adFunnel_.economy.FIRST_THRESHOLD_MS) then
        state_.currencyNextScheduledFgMs = adFunnel_.economy.nextThresholdMs(durationMs)
        pcall(adFunnel_.economy.flushBucketsToQueue, "scheduled", false)
    end

    if state_.sessionHeartbeatEnabled then
        local heartbeatDue = (not state_.sessionHeartbeatEmitted and durationMs >= CONST.SESSION_HEARTBEAT_INITIAL_MS)
            or (state_.sessionHeartbeatEmitted and durationMs - state_.sessionHeartbeatLastForegroundMs >= CONST.SESSION_HEARTBEAT_INTERVAL_MS)
        if heartbeatDue then
            local tracked, _, event = enqueueTrack("session_end", mergeSessionStateIntoPayload({
                reason = "heartbeat",
                sessionDurationMs = durationMs,
            }), nil, nil, true, nil, true, { isHeartbeat = true })
            if tracked then
                -- The newest heartbeat carries the longest duration; older queued snapshots
                -- of the same session are superseded and would publish stale values.
                dropQueuedHeartbeats(state_.sessionId, state_.contextId, event.eventId)
                state_.sessionHeartbeatEmitted = true
                state_.sessionHeartbeatLastForegroundMs = durationMs
                finalizeSessionEndCheckpoint(event, false, durationMs, true)
                return
            end
        end
    end

    if state_.persistentStorageAvailable
        and state_.pendingRecoveryCheckpoint == nil
        and durationMs > state_.sessionCoveredDurationMs
        and (not state_.sessionCheckpointNextRetryAtMs or clockMs() >= state_.sessionCheckpointNextRetryAtMs)
        and (state_.sessionCheckpointForegroundMs == 0
            or durationMs - state_.sessionCheckpointForegroundMs >= CONST.SESSION_CHECKPOINT_INTERVAL_MS) then
        persistSessionCheckpoint(false)
    end
end

local function flushAutomaticStorage()
    if not state_.storage or not state_.persistentStorageAvailable then return true end
    local failure
    local ok, reason = pcall(function()
        state_.storage:Flush(function(error) failure = error end)
    end)
    if not ok then failure = reason end
    if failure then
        state_.queuePersistenceDirty = true
        log("automatic storage flush failed: " .. tostring(failure))
    end
    return ok and failure == nil
end

local sendEndSnapshot
local sendAdBatch
local startFlush
local rotateSessionInternal

local function handleLifecycleForeground()
    local currentTime = clockMs()
    if state_.pendingIdleRotation then
        if not state_.storageReady then return end
        if state_.pendingIdleRotationNextRetryAtMs and currentTime < state_.pendingIdleRotationNextRetryAtMs then
            return
        end
        local skipSnapshot = state_.pendingIdleRotationSkipSnapshot == true
        local rotated, rotateErr = rotateSessionInternal(nil, nil, skipSnapshot)
        if rotated then
            state_.pendingIdleRotation = false
            state_.pendingIdleRotationNextRetryAtMs = nil
            state_.pendingIdleRotationSkipSnapshot = false
        else
            state_.pendingIdleRotationNextRetryAtMs = currentTime + adFunnel_.RETRY_BACKOFF_MS
            log("idle session rotation retry deferred: " .. tostring(rotateErr))
        end
        return
    end
    local enteredAt = state_.backgroundEnteredAtMs
    if enteredAt == nil then return end
    local timeoutMs = state_.sessionIdleTimeoutMs or CONST.DEFAULT_SESSION_IDLE_TIMEOUT_MS
    local elapsed = currentTime - enteredAt
    if timeoutMs <= 0 or elapsed < timeoutMs then
        state_.backgroundEnteredAtMs = nil
        state_.backgroundWillSnapshotPending = false
        return
    end
    if not state_.storageReady then return end
    state_.backgroundEnteredAtMs = nil
    state_.backgroundWillSnapshotPending = false
    local skipSnapshot = state_.sessionHasBackgroundSnapshot == true
    local rotated, rotateErr = rotateSessionInternal(nil, nil, skipSnapshot)
    if not rotated then
        state_.pendingIdleRotation = true
        state_.pendingIdleRotationSkipSnapshot = skipSnapshot
        state_.pendingIdleRotationNextRetryAtMs = currentTime + adFunnel_.RETRY_BACKOFF_MS
        log("idle session rotation failed; will retry with backoff: " .. tostring(rotateErr))
    end
end

local function handleLifecycleSessionEnd(eventName, reason)
    if not state_.sessionId or not state_.sessionStartMs then return end
    local occurredAt = clockMs()
    if reason == "app_background" and state_.backgroundEnteredAtMs == nil then
        state_.backgroundEnteredAtMs = occurredAt
        -- Each new background cycle must earn its own fresh snapshot; never reuse
        -- an earlier cycle's snapshot if this cycle fails to queue (e.g. full queue).
        state_.sessionHasBackgroundSnapshot = false
    end
    -- A normal Will/Did pair needs one snapshot. Update clears this marker so
    -- a later Did-only background still works without foreground notifications.
    if eventName == "AppDidEnterBackground" and state_.backgroundWillSnapshotPending then
        state_.backgroundWillSnapshotPending = false
        return
    end
    local payload = mergeSessionStateIntoPayload({
        reason = reason,
        lifecycleEvent = eventName,
        sessionDurationMs = GameAlgo.GetForegroundTimeMs() - state_.sessionForegroundStartMs,
    })
    if not state_.storageReady then
        if queueAdmissionError("session_end", #state_.pendingTracks) then
            log("lifecycle session_end not queued: pending event queue is full")
            return
        end
        table.insert(state_.pendingTracks, {
            eventType = "session_end",
            payload = payload,
            timestamp = isoNow(),
            createdLocalAt = localIsoNow(),
            occurredAtMs = occurredAt,
            sessionId = state_.sessionId,
            sessionEndSnapshot = true,
        })
        state_.backgroundWillSnapshotPending = eventName == "AppWillEnterBackground"
        if reason == "app_background" then state_.sessionHasBackgroundSnapshot = true end
        pcall(adFunnel_.economy.flushBucketsToQueue, "background", false)
        state_.lifecycleFlushPending = true
        return
    end

    -- Backgrounding includes fullscreen ads in Maker. This is an end snapshot,
    -- not a session rotation or an explicit terminal end. Later backgrounds and
    -- NewSession must still be able to report a newer duration for this session.
    local tracked, error, event = enqueueTrack("session_end", payload, nil, nil, true, nil, false, {
        allowEvictHeartbeat = true,
    })
    if not tracked then log("lifecycle session_end not queued: " .. tostring(error)) end
    if tracked then
        state_.backgroundWillSnapshotPending = eventName == "AppWillEnterBackground"
        if reason == "app_background" then state_.sessionHasBackgroundSnapshot = true end
        state_.sessionHeartbeatEmitted = true
        state_.sessionHeartbeatLastForegroundMs = payload.sessionDurationMs
        finalizeSessionEndCheckpoint(event, false, payload.sessionDurationMs, true)
    else
        persistEventQueue()
    end
    pcall(adFunnel_.economy.flushBucketsToQueue, "background", false)
    pcall(adFunnel_.flushPendingOffers, true)
    persistEventQueue()
    flushAutomaticStorage()
    GameAlgo.Flush(nil)
end

local function ensureAutomaticUpdateDriver()
    if state_.internalUpdateSubscribed and state_.internalUpdateObject ~= nil then return true end
    local nodeFactory = nil
    pcall(function() nodeFactory = Node end)
    if nodeFactory == nil then
        log("automatic update driver unavailable; timed flush will run on subsequent SDK calls")
        return false
    end
    local eventNode = nil
    local eventObject = nil
    local subscribed = pcall(function()
        eventNode = nodeFactory()
        eventObject = eventNode:CreateScriptObject("LuaScriptObject")
        eventObject:SubscribeToEvent("Update", function(_, _, eventData)
            if eventData ~= nil then
                local ok, delta = pcall(function() return eventData:GetFloat("TimeStep") end)
                if ok and type(delta) == "number" and delta == delta and delta > 0 and delta < math.huge then
                    state_.foregroundTimeMs = state_.foregroundTimeMs + delta * 1000
                end
            end
            local updateOk, updateError = pcall(GameAlgo.Update)
            if not updateOk then log("automatic update failed: " .. tostring(updateError)) end
        end)
    end)
    if subscribed and eventObject ~= nil then
        -- Retain both objects for the full SDK lifetime. Using a dedicated
        -- receiver avoids replacing the game's global Update subscription.
        state_.internalUpdateNode = eventNode
        state_.internalUpdateObject = eventObject
        state_.internalUpdateSubscribed = true
        for eventName, reason in pairs({
            AppWillEnterBackground = "app_background",
            AppDidEnterBackground = "app_background",
            AppTerminating = "app_terminating",
            ExitRequested = "exit_requested",
        }) do
            -- Each optional lifecycle subscription is isolated so a custom
            -- runtime that only supports Update keeps its automatic timer.
            local lifecycleOk, lifecycleError = pcall(function()
                eventObject:SubscribeToEvent(eventName, function()
                    local ok, error = pcall(handleLifecycleSessionEnd, eventName, reason)
                    if not ok then log("automatic session_end failed: " .. tostring(error)) end
                end)
            end)
            if not lifecycleOk then
                log("lifecycle listener unavailable: " .. eventName .. " " .. tostring(lifecycleError))
            end
        end
        local fgOk, fgError = pcall(function()
            eventObject:SubscribeToEvent("AppWillEnterForeground", function()
                local ok, error = pcall(handleLifecycleForeground)
                if not ok then log("automatic foreground check failed: " .. tostring(error)) end
            end)
        end)
        if not fgOk then
            log("lifecycle listener unavailable: AppWillEnterForeground " .. tostring(fgError))
        end
        log("automatic update driver ready")
        return true
    end
    state_.internalUpdateNode = nil
    state_.internalUpdateObject = nil
    state_.internalUpdateSubscribed = false
    log("automatic update driver unavailable; timed flush will run on subsequent SDK calls")
    return false
end

local function completeInitialization(options)
    if state_.initializationComplete then return end
    state_.storageReady = true
    state_.initializationComplete = true

    ensureIdentity(options.userId, options.userCreatedAt, options.userCreatedLocalAt)
    ensureAccountIdentity(options.accountUserId or state_.prefetchedMakerUserId, options.accountUserCreatedAt)
    state_.sessionAttribution = sessionAttribution()
    restoreReachedMilestones()
    adFunnel_.economy.restoreTotals()
    restoreEventQueue()
    recoverUnendedSessionCheckpoint()

    for _, controller in pairs(state_.ddaControllers) do
        if type(controller._Hydrate) == "function" then controller._Hydrate() end
    end
    for _, pending in ipairs(state_.pendingTracks) do
        local prepared, key, durable, duplicate = prepareMilestone(
            pending.eventType,
            pending.payload,
            pending.occurredAtMs
        )
        if pending.eventType == "session_end" and type(prepared) == "table" then
            prepared.sessionSeq = state_.sessionSeq or 1
        end
        local tracked, trackError = false, "duplicate milestone"
        if not duplicate then
            tracked, trackError = enqueueTrack(pending.eventType, prepared, pending.timestamp,
                pending.createdLocalAt, pending.sessionEndSnapshot, pending.owner)
            if tracked and key then
                rememberMilestone(key, durable)
                persistEventQueue()
            end
        end
        if not tracked then log("pending event dropped: " .. tostring(trackError)) end
    end
    state_.pendingTracks = {}

    if not state_.gameKey or state_.gameKey == "" then
        log("missing gameKey; config and event requests will be rejected")
    end
    log("initialized: userId=" .. state_.userId
        .. ", accountUserId=" .. tostring(state_.accountUserId or "-")
        .. ", sessionId=" .. state_.sessionId)
    flushAutomaticStorage()

    if state_.lifecycleFlushPending then
        state_.lifecycleFlushPending = false
        persistEventQueue()
        flushAutomaticStorage()
        GameAlgo.Flush(nil)
    end

    if state_.fetchConfigRequested then
        local callbacks = state_.pendingFetchConfigCallbacks
        state_.pendingFetchConfigCallbacks = {}
        GameAlgo.FetchConfig(function(error, config)
            for _, callback in ipairs(callbacks) do safeCallback(callback, error, config) end
        end)
    end
end

local function numericOption(options, name, default)
    if options[name] == nil then return default end
    local value = tonumber(options[name])
    if not value or value ~= value or math.abs(value) == math.huge then
        error(name .. " must be a finite number")
    end
    return value
end

--- Initializes a game/user session after checkpointing the previous one. A failed
--- local checkpoint, or a previous-session ending that cannot be queued, raises an
--- error and leaves the previous instance recording for retry.
---@param options table SDK identity, transport, timing and queue options.
---@return table sdk
function GameAlgo.Init(options)
    if options == nil then options = {} end
    if type(options) ~= "table" then error("Init options must be a table") end
    if options.isOldUser ~= nil and type(options.isOldUser) ~= "boolean" then
        error("isOldUser must be a boolean")
    end
    if options.storage ~= nil then
        error("options.storage is not supported; TapTap Maker storage is managed automatically by the Lua SDK")
    end
    local integrationVersion = options.experimentIntegrationVersion
    if type(integrationVersion) ~= "number"
        or integrationVersion ~= integrationVersion
        or math.abs(integrationVersion) == math.huge
        or integrationVersion < 1
        or integrationVersion % 1 ~= 0 then
        error("experimentIntegrationVersion must be a positive integer")
    end
    local maxBatch = math.min(CONST.MAX_HTTP_BATCH_SIZE, math.max(1, math.floor(numericOption(options, "maxBatchSize", CONST.MAX_HTTP_BATCH_SIZE))))
    local maxQueue = math.max(maxBatch, math.floor(numericOption(options, "maxQueueSize", CONST.DEFAULT_MAX_QUEUE_SIZE)))
    local maxCallbacks = math.max(1, math.floor(numericOption(options, "maxPendingFlushCallbacks", CONST.DEFAULT_MAX_PENDING_FLUSH_CALLBACKS)))
    local interval = math.max(0, numericOption(options, "flushIntervalMs", CONST.DEFAULT_FLUSH_INTERVAL_MS))
    local timeout = math.max(1000, numericOption(options, "flushTimeoutMs", CONST.DEFAULT_FLUSH_TIMEOUT_MS))
    local transport = options.transport or HttpTransport
    if type(transport) ~= "table" or type(transport.Request) ~= "function" then error("transport.Request must be a function") end
    if options.device ~= nil and type(options.device) ~= "table" then error("device must be a table") end
    if options._scheduler ~= nil and type(options._scheduler) ~= "table" then error("invalid scheduler") end
    for _, name in ipairs({ "sessionId", "baseUrl", "gameKey", "appVersion", "timezone" }) do
        if options[name] ~= nil and type(options[name]) ~= "string" then error(name .. " must be a string") end
    end

    -- Chunks own both queued and in-flight events. Commit their complete index
    -- before retiring any HTTP handles or opening the next storage snapshot.
    if not persistEventQueue() or not flushAutomaticStorage() then
        error("cannot reinitialize GameAlgo: previous local checkpoint failed")
    end

    -- Close the active in-process session only after the previous queue is durably
    -- committed: a failed re-Init keeps the old instance alive, so it must keep
    -- recording its session instead of being marked as ended.
    local nextSessionId = options.sessionId or randomId("ga_session")
    if state_.storageReady and state_.initializationComplete
        and state_.sessionId and state_.sessionId ~= ""
        and not state_.sessionHasEnd
        and state_.contextId and state_.contextId ~= "" then
        local previousDurationMs = currentSessionForegroundMs()
        local alreadyCoveredMs = math.max(state_.sessionCoveredDurationMs or 0, state_.sessionAckedEndDurationMs or 0)
        if previousDurationMs > alreadyCoveredMs then
            local closed, closeError, closeEvent = enqueueTrack("session_end", mergeSessionStateIntoPayload({
                reason = "reinit",
                sessionDurationMs = previousDurationMs,
            }), nil, nil, false, state_.sessionAttribution, true, {
                allowEvictHeartbeat = true,
            })
            local queueFull = not closed
                and type(closeError) == "string"
                and closeError:find("event queue is full", 1, true) ~= nil
            if queueFull then
                -- Backpressure (e.g. offline device with a full queue) is not a disk write
                -- failure: degrade like lifecycle session_end so re-Init never crashes host
                -- login/account-switch flows.
                logTo(state_.logger or options.logger, "reinit session_end skipped: " .. tostring(closeError))
            else
                -- The ending must be durable in the queue before the next instance replaces
                -- this queue: otherwise the discarded event and the older on-disk checkpoint
                -- would permanently under-report the session that just ran.
                local committed = closed
                    and finalizeSessionEndCheckpoint(closeEvent, true, previousDurationMs, true)
                if not committed then
                    discardUncommittedSessionEnd(closeEvent)
                    error("cannot reinitialize GameAlgo: previous session ending was not persisted"
                        .. (closeError and (" (" .. tostring(closeError) .. ")") or ""))
                end
            end
        end
    end
    if state_.storageReady and state_.initializationComplete then
        local reinitLogger = state_.logger or options.logger
        local ecoOk, ecoErr = pcall(adFunnel_.economy.flushBucketsToQueue, "reinit", true)
        if not ecoOk then
            logTo(reinitLogger, "reinit economy flush failed: " .. tostring(ecoErr))
        end
        local offerOk, offerErr = pcall(adFunnel_.flushPendingOffers, true)
        if not offerOk then
            logTo(reinitLogger, "reinit ad offer flush failed: " .. tostring(offerErr))
        end
        if not persistEventQueue() then
            logTo(reinitLogger, "reinit event queue persist failed after economy/ad flush")
        end
        if not flushAutomaticStorage() then
            logTo(reinitLogger, "reinit storage flush failed after economy/ad flush")
        end
    end

    local storage = state_.storage
    if not storage or state_.persistentStorageAvailable then
        local storageError
        storage, storageError = MakerAutoStorage.New({ logger = function(message) logTo(options.logger, message) end })
        if not storage then error(storageError) end
    end
    if type(transport.Start) == "function" then transport.Start(options.transportOptions) end
    local previousScripts = state_.scriptRequests
    local previousActive = state_.activeFlush
    local previousEnd = state_.activeEndFlush
    local previousAd = state_.activeAdFlush
    local previousConfigRequestHandle = state_.configFetchRequestHandle
    local previousTransport = state_.transport
    state_.activeFlush = nil
    state_.activeEndFlush = nil
    state_.activeAdFlush = nil
    state_.flushing = false
    state_.lifecycleGeneration = state_.lifecycleGeneration + 1
    if previousActive then cancelTransportRequest(previousTransport, previousActive.handle) end
    if previousEnd then cancelTransportRequest(previousTransport, previousEnd.handle) end
    if previousAd then cancelTransportRequest(previousTransport, previousAd.handle) end
    if previousConfigRequestHandle then cancelTransportRequest(previousTransport, previousConfigRequestHandle) end
    if state_.scheduler and state_.scheduler ~= options._scheduler and type(state_.scheduler.Shutdown) == "function" then
        state_.scheduler:Shutdown()
    elseif state_.scheduler and type(state_.scheduler.Cancel) == "function" then
        for _, handle in pairs({ state_.configFetchTimeoutHandle, state_.configFetchRetryHandle, state_.initWatchdogHandle }) do
            state_.scheduler:Cancel(handle)
        end
    end
    if state_.storage and state_.storage ~= storage then
        state_.storage:Shutdown()
    end
    state_.baseUrl = options.baseUrl or CONST.DEFAULT_BASE_URL
    local cloudBase = type(options.cloudBaseUrl) == "string" and adFunnel_.trimText(options.cloudBaseUrl) or ""
    state_.cloudBaseUrl = cloudBase ~= "" and cloudBase or nil
    state_.gameKey = options.gameKey
    state_.appVersion = options.appVersion
    state_.experimentIntegrationVersion = integrationVersion
    -- Maker is a runtime property of this SDK, not an application option.
    -- Ignore legacy `platform` input so older integrations keep working while
    -- current clients always emit the canonical storage value.
    state_.platform = "maker"
    state_.timezone = options.timezone
    state_.device = options.device or {}
    state_.isDebug = options.isDebug == true
    state_.logger = options.logger
    state_.transport = transport
    state_.maxBatchSize = maxBatch
    state_.maxQueueSize = maxQueue
    state_.maxPendingFlushCallbacks = maxCallbacks
    state_.flushIntervalMs = interval
    state_.flushTimeoutMs = timeout
    state_.clock = type(options.nowMs) == "function" and options.nowMs or nowMs
    state_.preloadConfigFiles = options.preloadConfigFiles ~= false
    state_.sessionId = nextSessionId
    state_.sessionStartMs = clockMs()
    state_.foregroundTimeMs = 0
    state_.sessionForegroundStartMs = 0
    resetSessionState()
    state_.sessionHasEnd = false
    state_.sessionCheckpointForegroundMs = 0
    state_.sessionCheckpointWritten = false
    state_.sessionCheckpointEnded = false
    state_.sessionCheckpointFailures = 0
    state_.sessionCheckpointNextRetryAtMs = nil
    state_.sessionCoveredDurationMs = 0
    state_.sessionAckedEndDurationMs = 0
    state_.sessionAckedTerminalEnd = false
    state_.pendingRecoveryCheckpoint = nil
    state_.pendingRecoveryEventId = nil
    state_.pendingCheckpointReconcile = false
    state_.sessionHeartbeatEnabled = options.autoSessionHeartbeat ~= false
    state_.sessionHeartbeatEmitted = false
    local idleTimeout = tonumber(options.sessionIdleTimeoutMs)
    state_.sessionIdleTimeoutMs = (idleTimeout and idleTimeout > 0) and math.floor(idleTimeout) or CONST.DEFAULT_SESSION_IDLE_TIMEOUT_MS
    state_.sessionSnapshotSeq = 0
    state_.sessionSeq = 1
    state_.backgroundEnteredAtMs = nil
    state_.sessionHasBackgroundSnapshot = false
    state_.sessionHeartbeatLastForegroundMs = 0
    state_.sessionEndEventsThisRun = {}
    state_.userId = nil
    state_.isOldUser = nil
    state_.initialIsOldUser = options.isOldUser
    state_.oldUserStateUserId = nil
    state_.oldUserPendingWrite = false
    state_.userCreatedAt = nil
    state_.userCreatedLocalAt = nil
    state_.accountUserId = nil
    state_.accountUserCreatedAt = nil
    state_.prefetchedMakerUserId = nil
    state_.contextId = nil
    state_.config = nil
    state_.configFiles = {}
    state_.configFileRequests = {}
    state_.scripts = {}
    state_.scriptRequests = {}
    state_.ddaControllers = {}
    state_.queue = {}
    state_.flushableEvents = 0
    state_.eventQueueStorage = nil
    state_.pendingTracks = {}
    state_.lifecycleFlushPending = false
    state_.pendingEndSnapshot = nil
    state_.pendingAdFlush = false
    state_.adPriorityHandled = {}
    state_.adOfferPending = {}
    state_.adOfferLastSeenAtMs = {}
    state_.adOfferOrder = 0
    state_.currencyDeferredSummaries = {}
    state_.leaderboardBestCache = {}
    state_.leaderboardSubmitSeq = 0
    state_.cloudEtagCache = {}
    state_.cloudEtagOrder = {}
    state_.backgroundWillSnapshotPending = false
    state_.pendingIdleRotation = false
    state_.pendingIdleRotationNextRetryAtMs = nil
    state_.pendingIdleRotationSkipSnapshot = false
    state_.customEventCounts = {}
    state_.ordinaryEventCounts = {}
    state_.eventQuota = nil
    state_.eventGuardDiagnosticKeys = {}
    state_.eventGuardDiagnosticCount = 0
    state_.reachedMilestoneKeys = {}
    state_.pendingMilestoneKeys = {}
    adFunnel_.economy.resetSessionState()
    state_.currencyLifetimeTotals = {}
    state_.currencyTotalsDirty = false
    state_.rewardAdInFlightCount = 0
    state_.rewardAdInFlightSinceMs = nil
    state_.rewardAdInFlightGeneration = (state_.rewardAdInFlightGeneration or 0) + 1
    state_.reportedAdTrackIds = {}
    state_.reportedAdTrackOrder = {}
    state_.showRewardVideoAdDeprecatedLogged = false
    state_.consecutiveFlushFailures = 0
    state_.queuePersistenceDirty = false
    state_.milestoneMarkersDirty = false
    state_.deferredMilestoneAcks = {}
    state_.queueEventsSincePersist = 0
    state_.lastQueuePersistAtMs = clockMs()
    state_.flushing = false
    state_.activeFlush = nil
    state_.flushSequence = 0
    state_.flushRequested = false
    state_.pendingFlushCallbacks = {}
    state_.pendingFlushAccepted = 0
    state_.pendingFlushRejected = 0
    state_.nextAutoFlushAtMs = nil
    state_.retryFlushAtMs = nil
    state_.storageReady = false
    state_.initializationComplete = false
    state_.fetchConfigRequested = options.autoFetch ~= false
    state_.pendingFetchConfigCallbacks = {}
    state_.configFetchCallbacks = {}
    state_.configFetchBodies = {}
    state_.configFetchBody = nil
    state_.configFetchInFlight = false
    state_.configFetchAttempt = 0
    state_.configFetchRetryHandle = nil
    state_.configFetchRequestHandle = nil
    state_.configFetchTimeoutHandle = nil
    state_.initWatchdogHandle = nil
    state_.initDiagnosticReported = false
    state_.tapDbContextLinkAttempted = false
    state_.tapDbContextLinkProperties = nil
    state_.tapDbContextLinkNextCheckAtMs = 0
    state_.tapDbContextLinkDiscoveryUntilMs = 0
    state_.gamealgoStandardReportingEnabled = true
    state_.gamealgoCustomReportingEnabled = true
    state_.tapdbStandardReportingEnabled = false
    state_.tapdbCustomReportingEnabled = false
    state_.directCompleted = {}
    state_.directCompletedRing = {}
    state_.directCompletedNext = 1
    state_.tapdbAttemptedKeys = {}
    state_.tapdbAttemptedRing = {}
    state_.tapdbAttemptedNext = 1
    state_.pendingFlushSkipped = 0
    state_.pendingFlushTapdbAttempted = 0
    -- Keep the Maker account separate from the locally persisted SDK identity.
    -- Config diagnostics can use it even when local storage is unavailable.
    state_.prefetchedMakerUserId = options.accountUserId or resolveMakerUserId()
    ensureAutomaticUpdateDriver()
    state_.scheduler = options._scheduler or MakerAutoStorage.NewScheduler({
        logger = log,
        nowMs = state_.clock,
        externallyDriven = state_.internalUpdateSubscribed,
    })
    state_.storage = storage
    state_.persistentStorageAvailable = storage:Diagnostics().persistentStorageAvailable == true
    local initGeneration = state_.lifecycleGeneration
    if state_.fetchConfigRequested and state_.scheduler and type(state_.scheduler.Schedule) == "function" then
        state_.initWatchdogHandle = state_.scheduler:Schedule(CONST.INIT_WATCHDOG_MS, function()
            if initGeneration == state_.lifecycleGeneration then reportInitTimeout() end
        end)
    end
    storage:OnReady(function()
        if initGeneration ~= state_.lifecycleGeneration or state_.storage ~= storage then
            log("stale storage ready callback ignored (SDK reinitialized)")
            return
        end
        completeInitialization(options)
    end)
    for _, request in pairs(previousScripts) do request.cancel() end
    return GameAlgo
end

local beginNextConfigFetch
local function finishConfigFetch(request, error, config)
    if state_.configFetchBody ~= request then return end
    local owner = request.owner
    local generation = state_.lifecycleGeneration
    state_.configFetchInFlight = false
    state_.configFetchBody = nil
    state_.configFetchAttempt = 0
    state_.configFetchRetryHandle = nil
    state_.configFetchRequestHandle = nil
    state_.configFetchTimeoutHandle = nil
    local completed, waiting = {}, {}
    for _, entry in ipairs(state_.configFetchCallbacks) do
        table.insert(entry.owner == owner and completed or waiting, entry)
    end
    state_.configFetchCallbacks = waiting
    for _, entry in ipairs(completed) do safeCallback(entry.callback, error, config) end
    if generation == state_.lifecycleGeneration then beginNextConfigFetch() end
end

local function isRetryableConfigFailure(response)
    local status = tonumber(response and response.status) or 0
    return status == 0 or status == 408 or status == 425 or status == 429 or status >= 500
end

local RUNTIME_IDENTITY_FIELDS = {
    runtimeMiniappId = true, runtimeProjectId = true,
    runtimeAppId = true, runtimeIdentitySource = true,
}

local function runtimeMiniappId(value)
    if type(value) ~= "string" then return nil end
    value = value:match("^%s*(.-)%s*$")
    if #value > 128 or not value:match("^tapmc[a-z0-9]+$") then return nil end
    return value
end

local function runtimeIdentity()
    local ok, value = pcall(function()
        if type(GetAppArgv) == "function" then return GetAppArgv("miniapp_id") end
    end)
    return { runtimeMiniappId = ok and runtimeMiniappId(value) or nil }
end

local function deviceContext()
    local device = {}
    local osNames = {
        ios = "ios", ipados = "ios", iphoneos = "ios", android = "android",
        mac = "macos", macos = "macos", macosx = "macos", darwin = "macos",
        windows = "windows", windowsnt = "windows", win32 = "windows", win64 = "windows",
        linux = "linux", harmonyos = "harmonyos", openharmony = "harmonyos", ohos = "harmonyos",
    }
    for _, name in ipairs({"GetNativePlatform", "GetPlatform"}) do
        local fn = _G[name]
        if type(fn) == "function" then
            local ok, value = pcall(fn)
            if ok and type(value) == "string" then
                local key = value:lower():gsub("[%s_-]+", "")
                if osNames[key] then device.os = osNames[key]; break end
            end
        end
    end
    -- GetOSVersion can report a macOS/Darwin description on an iPhone.
    -- Only use a version explicitly supplied by the game.
    for key, value in pairs(state_.device) do
        if not RUNTIME_IDENTITY_FIELDS[key] then device[key] = value end
    end
    for key, value in pairs(runtimeIdentity()) do device[key] = value end
    return device
end

local function configRequestBody()
    syncOldUserClassification()
    return {
        userId = state_.userId,
        userCreatedAt = state_.userCreatedAt,
        userCreatedLocalAt = state_.userCreatedLocalAt,
        isOldUser = state_.isOldUser,
        accountUserId = state_.accountUserId,
        accountUserCreatedAt = state_.accountUserCreatedAt,
        createdLocalAt = localIsoNow(),
        sessionId = state_.sessionId,
        platform = state_.platform,
        sdkVersion = SDK_VERSION,
        appVersion = state_.appVersion,
        experimentIntegrationVersion = state_.experimentIntegrationVersion,
        timezone = state_.timezone,
        device = deviceContext(),
        isDebug = state_.isDebug,
    }
end

-- Optional collections may be missing or malformed on older backends. Only
-- publish references that their public lookup/preload paths can consume.
local function configReferences(items, field)
    local valid = {}
    if type(items) == "table" then
        for _, item in ipairs(items) do
            if type(item) == "table" and type(item[field]) == "string" then table.insert(valid, item) end
        end
    end
    return valid
end

local performConfigFetchAttempt
performConfigFetchAttempt = function()
    if not state_.configFetchInFlight then return end
    state_.configFetchRetryHandle = nil
    state_.configFetchAttempt = state_.configFetchAttempt + 1
    local attempt = state_.configFetchAttempt
    local generation = state_.lifecycleGeneration
    local request = state_.configFetchBody
    local requestBody, owner = request.body, request.owner
    local scheduler = state_.scheduler
    local settled = false

    local function scheduleRetry(error)
        local delayMs = math.min(CONST.CONFIG_FETCH_RETRY_MAX_MS,
            CONST.CONFIG_FETCH_RETRY_BASE_MS * (2 ^ math.min(attempt - 1, 5)))
        local handle = scheduler ~= nil and type(scheduler.Schedule) == "function"
            and scheduler:Schedule(delayMs, function()
                if generation ~= state_.lifecycleGeneration or not state_.configFetchInFlight then return end
                if owner ~= state_.sessionAttribution then
                    -- The session changed while this retry was pending. Hand the
                    -- in-flight slot back to the queue instead of retrying.
                    finishConfigFetch(request, error, nil)
                    return
                end
                performConfigFetchAttempt()
            end) or nil
        if handle then
            state_.configFetchRetryHandle = handle
            log("config fetch failed; retrying in " .. tostring(delayMs)
                .. "ms (next attempt " .. tostring(attempt + 1) .. "): " .. tostring(error))
            return true
        end
        return false
    end

    local function completeAttempt(error, config, response)
        if generation ~= state_.lifecycleGeneration or not state_.configFetchInFlight then return end
        state_.configFetchRequestHandle = nil
        state_.configFetchTimeoutHandle = nil

        if not error then
            local contextId = type(config) == "table" and config.contextId or nil
            if type(contextId) ~= "string" or contextId == "" then
                error = "invalid config response: contextId is required"
                response = { status = 0 }
            end
        end

        if error then
            if owner ~= state_.sessionAttribution then
                -- A newer session is waiting behind this request. Stop
                -- retrying the old session and release the in-flight slot so
                -- the queue advances; the current session's response adopts
                -- any orphaned events from the previous one.
                log("config fetch aborted for stale session: " .. tostring(error))
                finishConfigFetch(request, error, nil)
                return
            end
            if isRetryableConfigFailure(response) and scheduleRetry(error) then return end
            log("config fetch failed: " .. tostring(error))
            finishConfigFetch(request, error, nil)
            return
        end
        local contextId = config.contextId
        if requestBody.userId == state_.userId then
            calibrateRegistrationFromServerTime(config.serverTime)
        end
        config.experiments = configReferences(config.experiments, "key")
        config.configFiles = configReferences(config.configFiles, "name")
        owner.contextId = contextId
        local current = owner == state_.sessionAttribution
        if current then
            local previous = state_.config
            if not previous or config.configVersion == nil or previous.configVersion ~= config.configVersion
                or previous.contextId ~= contextId then
                state_.configFileRequests = {}
                state_.configFiles = {}
            end
            state_.config = config
            state_.eventQuota = normalizeEventQuota(config)
            state_.contextId = contextId
            state_.gamealgoStandardReportingEnabled = config.gamealgoStandardReportingEnabled ~= false
            state_.gamealgoCustomReportingEnabled = config.gamealgoCustomReportingEnabled ~= false
            state_.tapdbStandardReportingEnabled = config.tapdbStandardReportingEnabled == true
            state_.tapdbCustomReportingEnabled = config.tapdbCustomReportingEnabled == true
        end
        mergeCustomEventCountBucket("pending:" .. tostring(requestBody.sessionId), "context:" .. contextId)
        mergeOrdinaryEventCountBucket("pending:" .. tostring(requestBody.sessionId), "context:" .. contextId)
        adFunnel_.mergePendingOfferBucket("pending:" .. tostring(requestBody.sessionId), "context:" .. contextId)
        bindQueuedEvents(contextId, requestBody, current)
        if current then
            local durationMs = currentSessionForegroundMs()
            local maxQueued = state_.queuePersistenceDirty and -1
                or maxSessionEndDurationInQueue(state_.sessionId, contextId)
            local maxCovered = math.max(
                state_.sessionCoveredDurationMs or 0,
                state_.sessionAckedEndDurationMs or 0,
                maxQueued
            )
            if maxCovered > state_.sessionCoveredDurationMs then
                state_.sessionCoveredDurationMs = maxCovered
            end
            if state_.sessionHasEnd or state_.sessionAckedTerminalEnd then
                if maxCovered > 0 or state_.sessionAckedTerminalEnd then
                    local targetDur = math.max(durationMs, maxCovered)
                    persistSessionCheckpoint(true, { durationMs = targetDur, coveredDurationMs = targetDur })
                end
            elseif durationMs > maxCovered then
                persistSessionCheckpoint(false)
            end
        end
        if state_.milestoneMarkersDirty then persistEventQueue() end
        if state_.initWatchdogHandle and state_.scheduler and type(state_.scheduler.Cancel) == "function" then
            state_.scheduler:Cancel(state_.initWatchdogHandle)
            state_.initWatchdogHandle = nil
        end
        reportTapDbContextLink(config, requestBody)
        if generation ~= state_.lifecycleGeneration then return end
        log("config fetched: version=" .. tostring(config.configVersion or "unknown"))
        if generation ~= state_.lifecycleGeneration then return end
        finishConfigFetch(request, nil, config)
        if generation ~= state_.lifecycleGeneration then return end
        if current and state_.config == config and state_.preloadConfigFiles then
            for _, file in ipairs(config.configFiles or {}) do
                if state_.config ~= config then return end
                if not state_.configFiles[file.name] then GameAlgo.FetchConfigFile(file.name, nil) end
            end
            local canExecute = #config.experiments > 0 and LuaScriptRuntime.CanEnforceLimit()
            for _, experiment in ipairs(config.experiments) do
                if state_.config ~= config then return end
                if canExecute and type(experiment.script) == "table" then
                    GameAlgo.FetchScript(experiment.script, function(scriptError)
                        if scriptError then
                            log("script preload failed: name=" .. tostring(experiment.script.name)
                                .. ", versionId=" .. tostring(experiment.script.versionId)
                                .. ", error=" .. tostring(scriptError))
                        end
                    end)
                end
            end
        end
        if generation == state_.lifecycleGeneration then
            startFlush(false)
            sendEndSnapshot()
            sendAdBatch()
        end
    end

    local requestTimeoutHandle = nil
    local requestHandle = httpRequest("POST", "/v1/config", requestBody, function(error, config, response)
        if settled or generation ~= state_.lifecycleGeneration then return end
        settled = true
        if requestTimeoutHandle and scheduler and type(scheduler.Cancel) == "function" then
            scheduler:Cancel(requestTimeoutHandle)
        end
        completeAttempt(error, config, response)
    end)

    -- Maker normally applies its own HTTP timeout, but this independent guard
    -- also recovers when the engine never invokes either request callback.
    if not settled and generation == state_.lifecycleGeneration and state_.configFetchInFlight then
        state_.configFetchRequestHandle = requestHandle
        if scheduler and type(scheduler.Schedule) == "function" then
            requestTimeoutHandle = scheduler:Schedule(CONST.CONFIG_FETCH_TIMEOUT_MS, function()
                if settled or generation ~= state_.lifecycleGeneration or not state_.configFetchInFlight then return end
                settled = true
                state_.configFetchRequestHandle = nil
                state_.configFetchTimeoutHandle = nil
                cancelTransportRequest(state_.transport, requestHandle)
                completeAttempt("config request timed out after " .. tostring(CONST.CONFIG_FETCH_TIMEOUT_MS) .. "ms", nil, {
                    status = 0,
                })
            end)
            if not settled then state_.configFetchTimeoutHandle = requestTimeoutHandle end
        end
    end
end

beginNextConfigFetch = function()
    if state_.configFetchInFlight or #state_.configFetchBodies == 0 then return end
    local nextRequest = table.remove(state_.configFetchBodies, 1)
    if nextRequest.body and nextRequest.body.userCreatedAt == nil
        and nextRequest.body.userId == state_.userId
        and state_.userCreatedAt ~= nil then
        nextRequest.body.userCreatedAt = state_.userCreatedAt
        nextRequest.body.userCreatedLocalAt = state_.userCreatedLocalAt
    end
    state_.configFetchBody = nextRequest
    state_.configFetchInFlight = true
    state_.configFetchAttempt = 0
    performConfigFetchAttempt()
end

--- Fetches the current session configuration and joins a request already in progress.
---@param callback function|nil Receives (error, config) for the requesting session.
function GameAlgo.FetchConfig(callback)
    if not state_.storageReady then
        state_.fetchConfigRequested = true
        if type(callback) == "function" then table.insert(state_.pendingFetchConfigCallbacks, callback) end
        return
    end
    ensureIdentity()
    if type(callback) == "function" then
        table.insert(state_.configFetchCallbacks, { owner = state_.sessionAttribution, callback = callback })
    end
    local owner = state_.sessionAttribution
    if state_.configFetchBody and state_.configFetchBody.owner == owner then return end
    for _, request in ipairs(state_.configFetchBodies) do
        if request.owner == owner then return end
    end
    table.insert(state_.configFetchBodies, { owner = owner, body = configRequestBody() })
    beginNextConfigFetch()
end


--- Fetches and verifies an immutable script. Callers waiting for the same
--- version and digest share one download and one verification.
---@param script table Script reference with name, versionId, hash and URL.
---@param callback function|nil Receives (error, file) on completion or supersession.
function GameAlgo.FetchScript(script, callback)
    if type(script) ~= "table" then safeCallback(callback, "invalid script reference", nil); return end
    if not isLuaScript(script) then
        safeCallback(callback, "unsupported Lua SDK script type: " .. tostring(script.name), nil)
        return
    end
    local key = scriptCacheKey(script)
    if not key then safeCallback(callback, "script versionId is required", nil); return end
    if type(script.hash) ~= "string" or script.hash == "" then safeCallback(callback, "script hash is required", nil); return end
    local cached = cachedScript(script)
    if cached then safeCallback(callback, nil, copyScript(cached)); return end
    local expected = script.hash:lower()
    local previous = state_.scriptRequests[key]
    if previous and previous.hash == expected then
        if callback then table.insert(previous.callbacks, callback) end
        return
    end

    local generation = state_.lifecycleGeneration
    local requests, transport = state_.scriptRequests, state_.transport
    local diskKey, legacyKey = scriptStorageKey(script), legacyScriptStorageKey(script)
    local url = script.url
    if type(url) == "string" and url:sub(1, 2) == "//" then
        url = (state_.baseUrl:match("^([%a]+):") or "https") .. ":" .. url
    elseif type(url) == "string" and url:sub(1, 1) == "/" then
        url = trimSlash(state_.baseUrl) .. url
    end
    local file = { name = script.name, versionId = script.versionId, contentType = script.contentType, hash = script.hash }
    local request = { hash = expected, callbacks = { callback } }
    requests[key] = request
    local function current() return state_.lifecycleGeneration == generation and requests[key] == request end
    local function finish(error, content)
        if not request.callbacks then return end
        if not current() then error = "stale script response" end
        if requests[key] == request then requests[key] = nil end
        local callbacks = request.callbacks
        request.callbacks = nil
        if not error then
            file.content = content
            state_.scripts[key] = file
            storageSet(diskKey, content)
        end
        for _, waiter in ipairs(callbacks) do safeCallback(waiter, error, not error and copyScript(file) or nil) end
    end
    function request.cancel()
        if request.hashTask then request.hashTask:Cancel() end
        cancelTransportRequest(transport, request.handle)
        finish("stale script response")
    end
    if previous then previous.cancel() end
    if not current() then return end

    local function verify(content, nextStep)
        if type(content) ~= "string" then finish("invalid script content"); return end
        local task = Sha256.hashAsync(content, state_.scheduler, function(error, digest)
            if not current() then finish("stale script response"); return end
            if error then finish(error); return end
            if digest == expected then finish(nil, content); return end
            if nextStep then nextStep() else finish("script hash mismatch: expected " .. expected .. ", got " .. digest) end
        end)
        if task then request.hashTask = task end
    end
    local function download()
        if type(url) ~= "string" or url == "" then finish("script url is required"); return end
        request.handle = rawHttpRequest("GET", url, function(error, response)
            if not current() then finish("stale script response"); return end
            if error then finish(error); return end
            verify(response and response.body or "")
        end)
    end
    local persisted = storageGet(diskKey) or storageGet(legacyKey)
    if type(persisted) == "string" and persisted ~= "" then verify(persisted, download) else download() end
end

--- Downloads a named file from the active config revision. Concurrent callers
--- share its result. A superseded revision or session completes with an error.
---@param name string Config file name.
---@param callback function|nil Receives (error, file).
function GameAlgo.FetchConfigFile(name, callback)
    if type(name) ~= "string" or name == "" or name:find("..", 1, true) then
        safeCallback(callback, "invalid config file name", nil)
        return
    end
    local requests = state_.configFileRequests
    local waiters = requests[name]
    if waiters then
        if callback then table.insert(waiters, callback) end
        return
    end
    waiters = { callback }
    requests[name] = waiters
    httpRequest("GET", "/v1/config-files/" .. urlEncode(name), nil, function(error, _, response)
        requests[name] = nil
        local file
        if state_.configFileRequests ~= requests then
            error = "stale config file response"
        elseif not error then
            file = { name = name, content = response and response.body or "" }
            state_.configFiles[name] = file
        end
        if error then log("config file fetch failed: " .. name .. " " .. tostring(error)) end
        for _, waiter in ipairs(waiters) do safeCallback(waiter, error, file) end
    end)
end

--- Enqueues an event for the current identity and schedules its local checkpoint.
---@param eventType string Wire event type.
---@param payload table|nil JSON-serializable event properties.
---@return boolean accepted
---@return string|nil error
function GameAlgo.Track(eventType, payload)
    if not eventType or eventType == "" then return false end
    local payloadCopy, payloadError = preparePayload(payload)
    if payloadError then
        log("event rejected: " .. tostring(eventType) .. " " .. tostring(payloadError))
        return false, payloadError
    end
    if not state_.storageReady then
        local queueError = queueAdmissionError(eventType, #state_.pendingTracks)
        if queueError then
            log("event rejected: " .. tostring(eventType) .. " " .. queueError)
            return false, queueError
        end
        if eventType == "milestone"
            and type(payloadCopy.milestoneType) == "string" and payloadCopy.milestoneType ~= ""
            and type(payloadCopy.milestonePoint) == "string" and payloadCopy.milestonePoint ~= "" then
            for _, pending in ipairs(state_.pendingTracks) do
                if pending.eventType == "milestone"
                    and pending.payload.milestoneType == payloadCopy.milestoneType
                    and pending.payload.milestonePoint == payloadCopy.milestonePoint then
                    return false, "duplicate milestone"
                end
            end
        end
        local ordinaryAccepted, ordinaryError = consumeOrdinaryEventQuota(eventType, false)
        if not ordinaryAccepted then
            log("event rejected: " .. tostring(eventType) .. " " .. tostring(ordinaryError))
            return false, ordinaryError
        end
        local quotaAccepted, quotaError = consumeCustomEventQuota(eventType)
        if not quotaAccepted then
            log("event rejected: " .. tostring(eventType) .. " " .. tostring(quotaError))
            return false, quotaError
        end
        consumeOrdinaryEventQuota(eventType, true)
        table.insert(state_.pendingTracks, {
            eventType = eventType,
            payload = payloadCopy,
            timestamp = isoNow(),
            createdLocalAt = localIsoNow(),
            occurredAtMs = clockMs(),
            sessionId = state_.sessionId,
        })
        recordStandardEventCounter(eventType, payloadCopy)
        if eventType == "session_end" then state_.sessionHasEnd = true end
        return true
    end
    ensureIdentity()
    local admissionCount = outstandingEventCount()
    if eventType == "session_end" then
        -- enqueueTrack below may evict heartbeat snapshots of this session, so their slots
        -- count as free here; heartbeats of other sessions do not (see its eviction guard).
        admissionCount = admissionCount - evictableHeartbeatCount(state_.sessionId)
    end
    local queueError = queueAdmissionError(eventType, admissionCount)
    if queueError then
        log("event rejected: " .. tostring(eventType) .. " " .. queueError)
        return false, queueError
    end
    local prepared, key, durable, duplicate = prepareMilestone(
        eventType,
        payloadCopy,
        clockMs()
    )
    if duplicate then return false, "duplicate milestone" end
    local ordinaryAccepted, ordinaryError = consumeOrdinaryEventQuota(eventType, false)
    if not ordinaryAccepted then
        log("event rejected: " .. tostring(eventType) .. " " .. tostring(ordinaryError))
        return false, ordinaryError
    end
    local quotaAccepted, quotaError = consumeCustomEventQuota(eventType)
    if not quotaAccepted then
        log("event rejected: " .. tostring(eventType) .. " " .. tostring(quotaError))
        return false, quotaError
    end
    consumeOrdinaryEventQuota(eventType, true)
    local tracked, trackError, trackedEvent = enqueueTrack(eventType, prepared, nil, nil, false, nil, false,
        eventType == "session_end" and { allowEvictHeartbeat = true } or nil)
    if not tracked then
        log("event rejected: " .. tostring(eventType) .. " " .. tostring(trackError))
        return false, trackError
    end
    recordStandardEventCounter(eventType, prepared)
    if eventType == "session_end" then
        state_.sessionHeartbeatEmitted = true
        state_.sessionHeartbeatLastForegroundMs = currentSessionForegroundMs()
        finalizeSessionEndCheckpoint(trackedEvent, true, sessionEndEventDurationMs(trackedEvent), false)
    end
    if key then
        rememberMilestone(key, durable)
        persistEventQueue()
    end
    if eventType == "ad_view" then
        adFunnel_.flushInternal(nil, false)
    elseif state_.contextId and state_.contextId ~= ""
        and not state_.activeFlush
        and (#state_.queue >= state_.maxBatchSize
            or (state_.nextAutoFlushAtMs and clockMs() >= state_.nextAutoFlushAtMs)) then
        startFlush(false)
    end
    return true, nil
end

function GameAlgo.TrackEvent(name, payload)
    local eventType = tostring(name or "")
    if eventType ~= "" and eventType:sub(1, 1) ~= "_" then
        eventType = "_" .. eventType
    end
    return GameAlgo.Track(eventType, payload)
end

function GameAlgo.TrackLevelStart(payload)
    return GameAlgo.Track("level_start", payload)
end

function GameAlgo.TrackLevelEnd(payload)
    return GameAlgo.Track("level_end", payload)
end

function GameAlgo.TrackMilestone(milestoneType, milestonePoint, payload)
    local merged, payloadError = preparePayload(payload)
    if payloadError then return false, payloadError end
    merged.milestoneType = milestoneType
    merged.milestonePoint = milestonePoint
    return GameAlgo.Track("milestone", merged)
end

function GameAlgo.ExtractAdTrackId(result)
    if type(result) ~= "table" then return nil end
    local direct = nonEmptyString(result.trackId or result.track_id)
    if direct then return direct end

    local extra = decodeJsonObject(result.extra)
    if extra then
        local trackId = nonEmptyString(extra.trackId or extra.track_id)
        if trackId then return trackId end
    end

    local message = decodeJsonObject(result.msg or result.message)
    if message then
        local trackId = nonEmptyString(message.trackId or message.track_id)
        if trackId then return trackId end
    end
    return nil
end

local function validAdPlacementId(adPlacementId)
    return type(adPlacementId) == "string" and #adPlacementId == 36
        and adPlacementId:match("^gap_[a-f0-9]+$") ~= nil
end

function adFunnel_.shallowCopy(source)
    local result = {}
    if type(source) == "table" then
        for k, v in pairs(source) do result[k] = v end
    end
    return result
end

function adFunnel_.trimText(value)
    if type(value) ~= "string" then return "" end
    return value:match("^%s*(.-)%s*$") or ""
end

function adFunnel_.truncateUtf8Bytes(str, maxBytes)
    if type(str) ~= "string" or maxBytes <= 0 then return "" end
    if #str <= maxBytes then return str end
    local n = maxBytes
    while n > 0 do
        local b = str:byte(n)
        if b < 128 then
            return str:sub(1, n)
        elseif b >= 192 then
            local charLen = (b >= 240 and 4) or (b >= 224 and 3) or 2
            if n + charLen - 1 <= maxBytes then
                return str:sub(1, n + charLen - 1)
            end
            return str:sub(1, n - 1)
        end
        n = n - 1
    end
    return ""
end

function adFunnel_.truncateErrorMessage(value)
    if type(value) ~= "string" then return nil end
    local trimmed = adFunnel_.trimText(value)
    if trimmed == "" then return nil end
    -- Scrub sensitive tokens and URL query/fragment parameters before truncation, matching Performance.scrub.
    local clean = trimmed:gsub("[hH][tT][tT][pP][sS]?://[^%s)]+", function(url) return (url:gsub("[?#].*", "")) end)
    clean = clean
        :gsub("[gG][aA]_[lL][iI][vV][eE]_[%w_-]+", "[redacted]")
        :gsub("[gG][aA]_[tT][eE][sS][tT]_[%w_-]+", "[redacted]")
        :gsub("[gG][aA]_[aA][dD][mM][iI][nN]_[%w_-]+", "[redacted]")
        :gsub("[gG][aA]_[oO][rR][gG]_[%w_-]+", "[redacted]")
        :gsub("[gG][aA]_[sS][eE][tT][uU][pP]_[%w_-]+", "[redacted]")
        :gsub("[gG][aA]_[gG][aA][mM][eE]_[%w_-]+", "[redacted]")
        :gsub("[bB][eE][aA][rR][eE][rR]%s+[^%s,;]+", "Bearer [redacted]")
    return adFunnel_.truncateUtf8Bytes(clean, adFunnel_.MAX_ERROR_MESSAGE_LENGTH)
end

function adFunnel_.classifyFailReason(errorCode, message)
    local lower = type(message) == "string" and message:lower() or ""
    if errorCode == 1004 or tostring(errorCode) == "1004"
        or lower:find("no fill", 1, true)
        or lower:find("no ad", 1, true)
        or lower:find("无广告", 1, true)
        or lower:find("无合适广告", 1, true) then
        return "no_fill"
    end
    if lower:find("timeout", 1, true) or lower:find("timed out", 1, true) or lower:find("超时", 1, true) then
        return "load_timeout"
    end
    if lower:find("abort", 1, true) or lower:find("cancel", 1, true) then
        return "cancelled"
    end
    if lower:find("unavailable", 1, true) or lower:find("not supported", 1, true) or lower:find("不支持", 1, true) then
        return "host_unavailable"
    end
    if lower:find("busy", 1, true) or lower:find("already showing", 1, true) then
        return "busy"
    end
    return "show_failed"
end

function adFunnel_.recordReportedTrackId(trackId)
    if type(trackId) ~= "string" or trackId == "" then return true end
    if state_.reportedAdTrackIds[trackId] then return false end
    state_.reportedAdTrackIds[trackId] = true
    table.insert(state_.reportedAdTrackOrder, trackId)
    if #state_.reportedAdTrackOrder > 128 then
        local oldest = table.remove(state_.reportedAdTrackOrder, 1)
        if oldest then state_.reportedAdTrackIds[oldest] = nil end
    end
    return true
end

function adFunnel_.extractErrorInfo(source)
    if type(source) == "table" then
        local code = source.errorCode or source.errCode or source.code or source.errno
        if type(code) ~= "string" and type(code) ~= "number" then code = nil end
        local msg = adFunnel_.truncateErrorMessage(source.errorMessage or source.errMsg or source.msg or source.message)
        return code, msg
    end
    if type(source) == "string" then
        return nil, adFunnel_.truncateErrorMessage(source)
    end
    return nil, nil
end

local function setAdFields(payload, adPlacementId, revenue, network, fallbackAdType)
    if validAdPlacementId(adPlacementId) then
        payload.placement, payload.adType, payload.currency = nil, nil, nil
        payload.adPlacementId = adPlacementId
        if revenue ~= nil then payload.revenue = revenue end
    else
        local rawId = adFunnel_.truncateUtf8Bytes(adFunnel_.trimText(adPlacementId), 128)
        payload.adPlacementId = nil
        payload.adPlacementUnregistered = true
        if rawId ~= "" then payload.invalidAdPlacementId = rawId end
        if adFunnel_.trimText(payload.placement) == "" then
            payload.placement = rawId ~= "" and rawId or "未登记广告位"
        end
        if adFunnel_.trimText(payload.adType) == "" then
            payload.adType = fallbackAdType or "unknown"
        end
        if revenue ~= nil then payload.revenue = revenue end
        log("ad event using unregistered placement fallback; invalid adPlacementId="
            .. (rawId ~= "" and rawId or "<empty>"))
    end
    if network and network ~= "" then payload.network = network end
end

function adFunnel_.offerPlacementKey(adPlacementId, payload)
    if validAdPlacementId(adPlacementId) then return adPlacementId end
    local rawId = adFunnel_.truncateUtf8Bytes(adFunnel_.trimText(adPlacementId), 128)
    if rawId ~= "" then return "fallback:" .. rawId end
    local name = type(payload) == "table" and adFunnel_.trimText(payload.placement) or ""
    return "fallback:" .. (name ~= "" and name or "未登记广告位")
end

function adFunnel_.offerContextPrefix()
    if state_.contextId and state_.contextId ~= "" then
        return "context:" .. tostring(state_.contextId)
    end
    return "pending:" .. tostring(state_.sessionId)
end

function adFunnel_.mergePendingOfferBucket(fromPrefix, toPrefix)
    if not fromPrefix or not toPrefix or fromPrefix == toPrefix then return end
    local prefix = fromPrefix .. "\0"
    local moved = {}
    for key, entry in pairs(state_.adOfferPending) do
        if key:sub(1, #prefix) == prefix then
            table.insert(moved, { oldKey = key, suffix = key:sub(#prefix + 1), entry = entry })
        end
    end
    for _, item in ipairs(moved) do
        state_.adOfferPending[item.oldKey] = nil
        local nextKey = toPrefix .. "\0" .. item.suffix
        local existing = state_.adOfferPending[nextKey]
        if existing then
            existing.count = math.min(adFunnel_.MAX_OFFER_COUNT, existing.count + item.entry.count)
            if item.entry.firstAtMs and (not existing.firstAtMs or item.entry.firstAtMs < existing.firstAtMs) then
                existing.firstAtMs = item.entry.firstAtMs
            end
        else
            state_.adOfferPending[nextKey] = item.entry
        end
    end
end

function adFunnel_.nextDueOfferAtMs()
    local earliest = nil
    for _, entry in pairs(state_.adOfferPending) do
        local dueAt = entry.nextRetryAtMs or ((entry.firstAtMs or clockMs()) + adFunnel_.AGGREGATE_WINDOW_MS)
        if earliest == nil or dueAt < earliest then earliest = dueAt end
    end
    return earliest
end

function adFunnel_.tableCount(tbl)
    local count = 0
    for _ in pairs(tbl) do count = count + 1 end
    return count
end

function adFunnel_.pruneLastSeen(currentTime)
    if adFunnel_.tableCount(state_.adOfferLastSeenAtMs) < adFunnel_.MAX_LAST_SEEN then return end
    local kept = {}
    local keptCount = 0
    for key, ts in pairs(state_.adOfferLastSeenAtMs) do
        if currentTime >= ts and (currentTime - ts) < adFunnel_.DEBOUNCE_MS then
            kept[key] = ts
            keptCount = keptCount + 1
        end
    end
    if keptCount >= adFunnel_.MAX_LAST_SEEN then
        state_.adOfferLastSeenAtMs = {}
    else
        state_.adOfferLastSeenAtMs = kept
    end
end

function adFunnel_.enqueueAdOffer(entry, offerPayload)
    if state_.storageReady then
        local ok, err = enqueueTrack("ad_offer", offerPayload, entry.timestamp, entry.createdLocalAt, false, entry.owner)
        if ok ~= true then
            log("event rejected: ad_offer " .. tostring(err))
        end
        return ok, err
    end
    local admissionErr = queueAdmissionError("ad_offer", #state_.pendingTracks)
    if admissionErr then
        log("event rejected: ad_offer " .. tostring(admissionErr))
        return false, admissionErr
    end
    table.insert(state_.pendingTracks, {
        eventType = "ad_offer",
        payload = offerPayload,
        timestamp = entry.timestamp or isoNow(),
        createdLocalAt = entry.createdLocalAt or localIsoNow(),
        occurredAtMs = entry.firstAtMs or clockMs(),
        sessionId = (entry.owner and entry.owner.sessionId) or state_.sessionId,
        owner = entry.owner,
    })
    return true, nil
end

function adFunnel_.flushPendingOffers(force)
    if next(state_.adOfferPending) == nil then return end
    local currentTime = clockMs()
    local entries = {}
    local remaining = {}
    for key, entry in pairs(state_.adOfferPending) do
        local firstAt = entry.firstAtMs or currentTime
        local due
        if force == true then
            due = true
        elseif entry.nextRetryAtMs ~= nil then
            due = currentTime >= entry.nextRetryAtMs
        else
            due = currentTime < firstAt or (currentTime - firstAt) >= adFunnel_.AGGREGATE_WINDOW_MS
        end
        if due then
            table.insert(entries, { key = key, entry = entry })
        else
            remaining[key] = entry
        end
    end
    if #entries == 0 then return end
    state_.adOfferPending = remaining
    -- Prevent enqueueTrack inside this loop from triggering a premature HTTP
    -- flush after only the first due placement; caller flushes the whole batch.
    state_.nextAutoFlushAtMs = nil
    table.sort(entries, function(a, b) return (a.entry.order or 0) < (b.entry.order or 0) end)
    for _, item in ipairs(entries) do
        local offerPayload = adFunnel_.shallowCopy(item.entry.payload)
        offerPayload.offerCount = item.entry.count
        if adFunnel_.enqueueAdOffer(item.entry, offerPayload) ~= true then
            if state_.adOfferPending[item.key] == nil then
                item.entry.nextRetryAtMs = currentTime + adFunnel_.RETRY_BACKOFF_MS
                state_.adOfferPending[item.key] = item.entry
            end
        end
    end
    if next(state_.adOfferPending) ~= nil then
        local nextDue = adFunnel_.nextDueOfferAtMs()
        if nextDue and (not state_.nextAutoFlushAtMs or nextDue < state_.nextAutoFlushAtMs) then
            state_.nextAutoFlushAtMs = nextDue
        end
    end
end

--- Records a visible, currently triggerable ad placement entry with built-in
--- short-window debounce and per-flush in-memory offerCount aggregation.
---@param adPlacementId string Registered placement ID.
---@param payload table|nil Optional extra payload fields.
---@return boolean accepted
---@return string|nil error
function GameAlgo.TrackAdOffer(adPlacementId, payload, extra)
    if adPlacementId == GameAlgo then
        adPlacementId, payload = payload, extra
    end
    if payload ~= nil and type(payload) ~= "table" then
        return false, "payload must be a table or nil"
    end
    local increment = 1
    if type(payload) == "table" and payload.offerCount ~= nil then
        local count = payload.offerCount
        if type(count) ~= "number" or count ~= count or count < 1 or count > adFunnel_.MAX_OFFER_COUNT or count % 1 ~= 0 then
            return false, "offerCount must be an integer between 1 and " .. tostring(adFunnel_.MAX_OFFER_COUNT)
        end
        increment = count
    end

    -- Check 1s debounce BEFORE preparePayload() so per-frame hot-path calls skip deep-copy & cjson.encode.
    -- Note: debounced calls within the 1s window return (true, nil) immediately without validating payload.
    local placementKey = adFunnel_.offerPlacementKey(adPlacementId, payload)
    local currentTime = clockMs()
    local lastSeen = state_.adOfferLastSeenAtMs[placementKey]
    if lastSeen ~= nil and currentTime >= lastSeen and (currentTime - lastSeen) < adFunnel_.DEBOUNCE_MS then
        return true, nil
    end

    local merged, payloadError = preparePayload(payload)
    if payloadError then return false, payloadError end
    merged.offerCount = nil

    local bucketKey = adFunnel_.offerContextPrefix() .. "\0" .. placementKey
    local existing = state_.adOfferPending[bucketKey]
    if existing then
        if existing.count + increment > adFunnel_.MAX_OFFER_COUNT then
            local overflowPayload = adFunnel_.shallowCopy(existing.payload)
            overflowPayload.offerCount = existing.count
            state_.adOfferPending[bucketKey] = nil
            local overflowTracked, overflowErr = adFunnel_.enqueueAdOffer(existing, overflowPayload)
            if overflowTracked ~= true then
                state_.adOfferPending[bucketKey] = existing
                return false, overflowErr
            end
            existing = nil
        else
            existing.count = existing.count + increment
        end
    end
    if not existing then
        if adFunnel_.tableCount(state_.adOfferPending) >= adFunnel_.MAX_PENDING_OFFERS then
            return false, "too many pending ad placements"
        end
        setAdFields(merged, adPlacementId, nil, nil, nil)
        state_.adOfferOrder = (state_.adOfferOrder or 0) + 1
        state_.adOfferPending[bucketKey] = {
            payload = merged,
            count = increment,
            firstAtMs = currentTime,
            order = state_.adOfferOrder,
            owner = adFunnel_.snapshotOwner(),
            timestamp = isoNow(),
            createdLocalAt = localIsoNow(),
        }
    end
    -- Update debounce timestamp only after acceptance so rejected calls do not suppress immediate retries.
    if state_.adOfferLastSeenAtMs[placementKey] == nil then
        adFunnel_.pruneLastSeen(currentTime)
    end
    state_.adOfferLastSeenAtMs[placementKey] = currentTime
    if state_.storageReady then
        local dueAt = currentTime + adFunnel_.AGGREGATE_WINDOW_MS
        if not state_.nextAutoFlushAtMs or dueAt < state_.nextAutoFlushAtMs then
            state_.nextAutoFlushAtMs = dueAt
        end
    end
    return true, nil
end

function adFunnel_.flushPendingOfferForPlacement(adPlacementId, payload)
    if next(state_.adOfferPending) == nil then return end
    local placementKey = adFunnel_.offerPlacementKey(adPlacementId, payload)
    local bucketKey = adFunnel_.offerContextPrefix() .. "\0" .. placementKey
    local entry = state_.adOfferPending[bucketKey]
    if not entry then return end
    state_.adOfferPending[bucketKey] = nil
    local offerPayload = adFunnel_.shallowCopy(entry.payload)
    offerPayload.offerCount = entry.count
    if adFunnel_.enqueueAdOffer(entry, offerPayload) ~= true then
        if state_.adOfferPending[bucketKey] == nil then
            state_.adOfferPending[bucketKey] = entry
        end
    end
end

function adFunnel_.queueRewardFail(owner, contextAtRequest, queueLimit, placement, payload)
    local current = state_.sessionAttribution
    if not owner or not current then return false end
    if current == owner and (not contextAtRequest or contextAtRequest == current.contextId) then
        adFunnel_.flushPendingOfferForPlacement(placement, payload)
        setAdFields(payload, placement, nil, "taptap", "reward")
        return GameAlgo.Track("ad_fail", payload)
    end
    local attribution = { userId = owner.userId, accountUserId = owner.accountUserId, sessionId = owner.sessionId,
        isDebug = owner.isDebug, contextId = contextAtRequest or owner.contextId }
    setAdFields(payload, placement, nil, "taptap", "reward")
    if current.queueKey == owner.queueKey then
        if not attribution.contextId and current.isDebug == owner.isDebug then
            attribution.contextId = current.contextId
        end
        return enqueueTrack("ad_fail", payload, nil, nil, nil, attribution)
    end
    local queue = state_.storage:EventQueue(owner.queueKey)
    local limit = queueLimit - (queueLimit >= 10 and 1 or 0)
    if #queue:Events() >= limit then return false end
    queue:Upsert(makeEvent(attribution, "ad_fail", payload))
    flushAutomaticStorage()
    return true
end

function GameAlgo.TrackAdPlacement(adPlacementId, revenue, network, payload, extra)
    if adPlacementId == GameAlgo then
        adPlacementId, revenue, network, payload = revenue, network, payload, extra
    end
    if type(revenue) ~= "number" or revenue ~= revenue or revenue == math.huge or revenue == -math.huge then
        return false, "revenue must be a finite number"
    end
    if type(network) == "table" and payload == nil then
        payload = network
        network = nil
    end
    local merged, payloadError = preparePayload(payload)
    if payloadError then return false, payloadError end
    adFunnel_.flushPendingOfferForPlacement(adPlacementId, merged)
    setAdFields(merged, adPlacementId, revenue, network, nil)
    local tracked = GameAlgo.Track("ad_view", merged)
    return tracked
end

-- A result can arrive after the player or session changes. A different user's
-- queue is replayed on their next Init, using their own transport credentials.
local function queueRewardResult(owner, contextAtRequest, queueLimit, placement, payload)
    local current = state_.sessionAttribution
    if not owner or not current then return false end
    if current == owner and (not contextAtRequest or contextAtRequest == current.contextId) then
        if not validAdPlacementId(placement)
            and (type(payload.adType) ~= "string" or (payload.adType:match("^%s*(.-)%s*$") or "") == "") then
            payload.adType = "reward"
        end
        return GameAlgo.TrackAdPlacement(placement, 0, "taptap", payload)
    end
    local attribution = { userId = owner.userId, accountUserId = owner.accountUserId, sessionId = owner.sessionId,
        isDebug = owner.isDebug, contextId = contextAtRequest or owner.contextId }
    setAdFields(payload, placement, 0, "taptap", "reward")
    if current.queueKey == owner.queueKey then
        if not attribution.contextId and current.isDebug == owner.isDebug then
            attribution.contextId = current.contextId
        end
        local queued = enqueueTrack("ad_view", payload, nil, nil, nil, attribution)
        if queued then GameAlgo.Flush(nil) end
        return queued
    end
    local queue = state_.storage:EventQueue(owner.queueKey)
    local limit = queueLimit - (queueLimit >= 10 and 1 or 0)
    if #queue:Events() >= limit then return false end
    queue:Upsert(makeEvent(attribution, "ad_view", payload))
    flushAutomaticStorage()
    return true
end

--- Tracks a native rewarded video ad close event (`ad_view`) without owning ad playback.
--- Call inside `sdk.RewardedVideoAd.onClose(result)` (or legacy callback) regardless of
--- whether `result.isEnded` is true; only grant rewards when `result.isEnded == true`.
--- Automatically extracts TapTap's `trackId`, sets `rewarded`, deduplicates repeated
--- callbacks with the same `trackId`, and triggers an immediate flush.
---@param adPlacementId string Registered `gap_*` placement ID.
---@param result table|nil Raw callback result from `sdk.RewardedVideoAd.onClose(result)`.
---@param payload table|nil Optional extra event properties.
---@return boolean accepted
---@return string|nil error
function GameAlgo.TrackRewardAdClose(adPlacementId, result, payload, extra)
    if adPlacementId == GameAlgo then
        log("TrackRewardAdClose called with colon syntax (:); prefer GameAlgo.TrackRewardAdClose(...)")
        adPlacementId, result, payload = result, payload, extra
    end
    if payload ~= nil and type(payload) ~= "table" then
        return false, "payload must be a table or nil"
    end
    local merged, payloadError = preparePayload(payload)
    if payloadError then return false, payloadError end
    merged.trackId = nil
    local trackId = GameAlgo.ExtractAdTrackId(result)
    if trackId then
        if not adFunnel_.recordReportedTrackId(trackId) then
            log("reward ad duplicate trackId ignored")
            return false, nil
        end
        merged.trackId = trackId
    end
    merged.rewarded = (type(result) == "table" and (result.isEnded == true or result.success == true))
    if not validAdPlacementId(adPlacementId)
        and (type(merged.adType) ~= "string" or adFunnel_.trimText(merged.adType) == "") then
        merged.adType = "reward"
    end
    return GameAlgo.TrackAdPlacement(adPlacementId, 0, "taptap", merged)
end

--- Tracks a pre-exposure rewarded ad failure (`ad_fail`).
--- Call inside `sdk.RewardedVideoAd.onError(err)` or when `load(cb)` returns `success == false`.
--- Accepts either an explicit snake_case reason string (e.g. `"no_fill"`, `"load_failed"`,
--- `"show_failed"`) or the raw native error table/message.
---@param adPlacementId string Registered `gap_*` placement ID.
---@param errorOrReason string|table|nil Reason code or raw error object from host.
---@param payload table|nil Optional extra event properties.
---@return boolean accepted
---@return string|nil error
function GameAlgo.TrackAdFail(adPlacementId, errorOrReason, payload, extra)
    if adPlacementId == GameAlgo then
        log("TrackAdFail called with colon syntax (:); prefer GameAlgo.TrackAdFail(...)")
        adPlacementId, errorOrReason, payload = errorOrReason, payload, extra
    end
    if payload ~= nil and type(payload) ~= "table" then
        return false, "payload must be a table or nil"
    end
    local merged, payloadError = preparePayload(payload)
    if payloadError then return false, payloadError end
    merged.trackId = nil
    merged.rewarded = nil

    local reason = "unknown"
    local errorCode, errorMessage
    if type(errorOrReason) == "string" then
        local trimmed = adFunnel_.trimText(errorOrReason)
        if trimmed ~= "" then
            if trimmed:match("^[a-z][a-z0-9_]*$") and #trimmed <= 64 then
                reason = trimmed
            else
                errorMessage = adFunnel_.truncateErrorMessage(trimmed)
                reason = adFunnel_.classifyFailReason(nil, errorMessage)
            end
        end
    elseif type(errorOrReason) == "table" then
        errorCode, errorMessage = adFunnel_.extractErrorInfo(errorOrReason)
        local explicitReason = type(errorOrReason.reason) == "string" and adFunnel_.trimText(errorOrReason.reason) or ""
        if explicitReason ~= "" and explicitReason:match("^[a-z][a-z0-9_]*$") and #explicitReason <= 64 then
            reason = explicitReason
        else
            reason = adFunnel_.classifyFailReason(errorCode, errorMessage)
        end
    elseif errorOrReason ~= nil then
        errorMessage = adFunnel_.truncateErrorMessage(tostring(errorOrReason))
        reason = adFunnel_.classifyFailReason(nil, errorMessage)
    end

    merged.reason = reason
    if errorCode ~= nil and merged.errorCode == nil then merged.errorCode = errorCode end
    if errorMessage ~= nil and merged.errorMessage == nil then merged.errorMessage = errorMessage end
    adFunnel_.flushPendingOfferForPlacement(adPlacementId, merged)
    setAdFields(merged, adPlacementId, nil, "taptap", "reward")
    return GameAlgo.Track("ad_fail", merged)
end

---@deprecated Use native `sdk.RewardedVideoAd` for loading/showing ads and call
--- `GameAlgo.TrackAdOffer` / `GameAlgo.TrackRewardAdClose` / `GameAlgo.TrackAdFail` for attribution.
--- Retained in runtime for backward compatibility with existing games on `urhox-libs` `latest`.
---@param adPlacementId string Registered placement ID.
---@param callback function|nil Receives the original Maker result once.
---@param payload table|nil Additional event properties, captured at request time.
---@return boolean accepted
---@return string|nil error
function GameAlgo.ShowRewardVideoAd(adPlacementId, callback, payload, extra)
    if not state_.showRewardVideoAdDeprecatedLogged then
        state_.showRewardVideoAdDeprecatedLogged = true
        log("ShowRewardVideoAd is deprecated; use native sdk.RewardedVideoAd with GameAlgo.TrackRewardAdClose / GameAlgo.TrackAdFail")
    end
    if adPlacementId == GameAlgo then
        log("ShowRewardVideoAd called with colon syntax (:); prefer GameAlgo.ShowRewardVideoAd(...)")
        adPlacementId, callback, payload = callback, payload, extra
    end
    if callback ~= nil and type(callback) ~= "function" then
        return false, "callback must be a function or nil"
    end
    if not validAdPlacementId(adPlacementId) then
        log("ShowRewardVideoAd called with invalid adPlacementId; preserving ad display and fallback ad_view")
    end
    local snapshot, payloadError = preparePayload(payload)
    if payloadError then return false, payloadError end
    snapshot.adElapsedMs, snapshot.adElapsedSource = nil, nil

    local owner = state_.sessionAttribution
    local contextAtRequest = owner and owner.contextId
    local queueLimit = state_.maxQueueSize
    local adClock = state_.clock or nowMs
    local function elapsedTime()
        local ok, value = pcall(adClock)
        value = ok and tonumber(value) or nil
        if type(value) == "number" and value == value and value > -math.huge and value < math.huge then
            return math.floor(value)
        end
        return nil
    end

    local requestId = randomId("ga_ad")
    local returned, accepted, received, delivered = false, nil, false, false
    local adFlightReleased = false
    local adFlightGeneration = state_.rewardAdInFlightGeneration or 0
    local function releaseAdInFlight()
        if adFlightReleased then return end
        adFlightReleased = true
        if adFlightGeneration ~= (state_.rewardAdInFlightGeneration or 0) then return end
        state_.rewardAdInFlightCount = math.max(0, (state_.rewardAdInFlightCount or 0) - 1)
        if state_.rewardAdInFlightCount == 0 then
            state_.rewardAdInFlightSinceMs = nil
        end
    end
    local firstResult
    local requestedAt, resultAt
    local function deliver()
        if delivered or not received then return end
        delivered = true
        releaseAdInFlight()
        if accepted == true then
            local trackId
            local ok, queued = pcall(function()
                trackId = GameAlgo.ExtractAdTrackId(firstResult)
                snapshot.trackId = trackId -- Never reuse a caller's stale Track ID.
                snapshot.rewarded = (type(firstResult) == "table" and firstResult.success == true)
                if requestedAt and resultAt then
                    local elapsed = resultAt - requestedAt
                    if elapsed >= 0 and elapsed <= 9007199254740991 then
                        snapshot.adElapsedMs = elapsed
                        snapshot.adElapsedSource = "request_to_result"
                    end
                end
                return queueRewardResult(owner, contextAtRequest, queueLimit, adPlacementId, snapshot)
            end)
            log("reward ad result: requestId=" .. requestId
                .. " queued=" .. tostring(ok and queued == true)
                .. " hasTrackId=" .. tostring(trackId ~= nil))
            if not ok then log("reward ad tracking failed: " .. tostring(queued)) end
            if not trackId then log("reward ad missing trackId: requestId=" .. requestId) end
        end
        safeCallback(callback, firstResult)
    end
    local function onResult(result)
        if received then
            log("reward ad duplicate callback ignored: requestId=" .. requestId)
            return
        end
        resultAt = elapsedTime()
        received, firstResult = true, result
        if returned then deliver() end
    end

    local hostUnavailable = false
    state_.rewardAdInFlightCount = (state_.rewardAdInFlightCount or 0) + 1
    if state_.rewardAdInFlightCount == 1 then
        state_.rewardAdInFlightSinceMs = clockMs()
    end
    local ok, value, returnErr = pcall(function()
        local host = sdk -- Maker globals may be exposed through a metatable.
        if not host or type(host.ShowRewardVideoAd) ~= "function" then
            hostUnavailable = true
            error("Maker ShowRewardVideoAd is unavailable", 0)
        end
        requestedAt = elapsedTime()
        return host:ShowRewardVideoAd(onResult)
    end)
    accepted = ok and value or false
    returned = true
    log("reward ad request: requestId=" .. requestId .. " accepted=" .. tostring(accepted))
    if accepted ~= true then
        releaseAdInFlight()
        local failOk, failErr = pcall(function()
            local failPayload = adFunnel_.shallowCopy(snapshot)
            failPayload.trackId = nil
            failPayload.rewarded = nil
            local reason = hostUnavailable and "host_unavailable" or ((not ok) and "show_failed" or "request_rejected")
            local errorCode, errorMessage
            if not ok then
                errorCode, errorMessage = adFunnel_.extractErrorInfo(tostring(value))
            elseif received then
                errorCode, errorMessage = adFunnel_.extractErrorInfo(firstResult)
            elseif returnErr ~= nil then
                errorCode, errorMessage = adFunnel_.extractErrorInfo(returnErr)
            end
            failPayload.reason = reason
            if errorCode ~= nil then failPayload.errorCode = errorCode end
            if errorMessage ~= nil then failPayload.errorMessage = errorMessage end
            local failAt = resultAt or elapsedTime()
            if requestedAt and failAt then
                local elapsed = failAt - requestedAt
                if elapsed >= 0 and elapsed <= 9007199254740991 then
                    failPayload.adElapsedMs = elapsed
                end
            end
            return adFunnel_.queueRewardFail(owner, contextAtRequest, queueLimit, adPlacementId, failPayload)
        end)
        if not failOk then log("reward ad fail tracking failed: " .. tostring(failErr)) end
    end
    deliver()
    if not ok then
        log("reward ad request failed: " .. tostring(value))
        return false, tostring(value)
    end
    return value
end

function GameAlgo.TrackPurchase(productId, revenue, currency, payload)
    local merged, payloadError = preparePayload(payload)
    if payloadError then return false, payloadError end
    if productId then merged.productId = productId end
    if revenue ~= nil then merged.revenue = revenue end
    if currency then merged.currency = currency end
    return GameAlgo.Track("purchase", merged)
end

--- Records a currency gain (delta > 0) or spend (delta < 0) into an O(1)
--- in-memory window bucket aggregated into periodic `currency_summary` events.
--- Invalid inputs (0, NaN, Infinity, bad currency) are silently ignored.
---@param currency string Currency identifier (non-empty trimmed string <= 64 chars).
---@param delta number Positive for gain, negative for spend.
---@param source string|nil Optional source: "gameplay" (default), "ad", or "iap".
---@param balanceAfter number|nil Optional current balance after this change.
---@return boolean accepted
function GameAlgo.TrackCurrency(currency, delta, source, balanceAfter, extra)
    if currency == GameAlgo then
        currency, delta, source, balanceAfter = delta, source, balanceAfter, extra
    end
    local key = adFunnel_.economy.normalizeCurrency(currency)
    if not key then return false end
    if not adFunnel_.economy.isFiniteNumber(delta) or delta == 0 then return false end
    -- Promote to float immediately to prevent 64-bit integer negation overflow (e.g. -math.mininteger).
    delta = delta + 0.0

    if not state_.currencyTrackedSet[key] then
        if (state_.currencyTrackedCount or 0) >= adFunnel_.economy.MAX_CURRENCIES_PER_SESSION then
            if not state_.currencyCapWarned then
                state_.currencyCapWarned = true
                log("TrackCurrency ignored: session currency cap (" .. tostring(adFunnel_.economy.MAX_CURRENCIES_PER_SESSION) .. ") exceeded")
            end
            return false
        end
        state_.currencyTrackedSet[key] = true
        state_.currencyTrackedCount = (state_.currencyTrackedCount or 0) + 1
    end

    local normalizedSource = adFunnel_.economy.normalizeSource(source)
    local totalFgMs = math.max(0, math.floor((state_.foregroundTimeMs or 0) + 0.5))
    local bucket = state_.currencyWindowBuckets[key]
    if not bucket then
        state_.currencyBucketOrder = (state_.currencyBucketOrder or 0) + 1
        bucket = {
            currency = key,
            sourceTotal = 0.0,
            sourceAd = 0.0,
            sourceIap = 0.0,
            sinkTotal = 0.0,
            txCount = 0,
            windowStartFgMs = totalFgMs,
            hasBalance = false,
            balanceBefore = nil,
            balanceAfter = nil,
            netDelta = 0.0,
            order = state_.currencyBucketOrder,
        }
        state_.currencyWindowBuckets[key] = bucket
    end

    local totals = state_.currencyLifetimeTotals[key]
    if not totals then
        totals = { cumulativeSource = 0.0, cumulativeSourceAd = 0.0, cumulativeSpent = 0.0 }
        state_.currencyLifetimeTotals[key] = totals
    end

    if delta > 0 then
        bucket.sourceTotal = bucket.sourceTotal + delta
        totals.cumulativeSource = totals.cumulativeSource + delta
        if normalizedSource == "ad" then
            bucket.sourceAd = bucket.sourceAd + delta
            totals.cumulativeSourceAd = totals.cumulativeSourceAd + delta
        elseif normalizedSource == "iap" then
            bucket.sourceIap = bucket.sourceIap + delta
        end
    else
        local spent = -delta
        bucket.sinkTotal = bucket.sinkTotal + spent
        totals.cumulativeSpent = totals.cumulativeSpent + spent
    end
    bucket.txCount = bucket.txCount + 1
    bucket.netDelta = (bucket.netDelta or 0.0) + delta
    state_.currencyTotalsDirty = true

    if adFunnel_.economy.isFiniteNumber(balanceAfter) then
        local bal = balanceAfter + 0.0
        if not bucket.hasBalance then
            local before = bal - bucket.netDelta
            if adFunnel_.economy.isFiniteNumber(before) then
                bucket.hasBalance = true
                bucket.balanceBefore = before
                bucket.balanceAfter = bal
            end
        else
            bucket.balanceAfter = bal
        end
    elseif bucket.hasBalance then
        local nextBal = bucket.balanceAfter + delta
        if adFunnel_.economy.isFiniteNumber(nextBal) then
            bucket.balanceAfter = nextBal
        else
            bucket.hasBalance = false
            bucket.balanceBefore = nil
            bucket.balanceAfter = nil
        end
    end
    return true
end

--- Convenience wrapper for positive currency gain.
function GameAlgo.TrackCurrencyGain(currency, amount, source, balanceAfter, extra)
    if currency == GameAlgo then
        currency, amount, source, balanceAfter = amount, source, balanceAfter, extra
    end
    if not adFunnel_.economy.isFiniteNumber(amount) or amount <= 0 then return false end
    return GameAlgo.TrackCurrency(currency, amount, source, balanceAfter)
end

--- Convenience wrapper for positive currency spend amount.
function GameAlgo.TrackCurrencySpend(currency, amount, balanceAfter, extra)
    if currency == GameAlgo then
        currency, amount, balanceAfter = amount, balanceAfter, extra
    end
    if not adFunnel_.economy.isFiniteNumber(amount) or amount <= 0 then return false end
    return GameAlgo.TrackCurrency(currency, -amount, "gameplay", balanceAfter)
end

--- Cumulative sampled foreground milliseconds since Init. Read-only; session
--- changes, tracking and config refresh never reset or advance this clock.
function GameAlgo.GetForegroundTimeMs()
    return math.floor(state_.foregroundTimeMs + 0.5)
end

local function markSessionStateDirty()
    state_.sessionStateDirtyForCheckpoint = true
    if not state_.storageReady or not state_.persistentStorageAvailable or state_.sessionHasEnd then return end
    if not state_.contextId or state_.contextId == "" or state_.pendingRecoveryCheckpoint ~= nil then return end
    local now = clockMs()
    if (state_.sessionCheckpointNextRetryAtMs == nil or now >= state_.sessionCheckpointNextRetryAtMs)
        and (state_.sessionStateLastCheckpointAtMs == 0
            or now - state_.sessionStateLastCheckpointAtMs >= CONST.SESSION_STATE_CHECKPOINT_THROTTLE_MS) then
        persistSessionCheckpoint(false, { allowBeforeMinDuration = true })
    end
end

--- Sets the current page/scene name (prefer short, stable Chinese business page names) and optional playerPhase for session_end exit analysis.
--- Call BEFORE invoking ShowRewardVideoAd so backgrounding during ads attributes to the ad page.
---@param pageName string Non-empty stable business page name (trimmed, max 64 chars).
---@param options table|string|nil Optional `{ phase = "..." }` table or phase string.
function GameAlgo.SetPage(pageName, options)
    local normalizedPage = normalizePageName(pageName)
    if not normalizedPage then
        log("SetPage ignored: pageName must be a non-empty string")
        return false
    end

    local hasPhase = false
    local rawPhase
    if type(options) == "table" then
        if options.phase ~= nil then
            hasPhase = true
            rawPhase = options.phase
        end
    elseif type(options) == "string" then
        hasPhase = true
        rawPhase = options
    end

    local changed = false
    local isPageChange = normalizedPage ~= state_.currentPage
    if isPageChange then
        state_.currentPage = normalizedPage
        state_.pageEnteredForegroundMs = GameAlgo.GetForegroundTimeMs()
        if state_.pageTrail[#state_.pageTrail] ~= normalizedPage then
            state_.pageTrail[#state_.pageTrail + 1] = normalizedPage
            while #state_.pageTrail > CONST.MAX_PAGE_TRAIL_LENGTH do
                table.remove(state_.pageTrail, 1)
            end
        end
        if hasPhase then
            if rawPhase == "" or rawPhase == cjson.null then
                state_.playerPhase = nil
            else
                local valid = normalizePlayerPhase(rawPhase)
                if valid then
                    state_.playerPhase = valid
                else
                    state_.playerPhase = nil
                    log("SetPage ignored invalid playerPhase: " .. tostring(rawPhase))
                end
            end
        else
            state_.playerPhase = nil
        end
        changed = true
    elseif hasPhase then
        if rawPhase == "" or rawPhase == cjson.null then
            changed = state_.playerPhase ~= nil
            state_.playerPhase = nil
        else
            local valid = normalizePlayerPhase(rawPhase)
            if valid then
                changed = state_.playerPhase ~= valid
                state_.playerPhase = valid
            else
                log("SetPage ignored invalid playerPhase: " .. tostring(rawPhase))
            end
        end
    end

    if changed then markSessionStateDirty() end
    return changed
end

--- Shallow-merges bounded flat scalar values (string/number/boolean; cjson.null deletes) into customState.
---@param patch table Key-value patch table.
function GameAlgo.SetSessionState(patch)
    if type(patch) ~= "table" then
        log("SetSessionState ignored: patch must be a table")
        return false
    end

    local changed = false
    for k, v in pairs(patch) do
        if v == cjson.null then
            if state_.customState[k] ~= nil then
                state_.customState[k] = nil
                changed = true
            end
        end
    end

    for k, v in pairs(patch) do
        if v ~= cjson.null then
            if not isValidCustomStateKey(k) then
                log("SetSessionState ignored invalid key: " .. tostring(k))
            else
                local normalized
                if type(v) == "string" then
                    normalized = truncateUtf8(v, CONST.MAX_CUSTOM_STATE_STRING_LENGTH)
                elseif type(v) == "boolean" or isFiniteNumber(v) then
                    normalized = v
                else
                    log("SetSessionState ignored non-scalar value for key: " .. tostring(k))
                end

                if normalized ~= nil then
                    local exists = state_.customState[k] ~= nil
                    if not exists and countTableKeys(state_.customState) >= CONST.MAX_CUSTOM_STATE_KEYS then
                        log("SetSessionState ignored key " .. tostring(k) .. ": max keys exceeded")
                    elseif not exists or state_.customState[k] ~= normalized then
                        local previous = state_.customState[k]
                        state_.customState[k] = normalized
                        local ok, encoded = pcall(cjson.encode, state_.customState)
                        if not ok or type(encoded) ~= "string" or #encoded > CONST.MAX_CUSTOM_STATE_BYTES then
                            state_.customState[k] = previous
                            log("SetSessionState ignored key " .. tostring(k) .. ": customState byte limit exceeded")
                        else
                            changed = true
                        end
                    end
                end
            end
        end
    end

    if changed then markSessionStateDirty() end
    return changed
end

--- Clears specified keys from customState, or clears all customState when keys is nil.
---@param keys table|string|nil Optional key name or array of key names to remove.
function GameAlgo.ClearSessionState(keys)
    if keys == nil then
        if next(state_.customState) == nil then return false end
        state_.customState = {}
        markSessionStateDirty()
        return true
    end
    local changed = false
    if type(keys) == "string" then
        if state_.customState[keys] ~= nil then
            state_.customState[keys] = nil
            changed = true
        end
    elseif type(keys) == "table" then
        for _, key in ipairs(keys) do
            if type(key) == "string" and state_.customState[key] ~= nil then
                state_.customState[key] = nil
                changed = true
            end
        end
    end
    if changed then markSessionStateDirty() end
    return changed
end

--- Queues an explicit terminal end and marks any active local checkpoint ended.
--- On a full queue it replaces heartbeat snapshots that have not been sent yet.
---@param payload table|nil Optional event fields; sessionDurationMs defaults to sampled foreground time.
---@return boolean queued
---@return string|nil error
function GameAlgo.TrackSessionEnd(payload)
    local merged, payloadError = preparePayload(payload)
    if payloadError then return false, payloadError end
    merged = mergeSessionStateIntoPayload(merged)
    if merged.sessionDurationMs == nil and state_.sessionStartMs then
        merged.sessionDurationMs = GameAlgo.GetForegroundTimeMs() - state_.sessionForegroundStartMs
    end
    local tracked, err = GameAlgo.Track("session_end", merged)
    pcall(adFunnel_.economy.flushBucketsToQueue, "session_end", true)
    return tracked, err
end

local function hasFlushableEvents()
    local held = (state_.activeEndFlush and 1 or 0)
        + (state_.activeAdFlush and #state_.activeAdFlush.batch or 0)
    return state_.flushableEvents > held
end

local function prependBatch(batch)
    for index = #batch, 1, -1 do table.insert(state_.queue, 1, batch[index]) end
    state_.flushableEvents = state_.flushableEvents + #batch
    armAutoFlush()
end

local function retryDelayMs(failures)
    return math.min(30000, 1000 * (2 ^ math.min(5, math.max(0, failures - 1))))
end

local function completeFlushCallbacks(error, result)
    local callbacks = state_.pendingFlushCallbacks
    state_.pendingFlushCallbacks = {}
    for _, pendingCallback in ipairs(callbacks) do
        safeCallback(pendingCallback, error, result)
    end
end

local function queueFlushCallback(callback)
    if type(callback) ~= "function" then return true end
    if #state_.pendingFlushCallbacks >= state_.maxPendingFlushCallbacks then
        safeCallback(callback, "too many pending flush callbacks", nil)
        return false
    end
    table.insert(state_.pendingFlushCallbacks, callback)
    return true
end

local function cancelRequest(handle)
    cancelTransportRequest(state_.transport, handle)
end

local function failActiveFlush(active, error, cancel)
    if state_.activeFlush ~= active then return end
    state_.activeFlush = nil
    state_.flushing = false
    state_.flushRequested = true
    if cancel then cancelRequest(active.handle) end
    prependBatch(active.batch)
    state_.consecutiveFlushFailures = state_.consecutiveFlushFailures + 1
    state_.retryFlushAtMs = clockMs() + retryDelayMs(state_.consecutiveFlushFailures)
    state_.pendingFlushAccepted = 0
    state_.pendingFlushRejected = 0
    state_.pendingFlushSkipped = 0
    state_.pendingFlushTapdbAttempted = 0
    persistEventQueue()
    flushAutomaticStorage()
    log("flush failed: " .. tostring(error))
    completeFlushCallbacks(error, nil)
end

local function validateFlushResult(result, batchSize, localOnly)
    if type(result) ~= "table" then return nil, "invalid flush response" end
    if result.ok == false then return nil, tostring(result.error or "flush rejected") end
    local accepted = tonumber(result.accepted)
    if accepted == nil then return nil, "flush response missing accepted count" end
    if accepted < 0 or accepted > batchSize or accepted % 1 ~= 0 then
        return nil, "invalid flush accepted count: " .. tostring(result.accepted)
    end
    local skipped = localOnly and tonumber(result.skipped) or 0
    skipped = skipped or 0
    if skipped < 0 or skipped > batchSize or skipped % 1 ~= 0 then return nil, "invalid local routing receipt" end
    if localOnly and accepted == 0 and skipped == batchSize then
        return 0, nil, {}, skipped, tonumber(result.tapdbAttempted) or 0
    end
    local directBatchSize = batchSize - skipped
    if accepted > directBatchSize then return nil, "invalid routed accepted count" end

    -- A positive count proves the batch reached event processing. Prefer
    -- progress over replaying the whole batch; rejection details are advisory.
    if accepted > 0 then
        local rows = {}
        if type(result.rejected) == "table" then
            for _, row in ipairs(result.rejected) do
                if type(row) == "table" and #rows < directBatchSize - accepted then
                    table.insert(rows, row)
                end
            end
        end
        return accepted, nil, rows, skipped, tonumber(result.tapdbAttempted) or 0
    end

    local rejected = result.rejected
    if rejected == nil then rejected = {} end
    if type(rejected) ~= "table" then return nil, "invalid flush rejected rows" end
    for index, row in ipairs(rejected) do
        if type(row) ~= "table" then
            return nil, "invalid flush rejected row at position " .. tostring(index)
        end
    end

    if accepted + #rejected ~= directBatchSize then
        return nil, "partial flush acceptance: accepted=" .. tostring(accepted)
            .. ", rejected=" .. tostring(#rejected)
            .. ", sent=" .. tostring(batchSize)
    end
    return accepted, nil, rejected, skipped, tonumber(result.tapdbAttempted) or 0
end

local function resumeAfterCritical(error)
    if state_.activeFlush then return end
    if error then
        state_.flushRequested = true
        state_.retryFlushAtMs = state_.retryFlushAtMs or (clockMs() + retryDelayMs(1))
    else
        startFlush(false)
        sendEndSnapshot()
        sendAdBatch()
    end
end

local function finishEndFlush(active, error, result, localOnly)
    if state_.activeEndFlush ~= active or active.generation ~= state_.lifecycleGeneration then return end
    state_.activeEndFlush = nil
    if not error then
        local accepted, receiptError = validateFlushResult(result, 1, localOnly)
        error = receiptError
        if accepted and accepted > 0 then
            -- The durable queue still owns this event. Its normal flush can
            -- reuse the existing routing receipt instead of sending it again.
            rememberDirectEvents({ active.event })
            onSessionEndAcknowledged(active.event)
        end
    end
    if error then log("session end immediate send failed; durable retry retained: " .. tostring(error))
    else log("session end immediate send acknowledged") end
    sendEndSnapshot()
    resumeAfterCritical(error)
end

local function recoverTimedOutEndFlush(currentTime)
    local active = state_.activeEndFlush
    if not active or currentTime - active.startedAtMs < state_.flushTimeoutMs then return end
    state_.activeEndFlush = nil
    cancelRequest(active.handle)
    log("session end immediate send timed out; durable retry retained")
    sendEndSnapshot()
    resumeAfterCritical("timeout")
end

sendEndSnapshot = function()
    local event = state_.pendingEndSnapshot
    if not event or not event.contextId or event.contextId == "" or not state_.storageReady then return end
    local ordinary = state_.activeFlush
    if not ordinary then return end
    for _, sent in ipairs(ordinary.batch) do
        if sent.eventId == event.eventId then
            state_.pendingEndSnapshot = nil
            return -- Already handed to HTTP; no extra request is needed.
        end
    end
    if state_.activeEndFlush then return end
    -- Only one additional request is allowed. Keep the event in the ordinary
    -- durable queue: failures, suspension and cold starts retain its original
    -- ID, Context, Session and timestamp without changing ordinary ACK handling.
    local active = { event = event, generation = state_.lifecycleGeneration,
        startedAtMs = clockMs(), handle = nil }
    state_.pendingEndSnapshot = nil
    state_.activeEndFlush = active
    local handle = httpRequest("POST", "/v1/events/batch", { events = { event } },
        function(error, result, response)
            finishEndFlush(active, error, result, response and response.localOnly == true)
        end)
    if state_.activeEndFlush == active then active.handle = handle end
end

local function finishAdFlush(active, error, result, localOnly)
    if state_.activeAdFlush ~= active or active.generation ~= state_.lifecycleGeneration then return end
    state_.activeAdFlush = nil
    if not error then
        local accepted, receiptError = validateFlushResult(result, #active.batch, localOnly)
        error = receiptError
        if accepted and accepted > 0 then rememberDirectEvents(active.batch) end
    end
    if error then
        log("ad immediate send failed; durable retry retained: " .. tostring(error))
    else
        for _, event in ipairs(active.batch) do state_.adPriorityHandled[event.eventId] = true end
        log("ad immediate send acknowledged")
        state_.pendingAdFlush = true
        sendAdBatch()
    end
    resumeAfterCritical(error)
end

local function recoverTimedOutAdFlush(currentTime)
    local active = state_.activeAdFlush
    if not active or currentTime - active.startedAtMs < state_.flushTimeoutMs then return end
    state_.activeAdFlush = nil
    cancelRequest(active.handle)
    log("ad immediate send timed out; durable retry retained")
    resumeAfterCritical("timeout")
end

sendAdBatch = function()
    if not state_.storageReady or not state_.activeFlush or state_.activeAdFlush
        or not state_.pendingAdFlush then return end
    state_.pendingAdFlush = false
    local batch, ids = {}, {}
    for _, event in ipairs(state_.queue) do
        if event.eventType == "ad_view" and event.contextId and event.contextId ~= ""
            and not state_.adPriorityHandled[event.eventId]
            and not state_.directCompleted[directEventKey(event)] then
            table.insert(batch, event)
            ids[event.eventId] = true
            if #batch >= math.min(CONST.MAX_AD_PRIORITY_BATCH_SIZE, state_.maxBatchSize) then break end
        end
    end
    if #batch == 0 then return end
    -- The queue and its durable chunks retain ownership until ordinary cleanup.
    local active = { batch = batch, ids = ids, generation = state_.lifecycleGeneration,
        startedAtMs = clockMs(), handle = nil }
    state_.activeAdFlush = active
    local handle = httpRequest("POST", "/v1/events/batch", { events = batch },
        function(error, result, response)
            finishAdFlush(active, error, result, response and response.localOnly == true)
        end)
    if state_.activeAdFlush == active then active.handle = handle end
end

local function finishActiveFlush(lifecycleGeneration, sequence, error, result, localOnly)
    local active = state_.activeFlush
    if not active
        or active.lifecycleGeneration ~= lifecycleGeneration
        or active.sequence ~= sequence then
        log("ignored stale flush callback: sequence=" .. tostring(sequence))
        return
    end
    if error then
        failActiveFlush(active, error, false)
        return
    end
    local accepted, resultError, rejected, skipped, tapdbAttempted = validateFlushResult(result, #active.batch, localOnly)
    if resultError then
        failActiveFlush(active, resultError, false)
        return
    end

    state_.activeFlush = nil
    state_.flushing = false
    state_.flushRequested = false
    state_.retryFlushAtMs = nil
    state_.consecutiveFlushFailures = 0
    state_.pendingFlushAccepted = state_.pendingFlushAccepted + accepted
    state_.pendingFlushRejected = state_.pendingFlushRejected + #rejected
    state_.pendingFlushSkipped = state_.pendingFlushSkipped + (skipped or 0)
    state_.pendingFlushTapdbAttempted = state_.pendingFlushTapdbAttempted + (tapdbAttempted or 0)
    for _, event in ipairs(active.batch) do state_.adPriorityHandled[event.eventId] = nil end
    if state_.pendingEndSnapshot then
        for _, event in ipairs(active.batch) do
            if event.eventId == state_.pendingEndSnapshot.eventId then
                state_.pendingEndSnapshot = nil
                break
            end
        end
    end
    if state_.milestoneMarkersDirty then
        -- Keep ACKed milestones recoverable while their marker write is retried.
        local removable = {}
        for _, event in ipairs(active.batch) do
            local target = event.eventType == "milestone" and state_.deferredMilestoneAcks or removable
            table.insert(target, event)
        end
        state_.eventQueueStorage:Remove(removable)
    else
        state_.eventQueueStorage:Remove(active.batch)
    end
    state_.queuePersistenceDirty = true
    persistEventQueue()
    if accepted > 0 then
        -- Only events that were accepted (or already routed) prove the duration reached the
        -- server. A rejected session_end must keep the local recovery record retryable.
        local rejectedIds, rejectedIndexes = {}, {}
        for _, row in ipairs(rejected or {}) do
            if type(row) == "table" then
                -- A receipt row may identify the event by ID, by position, or both;
                -- record every form so neither identity is lost.
                if type(row.eventId) == "string" and row.eventId ~= "" then
                    rejectedIds[row.eventId] = true
                end
                if type(row.index) == "number" then
                    rejectedIndexes[row.index] = true
                end
            end
        end
        for index, event in ipairs(active.batch) do
            -- Receipt indices are zero-based positions in the sent batch; `ipairs`
            -- yields a one-based position for the same event.
            if not rejectedIds[event.eventId] and not rejectedIndexes[index - 1] then
                onSessionEndAcknowledged(event)
            end
        end
    end
    if state_.pendingRecoveryCheckpoint ~= nil then
        recoverUnendedSessionCheckpoint()
    end
    if state_.pendingIdleRotation then
        state_.pendingIdleRotationNextRetryAtMs = nil
        handleLifecycleForeground()
    end
    flushAutomaticStorage()
    log("flush ok: accepted=" .. tostring(accepted) .. ", rejected=" .. tostring(#rejected)
        .. ", skipped=" .. tostring(skipped or 0) .. ", notAccepted=" .. tostring(#active.batch - accepted - (skipped or 0)))
    for _, row in ipairs(rejected) do
        log("flush event rejected: index=" .. tostring(row.index)
            .. ", eventId=" .. tostring(row.eventId)
            .. ", reason=" .. tostring(row.reason))
    end

    if hasFlushableEvents() then
        startFlush(false)
        sendEndSnapshot()
        sendAdBatch()
        return
    end
    if state_.activeEndFlush or state_.activeAdFlush then return end

    local totalAccepted = state_.pendingFlushAccepted
    local totalRejected = state_.pendingFlushRejected
    local totalSkipped = state_.pendingFlushSkipped
    local totalTapdbAttempted = state_.pendingFlushTapdbAttempted
    state_.pendingFlushAccepted = 0
    state_.pendingFlushRejected = 0
    state_.pendingFlushSkipped = 0
    state_.pendingFlushTapdbAttempted = 0
    state_.nextAutoFlushAtMs = adFunnel_.nextDueOfferAtMs()
    completeFlushCallbacks(nil, {
        ok = true,
        accepted = totalAccepted,
        rejectedCount = totalRejected,
        skipped = totalSkipped,
        tapdbAttempted = totalTapdbAttempted,
    })
end

startFlush = function(force)
    if state_.activeFlush or not state_.storageReady then return false end
    local currentTime = clockMs()
    if not force and state_.retryFlushAtMs and currentTime < state_.retryFlushAtMs then
        return false
    end
    local batch = chunkEvents()
    if #batch == 0 then return false end

    state_.flushSequence = state_.flushSequence + 1
    local active = {
        lifecycleGeneration = state_.lifecycleGeneration,
        sequence = state_.flushSequence,
        batch = batch,
        startedAtMs = currentTime,
        handle = nil,
    }
    state_.activeFlush = active
    state_.flushing = true
    state_.flushRequested = false
    state_.nextAutoFlushAtMs = nil
    if state_.flushableEvents > 0 then armAutoFlush() end
    persistEventQueue()
    flushAutomaticStorage()

    local handle = httpRequest("POST", "/v1/events/batch", { events = batch },
        function(error, result, response)
            finishActiveFlush(active.lifecycleGeneration, active.sequence, error, result, response and response.localOnly == true)
        end)
    if state_.activeFlush == active then active.handle = handle end
    return true
end

local function recoverTimedOutFlush(currentTime)
    local active = state_.activeFlush
    if not active then return false end
    if currentTime - active.startedAtMs < state_.flushTimeoutMs then return false end
    failActiveFlush(active,
        "flush request timed out after " .. tostring(state_.flushTimeoutMs) .. "ms", true)
    return true
end

function GameAlgo.Update()
    handleLifecycleForeground()
    if state_.scheduler and type(state_.scheduler.Update) == "function" then
        local schedulerOk, schedulerError = pcall(function() state_.scheduler:Update() end)
        if not schedulerOk then log("scheduler update failed: " .. tostring(schedulerError)) end
    end
    if type(state_.transport.Update) == "function" then
        local updateOk, updateError = pcall(state_.transport.Update)
        if not updateOk then log("transport update failed: " .. tostring(updateError)) end
    end
    if not state_.storageReady then return end
    adFunnel_.economy.drainDeferredSummaries()
    local currentTime = clockMs()
    if state_.activeEndFlush then recoverTimedOutEndFlush(currentTime) end
    if state_.activeAdFlush then recoverTimedOutAdFlush(currentTime) end
    if state_.tapDbContextLinkProperties ~= nil
        and currentTime >= state_.tapDbContextLinkNextCheckAtMs
        and currentTime <= state_.tapDbContextLinkDiscoveryUntilMs then
        tryTapDbContextLink()
    end
    updateSessionCheckpointAndHeartbeat()
    if state_.queuePersistenceDirty
        and currentTime - state_.lastQueuePersistAtMs >= CONST.QUEUE_PERSIST_INTERVAL_MS then
        persistEventQueue()
        flushAutomaticStorage()
    end
    recoverTimedOutFlush(currentTime)
    if state_.activeFlush then return end
    if state_.retryFlushAtMs then
        if currentTime < state_.retryFlushAtMs then return end
    elseif not state_.flushRequested
        and not (state_.nextAutoFlushAtMs and currentTime >= state_.nextAutoFlushAtMs) then
        return
    end
    -- Inspect queue availability only after a send has actually been requested
    -- or its timer/backoff is due. Empty queues have no automatic deadline.
    adFunnel_.flushPendingOffers(false)
    if not hasFlushableEvents() then
        state_.flushRequested = false
        state_.retryFlushAtMs = nil
        state_.nextAutoFlushAtMs = adFunnel_.nextDueOfferAtMs()
        return
    end
    startFlush(false)
    sendEndSnapshot()
    sendAdBatch()
end

function adFunnel_.flushInternal(callback, forcePendingOffers)
    if not state_.storageReady then
        safeCallback(callback, "storage not ready", nil)
        return
    end

    local currentTime = clockMs()
    adFunnel_.economy.drainDeferredSummaries()
    adFunnel_.flushPendingOffers(forcePendingOffers == true)
    recoverTimedOutFlush(currentTime)
    if state_.activeEndFlush then recoverTimedOutEndFlush(currentTime) end
    if state_.activeAdFlush then recoverTimedOutAdFlush(currentTime) end
    -- Flush is also a durability boundary. A busy request or missing context
    -- must not leave newly queued exit events waiting for Update/the HTTP ACK.
    -- The normal send path checkpoints in startFlush before starting HTTP.
    if state_.activeFlush or (not hasFlushableEvents() and #state_.queue > 0) then
        persistEventQueue()
        flushAutomaticStorage()
    end
    if not queueFlushCallback(callback) then return end
    if state_.activeFlush then
        state_.flushRequested = true
        sendEndSnapshot()
        sendAdBatch()
        return
    end
    if not hasFlushableEvents() then
        if state_.activeEndFlush or state_.activeAdFlush then return end
        if #state_.queue > 0 then
            completeFlushCallbacks("context not ready", nil)
        else
            completeFlushCallbacks(nil, { ok = true, accepted = 0, rejectedCount = 0 })
        end
        return
    end

    state_.retryFlushAtMs = nil
    startFlush(true)
    sendEndSnapshot()
    sendAdBatch()
end

--- Checkpoints pending events and requests immediate delivery, including during backoff.
---@param callback function|nil Receives (error, receipt) with HTTP and TapDB delivery counts.
function GameAlgo.Flush(callback)
    adFunnel_.flushInternal(callback, true)
end

--- Ends the current session with `reason = "new_session"` and starts another one.
--- The switch happens only after the previous ending is durable in the local queue (or
--- already acknowledged); when the queue is full or the write fails, the current session
--- stays active and keeps recording, so the call can simply be retried.
---@param sessionId string|nil Next session ID; a random ID is generated when omitted.
---@param callback function|nil Receives (error, config): the failure immediately, or the next session's config.
---@return string|nil sessionId Active session ID after the call, nil when the switch failed.
---@return string|nil error Failure reason.
rotateSessionInternal = function(sessionId, callback, skipEndIfSnapshot)
    local previousSessionId = state_.sessionId
    local nextSessionId = nonEmptyString(sessionId) or randomId("ga_session")
    if nextSessionId == previousSessionId then
        safeCallback(callback, nil, state_.config)
        return nextSessionId
    end
    if not state_.storageReady then
        safeCallback(callback, "storage not ready", nil)
        return nil, "storage not ready"
    end
    local endedAt = clockMs()
    pcall(adFunnel_.flushPendingOffers, true)
    local previousDurationMs = GameAlgo.GetForegroundTimeMs() - state_.sessionForegroundStartMs
    local skipEnd = skipEndIfSnapshot == true and state_.sessionHasBackgroundSnapshot == true
    if not state_.sessionHasEnd and not skipEnd then
        local accepted, error, endEvent = enqueueTrack("session_end", mergeSessionStateIntoPayload({
            reason = "new_session",
            sessionDurationMs = previousDurationMs,
        }), nil, nil, false, nil, false, {
            allowEvictHeartbeat = true,
        })
        if not accepted then
            safeCallback(callback, error, nil)
            return nil, error
        end
        -- Both sessions share one per-user checkpoint, so the next session would overwrite
        -- this one's record. Switch only once the ending is durable in the queue.
        if not finalizeSessionEndCheckpoint(endEvent, true, previousDurationMs, true) then
            discardUncommittedSessionEnd(endEvent)
            local persistError = "cannot start a new session: previous session ending was not persisted"
            safeCallback(callback, persistError, nil)
            return nil, persistError
        end
    elseif persistEventQueue() then
        persistSessionCheckpoint(true, { durationMs = previousDurationMs, coveredDurationMs = previousDurationMs })
    elseif not state_.sessionAckedTerminalEnd then
        -- An explicit ending accepted by Track may still live only in memory; keep this
        -- session until it is durable or acknowledged, for the same overwrite reason.
        local persistError = "cannot start a new session: previous session ending was not persisted"
        safeCallback(callback, persistError, nil)
        return nil, persistError
    end
    pcall(adFunnel_.economy.flushBucketsToQueue, "new_session", true)
    adFunnel_.economy.resetSessionState()
    state_.rewardAdInFlightCount = 0
    state_.rewardAdInFlightSinceMs = nil
    state_.rewardAdInFlightGeneration = (state_.rewardAdInFlightGeneration or 0) + 1
    state_.reportedAdTrackIds = {}
    state_.reportedAdTrackOrder = {}
    state_.showRewardVideoAdDeprecatedLogged = false
    state_.ordinaryEventCounts["pending:" .. tostring(previousSessionId)] = nil
    state_.adOfferLastSeenAtMs = {}
    state_.sessionId = nextSessionId
    state_.backgroundWillSnapshotPending = false
    state_.backgroundEnteredAtMs = nil
    state_.pendingIdleRotation = false
    state_.pendingIdleRotationNextRetryAtMs = nil
    state_.pendingIdleRotationSkipSnapshot = false
    state_.sessionHasBackgroundSnapshot = false
    state_.sessionHasEnd = false
    state_.sessionSnapshotSeq = 0
    state_.sessionSeq = (state_.sessionSeq or 1) + 1
    storageSet(userStorageNamespace() .. ":session_seq", state_.sessionSeq)
    state_.sessionCheckpointForegroundMs = 0
    state_.sessionCheckpointWritten = false
    state_.sessionCheckpointEnded = false
    state_.sessionCheckpointFailures = 0
    state_.sessionCheckpointNextRetryAtMs = nil
    state_.sessionCoveredDurationMs = 0
    state_.sessionAckedEndDurationMs = 0
    state_.sessionAckedTerminalEnd = false
    state_.pendingCheckpointReconcile = false
    state_.sessionHeartbeatEmitted = false
    state_.sessionHeartbeatLastForegroundMs = 0
    state_.sessionEndEventsThisRun = {}
    state_.eventGuardDiagnosticKeys = {}
    state_.eventGuardDiagnosticCount = 0
    state_.sessionStartMs = endedAt
    state_.sessionForegroundStartMs = GameAlgo.GetForegroundTimeMs()
    resetSessionState()
    state_.contextId = nil
    state_.sessionAttribution = sessionAttribution()
    state_.config = nil
    state_.configFiles = {}
    state_.configFileRequests = {}
    state_.eventQuota = nil
    persistEventQueue()
    flushAutomaticStorage()
    GameAlgo.Flush(nil)
    GameAlgo.FetchConfig(callback)
    return nextSessionId
end

function GameAlgo.NewSession(sessionId, callback)
    return rotateSessionInternal(sessionId, callback, false)
end

--- Looks up the current assignment for an experiment strategy.
---@param key string Strategy key.
---@return table executor
function GameAlgo.Executor(key)
    local executor = {}

    function executor.IsReady()
        local item = currentAssignment(key)
        if not item then return false end
        if not item.script then return true end
        -- Scripts also need a host that can enforce the instruction budget;
        -- otherwise Execute() refuses and IsReady() would lie to the game.
        return cachedScript(item.script) ~= nil
            and LuaScriptRuntime.CanEnforceLimit()
    end

    function executor.Variant(defaultValue)
        local item = currentAssignment(key)
        return item and item.variant or defaultValue
    end

    --- Reads a dotted JSON path. Array positions start at zero and object keys are literal strings.
    function executor.Value(path, defaultValue)
        local item = currentAssignment(key)
        local value = item and tablePath(item.config, path)
        if value == nil then return defaultValue end
        return (snapshotJsonValue(value, {}, "config"))
    end

    --- Returns the variant, payload, diagnostics and a copy of the assignment when ready.
    --- Config-only assignments preserve JSON scalar values and return independent table payloads.
    function executor.Execute(input)
        local item = currentAssignment(key)
        if not item then return nil end
        if item.script then
            if not isLuaScript(item.script) then
                log("execute skipped: unsupported script type: " .. tostring(item.script.name))
                return nil
            end
            local file = cachedScript(item.script)
            if not file then
                log("execute skipped: script not loaded: " .. tostring(item.key) .. " -> " .. tostring(item.script.name))
                return nil
            end
            local inputCopy = normalizePayload(input)
            local configCopy = snapshotJsonValue(item.config, {}, "config")
            if configCopy == nil then configCopy = {} end
            local scriptInput = {
                state = inputCopy or {},
                config = configCopy,
                meta = {
                    gameId = state_.config and state_.config.gameId or "",
                    userId = state_.userId or "",
                    environment = state_.config and state_.config.environment or "live",
                    strategy = item.key,
                    experimentId = item.experimentId,
                    variant = item.variant,
                },
            }
            local result, executeError = LuaScriptRuntime.Execute(file.content, scriptInput, {
                chunkName = "@gamealgo:" .. tostring(item.script.versionId or item.script.name),
            })
            if not result then
                log("execute failed: " .. tostring(item.key) .. " " .. tostring(executeError))
                return nil
            end
            local serializable = pcall(cjson.encode, result)
            if not serializable then
                log("execute failed: result is not JSON serializable: " .. tostring(item.key))
                return nil
            end
            return {
                variant = item.variant,
                payload = result.payload,
                diagnostics = result.diagnostics or {},
                assignment = snapshotJsonValue(item, {}, "assignment"),
            }
        end
        local payload = snapshotJsonValue(item.config, {}, "config")
        if payload == nil then payload = {} end
        return {
            variant = item.variant,
            payload = payload,
            assignment = snapshotJsonValue(item, {}, "assignment"),
            diagnostics = {
                luaSdk = "config_only",
            },
            input = input,
        }
    end

    return executor
end

--- Returns the strategy controller for this Init. After reinitialization an old
--- controller rejects mutations and Decide returns a neutral fallback.
---@param key string DDA strategy key.
---@param options table|nil Optional storage key and history window.
function GameAlgo.DDA(key, options)
    key = tostring(key or "")
    if key == "" then error("DDA strategy key is required") end
    if state_.ddaControllers[key] then return state_.ddaControllers[key] end
    options = options or {}
    local generation = state_.lifecycleGeneration
    local storageKey = options.storageKey
    local actual = nil
    local pending = {}
    local controller = {}

    local function queueOrRun(method, ...)
        if generation ~= state_.lifecycleGeneration then return nil, "stale DDA controller" end
        if actual then return actual[method](...) end
        table.insert(pending, { method = method, args = { ... } })
    end

    function controller._Hydrate()
        if generation ~= state_.lifecycleGeneration or actual or not state_.storageReady then return end
        storageKey = storageKey or (userStorageNamespace() .. ":dda:" .. key)
        local legacyStorageKey = "gamealgo:v1:dda:" .. tostring(state_.gameKey or "anonymous"):sub(1, 16) .. ":" .. key
        if storageGet(storageKey) == nil then
            local legacyValue = storageGet(legacyStorageKey)
            if legacyValue ~= nil then storageSet(storageKey, legacyValue) end
        end
        actual = DDA.New({
            executor = GameAlgo.Executor(key),
            storageKey = storageKey,
            recentWindowSize = options.recentWindowSize,
            storageGet = storageGet,
            storageSet = storageSet,
        })
        local operations = pending
        pending = {}
        for _, operation in ipairs(operations) do
            local ok, operationError = pcall(function()
                actual[operation.method](unpackArgs(operation.args))
            end)
            if not ok then log("deferred DDA operation failed: " .. tostring(operationError)) end
        end
    end

    function controller.RecordBehavior(behaviorType, amount)
        return queueOrRun("RecordBehavior", behaviorType, amount)
    end

    function controller.CompleteStep(stepId)
        return queueOrRun("CompleteStep", stepId)
    end

    function controller.Reset(scope)
        return queueOrRun("Reset", scope)
    end

    function controller.Snapshot(context)
        local stale = generation ~= state_.lifecycleGeneration
        if not stale and actual then return actual.Snapshot(context) end
        return {
            context = type(context) == "table" and context or {},
            behavior = {
                current = {},
                recent = {},
                lifetime = {},
                recentSteps = {},
                completedSteps = 0,
                windowSize = tonumber(options.recentWindowSize) or 10,
            },
            diagnostics = { storageReady = false, reason = stale and "stale_controller" or nil },
        }
    end

    function controller.Decide(context)
        local stale = generation ~= state_.lifecycleGeneration
        if not stale and actual then return actual.Decide(context) end
        return {
            adjustment = "keep",
            payload = { adjustment = "keep" },
            diagnostics = { fallback = true, reason = stale and "stale_controller" or "storage_not_ready" },
            isFallback = true,
        }
    end

    state_.ddaControllers[key] = controller
    controller._Hydrate()
    return controller
end

--- Reads a dotted JSON path from a downloaded config file, using zero-based array indices.
---@param path string Dotted path, or an empty string for the full document.
---@param defaultValue any Fallback for missing files, invalid JSON or absent keys.
---@param fileName string Downloaded config file name.
function GameAlgo.ConfigValue(path, defaultValue, fileName)
    if not fileName then return defaultValue end
    local file = state_.configFiles[fileName]
    if not file or not file.content or file.content == "" then return defaultValue end
    local ok, decoded = pcall(cjson.decode, file.content)
    if not ok then return defaultValue end
    local value = tablePath(decoded, path)
    if value == nil then return defaultValue end
    return value
end

adFunnel_.leaderboard = {}

function adFunnel_.leaderboard.parseIsoUtcMs(iso)
    if type(iso) ~= "string" then return nil end
    local y, mo, d, h, mi, s = iso:match("^(%d%d%d%d)%-(%d%d)%-(%d%d)[T ](%d%d):(%d%d):(%d%d)")
    if not y then return nil end
    y, mo, d, h, mi, s = tonumber(y), tonumber(mo), tonumber(d), tonumber(h), tonumber(mi), tonumber(s)
    local tzSign, tzH, tzM = iso:match("([%+%-])(%d%d):?(%d%d)$")
    local offsetSec = 0
    if tzSign then
        offsetSec = (tonumber(tzH) * 3600 + tonumber(tzM) * 60) * (tzSign == "+" and 1 or -1)
    end
    local yr = mo <= 2 and (y - 1) or y
    local era = math.floor(yr / 400)
    local yoe = yr - era * 400
    local doy = math.floor((153 * (mo + (mo > 2 and -3 or 9)) + 2) / 5) + d - 1
    local doe = yoe * 365 + math.floor(yoe / 4) - math.floor(yoe / 100) + doy
    local days = era * 146097 + doe - 719468
    return (days * 86400 + h * 3600 + mi * 60 + s - offsetSec) * 1000
end

function adFunnel_.leaderboard.buildQuery(params)
    local parts = {}
    for _, pair in ipairs(params) do
        if pair[2] ~= nil and pair[2] ~= "" then
            table.insert(parts, urlEncode(pair[1]) .. "=" .. urlEncode(tostring(pair[2])))
        end
    end
    if #parts == 0 then return "" end
    return "?" .. table.concat(parts, "&")
end

function adFunnel_.leaderboard.isFiniteNumber(v)
    return type(v) == "number" and v == v and v ~= math.huge and v ~= -math.huge
end

function adFunnel_.leaderboard.clonePrimary(primary)
    if type(primary) ~= "table" then return nil end
    local copy = {}
    for k, v in pairs(primary) do copy[k] = v end
    copy.updated = false
    return copy
end

function adFunnel_.leaderboard.clonePeriods(periods)
    if type(periods) ~= "table" then return {} end
    local copy = {}
    for i, item in ipairs(periods) do
        if type(item) == "table" then
            local entry = {}
            for k, v in pairs(item) do entry[k] = v end
            entry.updated = false
            copy[i] = entry
        end
    end
    return copy
end

function adFunnel_.leaderboard.dispatchHttp(method, path, bodyTable, callback, onSuccess)
    local generation = state_.lifecycleGeneration
    return httpRequest(method, path, bodyTable, function(err, decoded, response)
        if generation ~= state_.lifecycleGeneration then
            safeCallback(callback, "SDK reinitialized during leaderboard request", nil, { status = 0 })
            return
        end
        if err then
            safeCallback(callback, tostring(err), decoded, response)
            return
        end
        local status = response and tonumber(response.status) or 0
        if status >= 200 and status < 300 and type(decoded) == "table" then
            if onSuccess then pcall(onSuccess, decoded) end
            safeCallback(callback, nil, decoded, response)
            return
        end
        local errMsg = (type(decoded) == "table" and (decoded.message or decoded.error))
            or ("leaderboard request failed (status=" .. tostring(status) .. ")")
        safeCallback(callback, tostring(errMsg), decoded, response)
    end)
end

--- Submits a score to a configured GameGrowth Pro leaderboard.
--- A single submission atomically updates every period enabled on the board.
---@param boardKey string Configured leaderboard key.
---@param score number Numeric score value.
---@param options table|function|nil Optional `{ displayName, metadata, returnPeriod, force, isDebug, userId, accountUserId }` or callback.
---@param callback function|nil Callback `(err, result, response)`.
function GameAlgo.SubmitScore(boardKey, score, options, callback)
    if type(options) == "function" and callback == nil then
        callback = options
        options = nil
    end
    options = type(options) == "table" and options or {}
    if not state_.gameKey or state_.gameKey == "" or not state_.transport then
        safeCallback(callback, "GameAlgo.Init must be called before SubmitScore", nil, nil)
        return false
    end
    local key = adFunnel_.trimText(boardKey)
    if key == "" then
        safeCallback(callback, "boardKey is required", nil, nil)
        return false
    end
    if not adFunnel_.leaderboard.isFiniteNumber(score) then
        safeCallback(callback, "score must be a finite number", nil, nil)
        return false
    end

    local userId = options.userId or state_.userId
    local accountUserId = options.accountUserId
    if accountUserId == nil then accountUserId = state_.accountUserId end
    local isDebug = options.isDebug
    if isDebug == nil then isDebug = state_.isDebug == true end
    local env = isDebug and "test" or "live"
    local cacheKey = key .. "\0" .. env .. "\0" .. tostring(userId or "") .. "\0" .. tostring(accountUserId or "")

    local explicitReturnPeriod = type(options.returnPeriod) == "string" and adFunnel_.trimText(options.returnPeriod) or ""
    if explicitReturnPeriod == "" then explicitReturnPeriod = nil end

    -- Local best-score deduplication avoids redundant HTTP traffic when score does not improve.
    if options.force ~= true and options.displayName == nil and options.metadata == nil then
        local cached = state_.leaderboardBestCache[cacheKey]
        if cached and cached.updateStrategy == "best" and cached.expiresAtMs ~= nil then
            local now = clockMs()
            local validWindow = now < cached.expiresAtMs
            local periodMatches
            if explicitReturnPeriod ~= nil then
                periodMatches = type(cached.primaryPeriod) == "table" and cached.primaryPeriod.periodType == explicitReturnPeriod
            else
                periodMatches = cached.requestedReturnPeriod == nil
                    or (type(cached.primaryPeriod) == "table" and cached.primaryPeriod.periodType == cached.defaultPrimaryPeriodType)
            end
            local improved = (cached.sortOrder == "asc" and score < cached.score)
                or (cached.sortOrder ~= "asc" and score > cached.score)
            if validWindow and periodMatches and not improved then
                safeCallback(callback, nil, {
                    ok = true,
                    boardKey = key,
                    env = cached.env or env,
                    playerId = cached.playerId,
                    sortOrder = cached.sortOrder,
                    updateStrategy = "best",
                    accepted = true,
                    updated = false,
                    deduped = true,
                    primaryPeriod = adFunnel_.leaderboard.clonePrimary(cached.primaryPeriod),
                    periods = adFunnel_.leaderboard.clonePeriods(cached.periods),
                }, { status = 200, localOnly = true })
                return true
            end
        end
    end

    local body = {
        userId = userId,
        accountUserId = accountUserId,
        isDebug = isDebug,
        score = score,
    }
    if options.displayName ~= nil then body.displayName = tostring(options.displayName) end
    if type(options.metadata) == "table" then body.metadata = options.metadata end
    if explicitReturnPeriod ~= nil then
        body.returnPeriod = explicitReturnPeriod
    end

    local sentAtMs = clockMs()
    state_.leaderboardSubmitSeq = (state_.leaderboardSubmitSeq or 0) + 1
    local reqSeq = state_.leaderboardSubmitSeq

    adFunnel_.leaderboard.dispatchHttp("POST", "/v1/leaderboards/" .. urlEncode(key) .. "/submit", body, callback, function(decoded)
        local existing = state_.leaderboardBestCache[cacheKey]
        if existing and (existing.reqSeq or 0) > reqSeq then
            return
        end
        if decoded.updateStrategy ~= "best" then
            state_.leaderboardBestCache[cacheKey] = nil
            return
        end
        local primary = decoded.primaryPeriod
        if type(primary) ~= "table" or not adFunnel_.leaderboard.isFiniteNumber(primary.score) then return end
        local nowAfter = clockMs()
        local hasTimedPeriod = false
        local minEndsAtMs = nil
        -- Use the tightest threshold across ALL active periods so a score beating a shorter period
        -- (e.g. today's daily best < all_time best) is never locally dropped as deduped.
        local dedupScore = primary.score
        if type(decoded.periods) == "table" then
            for _, item in ipairs(decoded.periods) do
                if type(item) == "table" then
                    if adFunnel_.leaderboard.isFiniteNumber(item.score) then
                        if decoded.sortOrder == "asc" then
                            if item.score > dedupScore then dedupScore = item.score end
                        else
                            if item.score < dedupScore then dedupScore = item.score end
                        end
                    end
                    if type(item.endsAt) == "string" and item.endsAt ~= "" then
                        hasTimedPeriod = true
                        local parsed = adFunnel_.leaderboard.parseIsoUtcMs(item.endsAt)
                        if parsed and (minEndsAtMs == nil or parsed < minEndsAtMs) then
                            minEndsAtMs = parsed
                        end
                    end
                end
            end
        end
        local expiresAtMs = nil
        if adFunnel_.leaderboard.isFiniteNumber(decoded.dedupTtlMs) then
            if decoded.dedupTtlMs > 0 then
                expiresAtMs = sentAtMs + math.min(decoded.dedupTtlMs, 300000)
            end
        elseif hasTimedPeriod and sentAtMs >= 1577836800000 and minEndsAtMs ~= nil and minEndsAtMs > sentAtMs then
            expiresAtMs = math.min(minEndsAtMs, sentAtMs + 60000)
        end
        if expiresAtMs ~= nil and expiresAtMs > nowAfter then
            local defaultPrimaryPeriodType = nil
            if explicitReturnPeriod == nil then
                defaultPrimaryPeriodType = primary.periodType
            elseif type(decoded.periods) == "table" and type(decoded.periods[1]) == "table" then
                defaultPrimaryPeriodType = decoded.periods[1].periodType
            end
            state_.leaderboardBestCache[cacheKey] = {
                score = dedupScore,
                sortOrder = decoded.sortOrder or "desc",
                env = decoded.env or env,
                updateStrategy = "best",
                playerId = decoded.playerId,
                primaryPeriod = primary,
                periods = decoded.periods,
                expiresAtMs = expiresAtMs,
                reqSeq = reqSeq,
                requestedReturnPeriod = explicitReturnPeriod,
                defaultPrimaryPeriodType = defaultPrimaryPeriodType,
            }
        else
            state_.leaderboardBestCache[cacheKey] = nil
        end
    end)
    return true
end

--- Fetches Top N entries along with the current player's real-time rank and optional neighbors.
---@param boardKey string Configured leaderboard key.
---@param options table|function|nil Optional `{ period, periodKey, limit, offset, aroundMe, includeMe, isDebug, userId, accountUserId }` or callback.
---@param callback function|nil Callback `(err, result, response)`.
function GameAlgo.GetLeaderboard(boardKey, options, callback)
    if type(options) == "function" and callback == nil then
        callback = options
        options = nil
    end
    options = type(options) == "table" and options or {}
    if not state_.gameKey or state_.gameKey == "" or not state_.transport then
        safeCallback(callback, "GameAlgo.Init must be called before GetLeaderboard", nil, nil)
        return false
    end
    local key = adFunnel_.trimText(boardKey)
    if key == "" then
        safeCallback(callback, "boardKey is required", nil, nil)
        return false
    end
    local includeMe = options.includeMe ~= false
    local isDebug = options.isDebug
    if isDebug == nil then isDebug = state_.isDebug == true end
    local query = adFunnel_.leaderboard.buildQuery({
        { "period", options.period },
        { "periodKey", options.periodKey },
        { "limit", options.limit },
        { "offset", options.offset },
        { "aroundMe", options.aroundMe },
        { "userId", includeMe and (options.userId or state_.userId) or nil },
        { "accountUserId", includeMe and (options.accountUserId ~= nil and options.accountUserId or state_.accountUserId) or nil },
        { "isDebug", isDebug and "true" or "false" },
    })
    adFunnel_.leaderboard.dispatchHttp("GET", "/v1/leaderboards/" .. urlEncode(key) .. query, nil, callback)
    return true
end

--- Fetches only the current player's rank for the current or previous period.
---@param boardKey string Configured leaderboard key.
---@param options table|function|nil Optional `{ period, periodKey, isDebug, userId, accountUserId }` or callback.
---@param callback function|nil Callback `(err, result, response)`.
function GameAlgo.GetMyRank(boardKey, options, callback)
    if type(options) == "function" and callback == nil then
        callback = options
        options = nil
    end
    options = type(options) == "table" and options or {}
    if not state_.gameKey or state_.gameKey == "" or not state_.transport then
        safeCallback(callback, "GameAlgo.Init must be called before GetMyRank", nil, nil)
        return false
    end
    local key = adFunnel_.trimText(boardKey)
    if key == "" then
        safeCallback(callback, "boardKey is required", nil, nil)
        return false
    end
    local isDebug = options.isDebug
    if isDebug == nil then isDebug = state_.isDebug == true end
    local query = adFunnel_.leaderboard.buildQuery({
        { "period", options.period },
        { "periodKey", options.periodKey },
        { "userId", options.userId or state_.userId },
        { "accountUserId", options.accountUserId ~= nil and options.accountUserId or state_.accountUserId },
        { "isDebug", isDebug and "true" or "false" },
    })
    adFunnel_.leaderboard.dispatchHttp("GET", "/v1/leaderboards/" .. urlEncode(key) .. "/me" .. query, nil, callback)
    return true
end

-- =========================================================================
-- Cloud Backend V1 (L1 Cloud Saves, Shared KV, Short-Code Shares, L2 Actions)
-- =========================================================================

adFunnel_.cloud = {}

function adFunnel_.cloud.cloneValue(value, depth)
    depth = depth or 0
    if type(value) ~= "table" or depth > 32 then return value end
    local copy = {}
    for k, v in pairs(value) do
        copy[k] = adFunnel_.cloud.cloneValue(v, depth + 1)
    end
    return copy
end

function adFunnel_.cloud.getHeader(response, targetName)
    if type(response) ~= "table" then return nil end
    local headers = response.headers
    if type(headers) ~= "table" then return nil end
    local lower = string.lower(targetName)
    for k, v in pairs(headers) do
        if type(k) == "string" and string.lower(k) == lower and v ~= nil and tostring(v) ~= "" then
            return tostring(v)
        end
    end
    return nil
end

function adFunnel_.cloud.cacheGet(cacheKey)
    if type(state_.cloudEtagCache) ~= "table" then return nil end
    return state_.cloudEtagCache[cacheKey]
end

function adFunnel_.cloud.cacheSet(cacheKey, etag, value)
    if type(etag) ~= "string" or etag == "" then return end
    if type(state_.cloudEtagCache) ~= "table" then state_.cloudEtagCache = {} end
    if type(state_.cloudEtagOrder) ~= "table" then state_.cloudEtagOrder = {} end
    if state_.cloudEtagCache[cacheKey] == nil then
        table.insert(state_.cloudEtagOrder, cacheKey)
    end
    state_.cloudEtagCache[cacheKey] = {
        etag = etag,
        value = adFunnel_.cloud.cloneValue(value),
    }
    while #state_.cloudEtagOrder > 128 do
        local oldest = table.remove(state_.cloudEtagOrder, 1)
        if oldest ~= nil then state_.cloudEtagCache[oldest] = nil end
    end
end

function adFunnel_.cloud.cacheDelete(cacheKey)
    if type(state_.cloudEtagCache) == "table" then
        state_.cloudEtagCache[cacheKey] = nil
    end
end

function adFunnel_.cloud.saveCacheKey(isDebug, userId, scope, slot, accountUserId)
    local owner = (type(accountUserId) == "string" and accountUserId ~= "") and ("acct:" .. accountUserId) or tostring(userId or "")
    return "save\0" .. (isDebug and "test" or "prod") .. "\0" .. owner .. "\0" .. tostring(scope or "public") .. "\0" .. tostring(slot or "")
end

function adFunnel_.cloud.resolveAccountUserId(options)
    if type(options) == "table" and options.accountUserId ~= nil then
        local explicit = adFunnel_.trimText(options.accountUserId)
        return explicit ~= "" and explicit or nil
    end
    if type(options) == "table" and options.userId ~= nil and adFunnel_.trimText(options.userId) ~= "" then
        return nil
    end
    local resolved = adFunnel_.trimText(state_.accountUserId)
    return resolved ~= "" and resolved or nil
end

function adFunnel_.cloud.buildIdentityHeaders(userId, accountUserId, extra)
    local headers = { ["X-GameAlgo-User-Id"] = userId }
    if accountUserId ~= nil and accountUserId ~= "" then
        headers["X-GameAlgo-Account-User-Id"] = accountUserId
    end
    if type(extra) == "table" then
        for k, v in pairs(extra) do
            if v ~= nil and tostring(v) ~= "" then
                headers[k] = tostring(v)
            end
        end
    end
    return headers
end

function adFunnel_.cloud.isNonNegInt(value)
    return adFunnel_.leaderboard.isFiniteNumber(value) and value >= 0 and math.floor(value) == value
end

function adFunnel_.cloud.dispatchHttp(method, path, bodyTable, extraHeaders, options, callback, onResponse, requestBaseUrl)
    local generation = state_.lifecycleGeneration
    local headers = {
        ["X-GameAlgo-Key"] = state_.gameKey,
        ["Accept"] = "application/json",
    }
    if type(extraHeaders) == "table" then
        for k, v in pairs(extraHeaders) do
            if v ~= nil and tostring(v) ~= "" then
                headers[k] = tostring(v)
            end
        end
    end

    local body = nil
    if bodyTable ~= nil then
        local encodeOk, encoded = pcall(cjson.encode, bodyTable)
        if not encodeOk then
            safeCallback(callback, "Failed to encode cloud request JSON: " .. tostring(encoded), nil, nil)
            return false
        end
        headers["Content-Type"] = "application/json"
        body = encoded
    end

    local baseUrl = requestBaseUrl or state_.cloudBaseUrl or state_.baseUrl
    local timeoutMs = type(options) == "table" and adFunnel_.leaderboard.isFiniteNumber(options.timeoutMs) and options.timeoutMs > 0
        and math.floor(options.timeoutMs) or 10000

    local settled = false
    local function handleResult(transportErr, response)
        if settled then return end
        settled = true
        if generation ~= state_.lifecycleGeneration then
            safeCallback(callback, "SDK reinitialized during cloud request", nil, { status = 0 })
            return
        end
        local status = type(response) == "table" and tonumber(response.status) or 0
        local decoded = nil
        if type(response) == "table" and type(response.body) == "string" and response.body ~= "" then
            local ok, parsed = pcall(cjson.decode, response.body)
            if ok then decoded = parsed end
        end
        if onResponse then
            local handled = onResponse(status, decoded, response, transportErr)
            if handled == true then return end
        end
        if status >= 200 and status < 300 and type(decoded) == "table" then
            safeCallback(callback, nil, decoded, response)
            return
        end
        local errMsg = (type(decoded) == "table" and (decoded.message or decoded.error))
            or (transportErr and tostring(transportErr))
            or ("cloud request failed (status=" .. tostring(status) .. ")")
        safeCallback(callback, tostring(errMsg), decoded, response)
    end

    local reqOk, reqErr = pcall(function()
        return state_.transport.Request({
            method = method,
            url = trimSlash(baseUrl) .. path,
            headers = headers,
            body = body,
            timeoutMs = timeoutMs,
        }, handleResult)
    end)
    if not reqOk then
        handleResult(tostring(reqErr), nil)
        return false
    end
    return true
end

-- Live Ops uses the game API origin. Never substitute the local userId or
-- accountUserId for a verified cloud session, or retry a reward write.
--- Open a verified, game-scoped social handle. Close it when the account changes.
function GameAlgo.OpenSocial(options, callback)
    options = type(options) == "table" and options or {}
    local token = adFunnel_.trimText(options.cloudToken)
    if token == "" or not state_.transport or not state_.gameKey then
        safeCallback(callback, "Initialize GameAlgo and supply a verified cloudToken", nil, nil)
        return false
    end
    local generation = state_.lifecycleGeneration
    local suffix = state_.isDebug and "?isDebug=1" or ""
    local closed, selfCode = false, nil
    local function post(action, body, done)
        if closed or generation ~= state_.lifecycleGeneration then
            safeCallback(done, "Social session closed", nil, nil)
            return false
        end
        body.self = selfCode
        return adFunnel_.cloud.dispatchHttp("POST", "/v1/cloud/social/" .. action .. suffix, body,
            {["X-GameAlgo-Cloud-Token"] = token}, options, function(err, data, response)
                if closed then safeCallback(done, "Social session closed", nil, nil)
                else safeCallback(done, err, data, response) end
            end)
    end
    return post("profile", { name = options.name, version = 1 }, function(err, profile, response)
        if err or not profile or not profile.code then
            safeCallback(callback, err or "Missing social profile", nil, response)
            return
        end
        selfCode = profile.code
        local key = "gamealgo:social:v1:" .. profile.gameId .. ":" .. profile.env .. ":" .. selfCode
        local handle = { profile = profile }
        local rooms, history, watching = {}, {}, {}
        local sessions = setmetatable({}, {__mode="v"})
        local function roomSession(input)
            if input.channel ~= "room" or not input.target then return nil end
            local entry = sessions[input.target] or {}
            sessions[input.target] = entry
            return entry
        end
        local function reload()
            local saved = storageGet(key)
            if type(saved) == "table" then history = saved end
        end
        local function peer(m)
            if m.channel == "direct" and m.sender ~= selfCode then return m.sender end
            return m.target
        end
        local function save(channel, target, messages, mark)
            if closed or generation ~= state_.lifecycleGeneration then return false end
            local room = channel == "room"
            if not room then reload() end
            local rows = room and (rooms[target] or {}) or history
            local seen, counts, keep = {}, {}, {}
            for _, m in ipairs(rows) do seen[m.id] = true end
            for _, m in ipairs(messages) do
                if not seen[m.id] then
                    seen[m.id] = true
                    local copy = {}
                    for k,v in pairs(m) do copy[k] = v end
                    copy.unread = m.sender ~= selfCode
                    rows[#rows+1] = copy
                end
            end
            -- Maker checkpoints the SDK snapshot as a unit. Bound the history to 512 KiB.
            local bytes = 2
            for i = #rows, 1, -1 do
                local m = rows[i]
                if mark and m.channel == channel and peer(m) == target then m.unread = false end
                local group = m.channel == "direct" and peer(m) or m.channel
                local count = counts[group] or 0
                if count < (m.channel == "direct" and 500 or 200) then
                    bytes = bytes + #cjson.encode(m) + 1
                    if bytes > 512 * 1024 then break end
                    keep[#keep+1] = m
                    counts[group] = count + 1
                end
            end
            local nextRows, kept = {}, {}
            for i = #keep, 1, -1 do
                nextRows[#nextRows+1] = keep[i]
                kept[keep[i].id] = true
            end
            if room then rooms[target] = nextRows; return false end
            history = nextRows
            if not state_.persistentStorageAvailable or not storageSet(key, history) then return false end
            for _, m in ipairs(messages) do if not kept[m.id] then return false end end
            return true
        end
        function handle:Friends(done)
            return post("friends", {}, function(e, result, res)
                if not e and (result.friendsVersion or 0) >= (self.profile.friendsVersion or 0) then
                    self.profile = result
                end
                safeCallback(done, e, result, res)
            end)
        end
        local function refreshRoster(version, done)
            if version and version > (handle.profile.friendsVersion or -1) then
                return handle:Friends(function(e) done(e) end)
            end
            done(nil)
        end
        -- Only observe the visible rows. Stopping also suppresses an in-flight callback.
        function handle:WatchPresence(codes, done)
            local scheduler, task = state_.scheduler, nil
            if closed or not scheduler or not scheduler.Schedule or type(codes) ~= "table" or #codes > 100 then
                safeCallback(done, "Expected up to 100 contact codes and an active social session", nil, nil)
                return nil
            end
            local visible, requested, previous = {}, {}, nil
            for _,code in ipairs(codes) do visible[code] = true; requested[#requested+1] = code end
            if #requested == 0 then safeCallback(done, nil, {}, nil); return function() end end
            local function stop()
                watching[stop] = nil
                if task and scheduler.Cancel then scheduler:Cancel(task) end
            end
            local function poll()
                if not watching[stop] or generation ~= state_.lifecycleGeneration then return end
                post("presence", {codes=requested}, function(e,data,res)
                    if not watching[stop] then return end
                    refreshRoster(not e and data.friendsVersion, function(err)
                        if not watching[stop] then return end
                        if e or err then
                            safeCallback(done, e or err, nil, res)
                            if res and (res.status == 401 or res.status == 403 or res.status == 404) then stop() end
                        else
                            local online = {}
                            for _,code in ipairs(data.online or {}) do online[code] = true end
                            for _,c in ipairs(self.profile.contacts or {}) do
                                if visible[c.code] then c.online = c.status == "friend" and online[c.code] == true end
                            end
                            local snapshot = table.concat(data.online or {}, ",") .. ":" .. tostring(data.friendsVersion)
                            if snapshot ~= previous then safeCallback(done, nil, data.online, res) end
                            previous = snapshot
                        end
                        if watching[stop] then task = scheduler:Schedule(30000, poll) end
                    end)
                end)
            end
            watching[stop] = true
            poll()
            return stop
        end
        function handle:Friend(action, target, done)
            return post("friend", {action=action,target=target}, done)
        end
        function handle:Send(input, done)
            local session = roomSession(input)
            return post("send", {channel=input.channel,target=input.target,kind=input.kind,
                text=input.text,nonce=input.nonce or randomId("social")}, function(e, result, res)
                if not e and result.message and (input.channel ~= "room" or session == sessions[input.target]) then
                    local m = result.message
                    result.persisted = save(m.channel, m.target, {m})
                end
                safeCallback(done, e, result, res)
            end)
        end
        function handle:Invite(target, roomCode, done)
            return self:Send({channel="direct",target=target,kind="invite",text=roomCode},done)
        end
        function handle:Sync(input, done)
            local session = roomSession(input)
            return post("sync", {channel=input.channel,target=input.target,cursor=input.cursor}, function(e, page, res)
                if e then safeCallback(done, e, nil, res); return end
                if input.channel == "room" and session ~= sessions[input.target] then
                    safeCallback(done, "Room subscription closed", nil, res)
                    return
                end
                local function finish(failure)
                    -- Retry failed roster refreshes on the next sync without hiding an acknowledged message.
                    refreshRoster(page.friendsVersion, function() safeCallback(done, failure, page, res) end)
                end
                local messages = page.messages or {}
                page.persisted = (#messages > 0) and save(input.channel, page.target, messages) or false
                if input.channel == "direct" and page.persisted then
                    local ids = {}
                    for _, m in ipairs(messages) do ids[#ids+1] = m.id end
                    post("ack", {ids=ids}, function(ackErr)
                        page.acknowledged = not ackErr
                        finish(ackErr)
                    end)
                else finish(nil) end
            end)
        end
        function handle:Report(message, reason, done)
            return post("report", {message=message,reason=reason}, done)
        end
        function handle:History(channel, target)
            if closed or generation ~= state_.lifecycleGeneration then return {} end
            if channel ~= "room" then reload() end
            local result = {}
            for _, m in ipairs(channel == "room" and (rooms[target] or {}) or history) do
                if m.channel == channel and (not target or peer(m) == target) then
                    local copy = {}
                    for k,v in pairs(m) do copy[k] = v end
                    result[#result+1] = copy
                end
            end
            return result
        end
        function handle:MarkRead(channel, target) return save(channel,target,{},true) end
        function handle:LeaveRoom(roomId)
            sessions[roomId] = nil
            rooms[roomId] = nil
            for stop, room in pairs(watching) do if room == roomId then stop() end end
        end
        --- Schedule one request at a time on Maker's existing update driver.
        function handle:Watch(input, done)
            local scheduler = state_.scheduler
            if closed or not scheduler or not scheduler.Schedule then
                safeCallback(done, "Social watch needs an active SDK scheduler", nil, nil)
                return nil
            end
            local query = {channel=input.channel, target=input.target, cursor=input.cursor}
            local interval = math.max(2000, tonumber(input.intervalMs) or 4000)
            local task, stopped
            local function stop()
                stopped = true
                if task and scheduler.Cancel then scheduler:Cancel(task) end
                if query.channel == "room" and query.target then sessions[query.target] = nil; rooms[query.target] = nil end
                watching[stop] = nil
            end
            local function poll()
                if stopped or closed or generation ~= state_.lifecycleGeneration then return end
                self:Sync(query, function(e, page, res)
                    if stopped or closed or generation ~= state_.lifecycleGeneration then return end
                    if page then
                        query.cursor = page.cursor
                        if query.channel == "world" then query.target = page.target end
                    end
                    safeCallback(done, e, page, res)
                    if stopped or closed then return end
                    if e and res and (res.status == 401 or res.status == 403) then stop(); return end
                    local active = page and #(page.messages or {}) > 0
                    if not input.intervalMs and active then interval = 4000 end
                    task = scheduler:Schedule(e and math.max(15000,interval) or interval, poll)
                    if not input.intervalMs and not active then interval = math.min(30000, interval * 2) end
                end)
            end
            watching[stop] = (query.channel == "room" and query.target) or true
            poll()
            return stop
        end
        function handle:Close()
            for stop in pairs(watching) do stop() end
            closed, history, rooms, token = true, {}, {}, nil
        end
        safeCallback(callback, nil, handle, response)
    end)
end

adFunnel_.liveOps = {}

function adFunnel_.liveOps.request(path, body, options, callback)
    if type(options) == "function" then callback, options = options, nil end
    options = type(options) == "table" and options or {}
    if not state_.gameKey or state_.gameKey == "" or not state_.transport then
        safeCallback(callback, "GameAlgo.Init must be called before Live Ops", nil, nil)
        return false
    end
    local headers = {}
    local token = adFunnel_.trimText(options.cloudToken)
    if path ~= "crashes" and token ~= "" then
        headers["X-GameAlgo-Cloud-Token"] = token
    elseif path ~= "state" and path ~= "crashes" then
        safeCallback(callback, "Live Ops requires a verified cloud session", nil, { status = 401 })
        return false
    end
    if path == "state" then
        path = path .. adFunnel_.leaderboard.buildQuery({
            { "platform", options.platform or state_.platform },
            { "clientBuild", options.clientBuild or state_.appVersion },
        })
    elseif path ~= "mail" and (type(body) ~= "table" or body.cloudToken ~= nil) then
        safeCallback(callback, "Expected a Live Ops body with cloudToken passed separately", nil, nil)
        return false
    end
    return adFunnel_.cloud.dispatchHttp(body and "POST" or "GET", "/v1/liveops/" .. path,
        body, headers, options, callback, nil, state_.baseUrl)
end

function GameAlgo.GetLiveOpsState(options, callback)
    return adFunnel_.liveOps.request("state", nil, options, callback)
end

function GameAlgo.SyncLiveOpsPlayer(profile, options, callback)
    profile = type(profile) == "table" and profile or {}
    return adFunnel_.liveOps.request("players/sync", {
        platform = profile.platform or state_.platform,
        clientBuild = profile.clientBuild or state_.appVersion,
        nickname = profile.nickname,
        metadata = profile.metadata,
    }, options, callback)
end

function GameAlgo.ListLiveOpsMail(options, callback)
    return adFunnel_.liveOps.request("mail", nil, options, callback)
end

function GameAlgo.ClaimLiveOpsMail(mailId, options, callback)
    local id = adFunnel_.trimText(mailId)
    if id == "" or id == "." or id == ".." then
        safeCallback(callback, "Invalid mailId", nil, nil)
        return false
    end
    return adFunnel_.liveOps.request("mail/" .. urlEncode(id) .. "/claim", {}, options, callback)
end

function GameAlgo.RedeemLiveOpsCode(code, options, callback)
    local value = adFunnel_.trimText(code)
    if value == "" then
        safeCallback(callback, "code is required", nil, nil)
        return false
    end
    return adFunnel_.liveOps.request("redeem", { code = value }, options, callback)
end

function GameAlgo.SubmitLiveOpsFeedback(input, options, callback)
    return adFunnel_.liveOps.request("feedback", input, options, callback)
end

function GameAlgo.RecordLiveOpsLedger(entry, options, callback)
    return adFunnel_.liveOps.request("ledger", entry, options, callback)
end

function GameAlgo.ReportLiveOpsCrash(crash, options, callback)
    return adFunnel_.liveOps.request("crashes", crash, options, callback)
end

--- Lists active cloud save slot metadata for the current player.
---@param options table|function|nil Optional `{ scope, isDebug, userId, timeoutMs }` or callback.
---@param callback function|nil Callback `(err, result, response)`.
function GameAlgo.ListCloudSaves(options, callback)
    if type(options) == "function" and callback == nil then
        callback = options
        options = nil
    end
    options = type(options) == "table" and options or {}
    if not state_.gameKey or state_.gameKey == "" or not state_.transport then
        safeCallback(callback, "GameAlgo.Init must be called before ListCloudSaves", nil, nil)
        return false
    end
    local userId = adFunnel_.trimText(options.userId or state_.userId)
    if userId == "" then
        safeCallback(callback, "userId is required", nil, nil)
        return false
    end
    local accountUserId = adFunnel_.cloud.resolveAccountUserId(options)
    local isDebug = options.isDebug
    if isDebug == nil then isDebug = state_.isDebug == true end
    local query = adFunnel_.leaderboard.buildQuery({
        { "scope", options.scope },
        { "isDebug", isDebug and "true" or nil },
    })
    return adFunnel_.cloud.dispatchHttp("GET", "/v1/cloud/saves" .. query, nil, adFunnel_.cloud.buildIdentityHeaders(userId, accountUserId), options, callback)
end

--- Reads a cloud save slot with automatic in-memory ETag / 304 caching.
---@param slot string Save slot name (e.g. "main").
---@param options table|function|nil Optional `{ scope, bypassCache, isDebug, userId, timeoutMs }` or callback.
---@param callback function|nil Callback `(err, result, response)`.
function GameAlgo.GetCloudSave(slot, options, callback)
    if type(options) == "function" and callback == nil then
        callback = options
        options = nil
    end
    options = type(options) == "table" and options or {}
    if not state_.gameKey or state_.gameKey == "" or not state_.transport then
        safeCallback(callback, "GameAlgo.Init must be called before GetCloudSave", nil, nil)
        return false
    end
    local cleanSlot = adFunnel_.trimText(slot)
    if cleanSlot == "" then
        safeCallback(callback, "slot is required", nil, nil)
        return false
    end
    local userId = adFunnel_.trimText(options.userId or state_.userId)
    if userId == "" then
        safeCallback(callback, "userId is required", nil, nil)
        return false
    end
    local accountUserId = adFunnel_.cloud.resolveAccountUserId(options)
    local scope = type(options.scope) == "string" and adFunnel_.trimText(options.scope) or "public"
    if scope == "" then scope = "public" end
    local isDebug = options.isDebug
    if isDebug == nil then isDebug = state_.isDebug == true end
    local cacheKey = adFunnel_.cloud.saveCacheKey(isDebug, userId, scope, cleanSlot, accountUserId)
    local cached = options.bypassCache ~= true and adFunnel_.cloud.cacheGet(cacheKey) or nil
    local headers = adFunnel_.cloud.buildIdentityHeaders(userId, accountUserId)
    if cached and cached.etag then headers["If-None-Match"] = cached.etag end
    local query = adFunnel_.leaderboard.buildQuery({
        { "scope", options.scope },
        { "isDebug", isDebug and "true" or nil },
    })
    return adFunnel_.cloud.dispatchHttp("GET", "/v1/cloud/saves/" .. urlEncode(cleanSlot) .. query, nil, headers, options, callback, function(status, decoded, response)
        if status == 304 and cached then
            local result = adFunnel_.cloud.cloneValue(cached.value)
            result.etag = cached.etag
            result.notModified = true
            safeCallback(callback, nil, result, response)
            return true
        end
        if status >= 200 and status < 300 and type(decoded) == "table" then
            local etag = adFunnel_.cloud.getHeader(response, "etag")
            if decoded.exists == true and etag then
                adFunnel_.cloud.cacheSet(cacheKey, etag, decoded)
                decoded.etag = etag
            elseif decoded.exists == false then
                adFunnel_.cloud.cacheDelete(cacheKey)
            end
            decoded.notModified = false
            safeCallback(callback, nil, decoded, response)
            return true
        end
        return false
    end)
end

--- Writes a public cloud save slot with optional CAS optimistic lock (`expectedRevision`).
---@param slot string Save slot name.
---@param data any JSON-serializable save payload.
---@param options table|function|nil Optional `{ expectedRevision, scope, isDebug, userId, timeoutMs }` or callback.
---@param callback function|nil Callback `(err, result, response)`. On 409 conflict, `result.current` carries latest server state.
function GameAlgo.PutCloudSave(slot, data, options, callback)
    if type(options) == "function" and callback == nil then
        callback = options
        options = nil
    end
    options = type(options) == "table" and options or {}
    if not state_.gameKey or state_.gameKey == "" or not state_.transport then
        safeCallback(callback, "GameAlgo.Init must be called before PutCloudSave", nil, nil)
        return false
    end
    local cleanSlot = adFunnel_.trimText(slot)
    if cleanSlot == "" then
        safeCallback(callback, "slot is required", nil, nil)
        return false
    end
    if data == nil then
        safeCallback(callback, "data is required", nil, nil)
        return false
    end
    if options.expectedRevision ~= nil and not adFunnel_.cloud.isNonNegInt(options.expectedRevision) then
        safeCallback(callback, "expectedRevision must be a non-negative integer", nil, nil)
        return false
    end
    local userId = adFunnel_.trimText(options.userId or state_.userId)
    if userId == "" then
        safeCallback(callback, "userId is required", nil, nil)
        return false
    end
    local accountUserId = adFunnel_.cloud.resolveAccountUserId(options)
    local scope = type(options.scope) == "string" and adFunnel_.trimText(options.scope) or "public"
    if scope == "" then scope = "public" end
    local isDebug = options.isDebug
    if isDebug == nil then isDebug = state_.isDebug == true end
    local body = { data = data, userId = userId }
    if options.scope ~= nil then body.scope = options.scope end
    if options.expectedRevision ~= nil then body.expectedRevision = options.expectedRevision end
    if isDebug then body.isDebug = true end
    local cacheKey = adFunnel_.cloud.saveCacheKey(isDebug, userId, scope, cleanSlot, accountUserId)
    return adFunnel_.cloud.dispatchHttp("PUT", "/v1/cloud/saves/" .. urlEncode(cleanSlot), body, adFunnel_.cloud.buildIdentityHeaders(userId, accountUserId), options, callback, function(status)
        if status >= 200 and status < 300 then
            adFunnel_.cloud.cacheDelete(cacheKey)
        end
        return false
    end)
end

--- Soft-deletes a public cloud save slot, creating a monotonic tombstone.
---@param slot string Save slot name.
---@param options table|function|nil Optional `{ expectedRevision, scope, isDebug, userId, timeoutMs }` or callback.
---@param callback function|nil Callback `(err, result, response)`.
function GameAlgo.DeleteCloudSave(slot, options, callback)
    if type(options) == "function" and callback == nil then
        callback = options
        options = nil
    end
    options = type(options) == "table" and options or {}
    if not state_.gameKey or state_.gameKey == "" or not state_.transport then
        safeCallback(callback, "GameAlgo.Init must be called before DeleteCloudSave", nil, nil)
        return false
    end
    local cleanSlot = adFunnel_.trimText(slot)
    if cleanSlot == "" then
        safeCallback(callback, "slot is required", nil, nil)
        return false
    end
    if options.expectedRevision ~= nil and not adFunnel_.cloud.isNonNegInt(options.expectedRevision) then
        safeCallback(callback, "expectedRevision must be a non-negative integer", nil, nil)
        return false
    end
    local userId = adFunnel_.trimText(options.userId or state_.userId)
    if userId == "" then
        safeCallback(callback, "userId is required", nil, nil)
        return false
    end
    local accountUserId = adFunnel_.cloud.resolveAccountUserId(options)
    local scope = type(options.scope) == "string" and adFunnel_.trimText(options.scope) or "public"
    if scope == "" then scope = "public" end
    local isDebug = options.isDebug
    if isDebug == nil then isDebug = state_.isDebug == true end
    local query = adFunnel_.leaderboard.buildQuery({
        { "scope", options.scope },
        { "expectedRevision", options.expectedRevision },
        { "isDebug", isDebug and "true" or nil },
    })
    local cacheKey = adFunnel_.cloud.saveCacheKey(isDebug, userId, scope, cleanSlot, accountUserId)
    return adFunnel_.cloud.dispatchHttp("DELETE", "/v1/cloud/saves/" .. urlEncode(cleanSlot) .. query, nil, adFunnel_.cloud.buildIdentityHeaders(userId, accountUserId), options, callback, function(status)
        if status >= 200 and status < 300 then
            adFunnel_.cloud.cacheDelete(cacheKey)
        end
        return false
    end)
end

--- Reads a single public shared KV entry with automatic ETag / 304 caching.
---@param namespace string KV namespace (cannot start with `_`).
---@param key string Item key.
---@param options table|function|nil Optional `{ bypassCache, isDebug, timeoutMs }` or callback.
---@param callback function|nil Callback `(err, result, response)`.
function GameAlgo.GetCloudKv(namespace, key, options, callback)
    if type(options) == "function" and callback == nil then
        callback = options
        options = nil
    end
    options = type(options) == "table" and options or {}
    if not state_.gameKey or state_.gameKey == "" or not state_.transport then
        safeCallback(callback, "GameAlgo.Init must be called before GetCloudKv", nil, nil)
        return false
    end
    local cleanNs = adFunnel_.trimText(namespace)
    local cleanKey = adFunnel_.trimText(key)
    if cleanNs == "" then
        safeCallback(callback, "namespace is required", nil, nil)
        return false
    end
    if cleanKey == "" then
        safeCallback(callback, "key is required", nil, nil)
        return false
    end
    local isDebug = options.isDebug
    if isDebug == nil then isDebug = state_.isDebug == true end
    local cacheKey = "kv\0" .. (isDebug and "test" or "prod") .. "\0" .. cleanNs .. "\0" .. cleanKey
    local cached = options.bypassCache ~= true and adFunnel_.cloud.cacheGet(cacheKey) or nil
    local headers = {}
    if cached and cached.etag then headers["If-None-Match"] = cached.etag end
    local query = adFunnel_.leaderboard.buildQuery({
        { "isDebug", isDebug and "true" or nil },
    })
    return adFunnel_.cloud.dispatchHttp("GET", "/v1/cloud/kv/" .. urlEncode(cleanNs) .. "/" .. urlEncode(cleanKey) .. query, nil, headers, options, callback, function(status, decoded, response)
        if status == 304 and cached then
            local result = adFunnel_.cloud.cloneValue(cached.value)
            result.etag = cached.etag
            result.notModified = true
            safeCallback(callback, nil, result, response)
            return true
        end
        if status >= 200 and status < 300 and type(decoded) == "table" then
            local etag = adFunnel_.cloud.getHeader(response, "etag")
            if etag then
                adFunnel_.cloud.cacheSet(cacheKey, etag, decoded)
                decoded.etag = etag
            end
            decoded.notModified = false
            safeCallback(callback, nil, decoded, response)
            return true
        end
        return false
    end)
end

--- Batch reads up to 20 public shared KV entries in a namespace.
---@param namespace string KV namespace.
---@param keys table Array of 1..20 key strings.
---@param options table|function|nil Optional `{ isDebug, timeoutMs }` or callback.
---@param callback function|nil Callback `(err, result, response)`.
function GameAlgo.MgetCloudKv(namespace, keys, options, callback)
    if type(options) == "function" and callback == nil then
        callback = options
        options = nil
    end
    options = type(options) == "table" and options or {}
    if not state_.gameKey or state_.gameKey == "" or not state_.transport then
        safeCallback(callback, "GameAlgo.Init must be called before MgetCloudKv", nil, nil)
        return false
    end
    local cleanNs = adFunnel_.trimText(namespace)
    if cleanNs == "" then
        safeCallback(callback, "namespace is required", nil, nil)
        return false
    end
    if type(keys) ~= "table" or #keys == 0 then
        safeCallback(callback, "keys must contain at least one key", nil, nil)
        return false
    end
    if #keys > 20 then
        safeCallback(callback, "MgetCloudKv supports at most 20 keys", nil, nil)
        return false
    end
    local cleaned = {}
    for i = 1, #keys do
        local k = adFunnel_.trimText(keys[i])
        if k == "" then
            safeCallback(callback, "keys must not contain empty strings", nil, nil)
            return false
        end
        cleaned[i] = k
    end
    local isDebug = options.isDebug
    if isDebug == nil then isDebug = state_.isDebug == true end
    local query = adFunnel_.leaderboard.buildQuery({
        { "keys", table.concat(cleaned, ",") },
        { "isDebug", isDebug and "true" or nil },
    })
    return adFunnel_.cloud.dispatchHttp("GET", "/v1/cloud/kv/" .. urlEncode(cleanNs) .. query, nil, nil, options, callback)
end

--- Queries public shared KV entries by numeric `scoreIndex` range.
---@param namespace string KV namespace.
---@param options table|function|nil Optional `{ minScore, maxScore, order, limit, isDebug, timeoutMs }` or callback.
---@param callback function|nil Callback `(err, result, response)`.
function GameAlgo.QueryCloudKvByScore(namespace, options, callback)
    if type(options) == "function" and callback == nil then
        callback = options
        options = nil
    end
    options = type(options) == "table" and options or {}
    if not state_.gameKey or state_.gameKey == "" or not state_.transport then
        safeCallback(callback, "GameAlgo.Init must be called before QueryCloudKvByScore", nil, nil)
        return false
    end
    local cleanNs = adFunnel_.trimText(namespace)
    if cleanNs == "" then
        safeCallback(callback, "namespace is required", nil, nil)
        return false
    end
    local isDebug = options.isDebug
    if isDebug == nil then isDebug = state_.isDebug == true end
    local query = adFunnel_.leaderboard.buildQuery({
        { "minScore", options.minScore },
        { "maxScore", options.maxScore },
        { "order", options.order },
        { "limit", options.limit },
        { "isDebug", isDebug and "true" or nil },
    })
    return adFunnel_.cloud.dispatchHttp("GET", "/v1/cloud/kv/" .. urlEncode(cleanNs) .. query, nil, nil, options, callback)
end

--- Creates an immutable short-code share (blueprint, deck, outfit, replay, etc.).
---@param data any JSON-serializable share payload (<= 128 KB raw).
---@param options table|function|nil Optional `{ category, ttlSeconds, isDebug, userId, timeoutMs }` or callback.
---@param callback function|nil Callback `(err, result, response)`.
function GameAlgo.CreateCloudShare(data, options, callback)
    if type(options) == "function" and callback == nil then
        callback = options
        options = nil
    end
    options = type(options) == "table" and options or {}
    if not state_.gameKey or state_.gameKey == "" or not state_.transport then
        safeCallback(callback, "GameAlgo.Init must be called before CreateCloudShare", nil, nil)
        return false
    end
    if data == nil then
        safeCallback(callback, "data is required", nil, nil)
        return false
    end
    local userId = adFunnel_.trimText(options.userId or state_.userId)
    if userId == "" then
        safeCallback(callback, "userId is required", nil, nil)
        return false
    end
    local accountUserId = adFunnel_.cloud.resolveAccountUserId(options)
    local isDebug = options.isDebug
    if isDebug == nil then isDebug = state_.isDebug == true end
    local body = { data = data, userId = userId }
    if options.category ~= nil then body.category = tostring(options.category) end
    if options.ttlSeconds ~= nil then body.ttlSeconds = options.ttlSeconds end
    if isDebug then body.isDebug = true end
    return adFunnel_.cloud.dispatchHttp("POST", "/v1/cloud/shares", body, adFunnel_.cloud.buildIdentityHeaders(userId, accountUserId), options, callback)
end

--- Publicly reads a short-code share by code (no userId required, ETag / 304 cached).
---@param code string Share code (e.g. "8CNMN8GB").
---@param options table|function|nil Optional `{ bypassCache, isDebug, timeoutMs }` or callback.
---@param callback function|nil Callback `(err, result, response)`.
function GameAlgo.GetCloudShare(code, options, callback)
    if type(options) == "function" and callback == nil then
        callback = options
        options = nil
    end
    options = type(options) == "table" and options or {}
    if not state_.gameKey or state_.gameKey == "" or not state_.transport then
        safeCallback(callback, "GameAlgo.Init must be called before GetCloudShare", nil, nil)
        return false
    end
    local cleanCode = adFunnel_.trimText(code)
    if cleanCode == "" then
        safeCallback(callback, "code is required", nil, nil)
        return false
    end
    local isDebug = options.isDebug
    if isDebug == nil then isDebug = state_.isDebug == true end
    local cacheKey = "share\0" .. (isDebug and "test" or "prod") .. "\0" .. string.upper(cleanCode)
    local cached = options.bypassCache ~= true and adFunnel_.cloud.cacheGet(cacheKey) or nil
    local headers = {}
    if cached and cached.etag then headers["If-None-Match"] = cached.etag end
    local query = adFunnel_.leaderboard.buildQuery({
        { "isDebug", isDebug and "true" or nil },
    })
    return adFunnel_.cloud.dispatchHttp("GET", "/v1/cloud/shares/" .. urlEncode(cleanCode) .. query, nil, headers, options, callback, function(status, decoded, response)
        if status == 304 and cached then
            local result = adFunnel_.cloud.cloneValue(cached.value)
            result.etag = cached.etag
            result.notModified = true
            safeCallback(callback, nil, result, response)
            return true
        end
        if status >= 200 and status < 300 and type(decoded) == "table" then
            local etag = adFunnel_.cloud.getHeader(response, "etag")
            if etag then
                adFunnel_.cloud.cacheSet(cacheKey, etag, decoded)
                decoded.etag = etag
            end
            decoded.notModified = false
            safeCallback(callback, nil, decoded, response)
            return true
        end
        return false
    end)
end

--- Invokes a server-authoritative L2 Cloud Action running in the Rust QuickJS sandbox.
---@param actionName string Registered action name in the active bundle.
---@param input any Optional JSON-serializable input payload (<= 64 KB).
---@param options table|function|nil Optional `{ requestId, isDebug, userId, timeoutMs }` or callback.
---@param callback function|nil Callback `(err, result, response)`.
function GameAlgo.InvokeCloudAction(actionName, input, options, callback)
    if type(input) == "function" and options == nil and callback == nil then
        callback = input
        input = nil
        options = nil
    elseif type(options) == "function" and callback == nil then
        callback = options
        options = nil
    end
    options = type(options) == "table" and options or {}
    if not state_.gameKey or state_.gameKey == "" or not state_.transport then
        safeCallback(callback, "GameAlgo.Init must be called before InvokeCloudAction", nil, nil)
        return false
    end
    local cleanAction = adFunnel_.trimText(actionName)
    if cleanAction == "" then
        safeCallback(callback, "actionName is required", nil, nil)
        return false
    end
    local userId = adFunnel_.trimText(options.userId or state_.userId)
    if userId == "" then
        safeCallback(callback, "userId is required", nil, nil)
        return false
    end
    local accountUserId = adFunnel_.cloud.resolveAccountUserId(options)
    local isDebug = options.isDebug
    if isDebug == nil then isDebug = state_.isDebug == true end
    local requestId = type(options.requestId) == "string" and adFunnel_.trimText(options.requestId) or ""
    local body = { userId = userId }
    if input ~= nil then body.input = input end
    if requestId ~= "" then body.requestId = requestId end
    if isDebug then body.isDebug = true end
    local headers = adFunnel_.cloud.buildIdentityHeaders(userId, accountUserId)
    if requestId ~= "" then headers["X-GameAlgo-Idempotency-Key"] = requestId end
    return adFunnel_.cloud.dispatchHttp("POST", "/v1/cloud/actions/" .. urlEncode(cleanAction), body, headers, options, callback)
end

function GameAlgo.Snapshot()
    local active = state_.activeFlush
    return {
        userId = state_.userId,
        userCreatedAt = state_.userCreatedAt,
        userCreatedLocalAt = state_.userCreatedLocalAt,
        accountUserId = state_.accountUserId,
        accountUserCreatedAt = state_.accountUserCreatedAt,
        sessionId = state_.sessionId,
        contextId = state_.contextId,
        config = state_.config,
        configFiles = state_.configFiles,
        scripts = snapshotJsonValue(state_.scripts, {}, "scripts"),
        queuedEvents = outstandingEventCount(),
        inflightEvents = active and #active.batch or 0,
        flushing = active ~= nil,
        flushAgeMs = active and math.max(0, clockMs() - active.startedAtMs) or 0,
        flushIntervalMs = state_.flushIntervalMs,
        flushTimeoutMs = state_.flushTimeoutMs,
        consecutiveFlushFailures = state_.consecutiveFlushFailures,
        nextAutoFlushAtMs = state_.nextAutoFlushAtMs,
        retryFlushAtMs = state_.retryFlushAtMs,
        pendingEvents = #state_.pendingTracks,
        storage = state_.storage and state_.storage:Diagnostics() or nil,
    }
end

return GameAlgo
