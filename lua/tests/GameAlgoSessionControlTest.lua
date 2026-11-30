-- Session control regressions: queued heartbeat coalescing, rejected-event ACK
-- bookkeeping, stale ACK isolation after re-Init, keeping the previous session's
-- recording alive when re-Init or NewSession cannot persist its ending, explicit
-- endings replacing queued heartbeats, and heartbeat write throttling.
package.path = "lua/?.lua;lua/tests/support/?.lua;" .. package.path

local json = require("cjson")
package.preload.cjson = function() return json end
package.loaded.cjson = json

local function equal(actual, expected, message)
    if actual ~= expected then
        error((message or "assertion failed") .. ": expected=" .. tostring(expected) .. ", actual=" .. tostring(actual), 2)
    end
end

local function createEnvironment()
    local files = {}
    local writeFilter = nil
    local handlers = {}
    local nowMs = 1000
    local configs = {}
    local batches = {}

    local function resetHooks()
        handlers = {}
    end

    local function installGlobals()
        FILE_READ = 0
        FILE_WRITE = 1
        File = function(path, mode)
            local obj = { _open = true, _path = path, _mode = mode, _written = nil }
            function obj:IsOpen()
                if self._mode == FILE_READ then return files[self._path] ~= nil end
                return self._open
            end
            function obj:GetSize()
                local data = files[self._path]
                return data and (#data + 1) or 0
            end
            function obj:ReadString()
                return files[self._path] or ""
            end
            function obj:WriteString(value)
                if writeFilter and writeFilter(self._path, value) == false then
                    return false
                end
                self._written = value
                return true
            end
            function obj:Flush() return true end
            function obj:Close()
                if self._mode == FILE_WRITE and self._written ~= nil then
                    files[self._path] = self._written
                end
                self._open = false
                return true
            end
            return obj
        end
        fileSystem = {
            GetUserDocumentsDir = function() return "/sandbox/" end,
            DirExists = function() return true end,
            CreateDir = function() return true end,
            Delete = function(path) files[path] = nil; return true end,
        }
        Node = function()
            return {
                CreateScriptObject = function()
                    return {
                        SubscribeToEvent = function(_, eventName, callback)
                            handlers[eventName] = callback
                        end,
                    }
                end,
            }
        end
    end

    installGlobals()

    local env = {
        files = files,
        configs = configs,
        batches = batches,
    }

    function env.setNow(ms) nowMs = ms end
    function env.getNow() return nowMs end
    function env.setWriteFilter(fn) writeFilter = fn end
    function env.handlers() return handlers end

    function env.replyConfig(request, contextId)
        request.callback(nil, {
            status = 200,
            body = json.encode({
                contextId = contextId,
                configVersion = "cfg_" .. tostring(contextId),
                experiments = {},
                configFiles = {},
            }),
        })
    end

    function env.ack(request, count, rejected)
        request.callback(nil, {
            status = 200,
            body = json.encode({
                ok = true,
                accepted = count or #request.body.events,
                rejected = rejected,
            }),
        })
    end

    function env.stepSeconds(seconds, stepSec)
        local dt = stepSec or 1
        local steps = math.floor((seconds / dt) + 0.5)
        for _ = 1, steps do
            nowMs = nowMs + math.floor(dt * 1000 + 0.5)
            handlers.Update(nil, nil, { GetFloat = function() return dt end })
        end
    end

    function env.makeOptions(overrides)
        local opts = {
            gameKey = "ga_live_session_control",
            userId = "user-a",
            sessionId = "session-a",
            experimentIntegrationVersion = 1,
            autoFetch = false,
            preloadConfigFiles = false,
            logger = function() end,
            nowMs = function() return nowMs end,
            transport = {
                Request = function(request, callback)
                    local recorded = {
                        url = request.url,
                        body = json.decode(request.body),
                        headers = request.headers,
                        callback = callback,
                    }
                    if request.url:match("/v1/config$") then
                        table.insert(configs, recorded)
                    elseif request.url:match("/v1/events/batch$") then
                        table.insert(batches, recorded)
                    end
                    return recorded
                end,
                Cancel = function(request) request.cancelled = true end,
            },
        }
        for k, v in pairs(overrides or {}) do opts[k] = v end
        return opts
    end

    function env.coldStart(overrides)
        resetHooks()
        for _, name in ipairs({ "GameAlgo", "MakerAutoStorage", "HttpTransport", "LuaScriptRuntime", "Sha256", "DDA" }) do
            package.loaded[name] = nil
            package.loaded["sdk." .. name] = nil
        end
        local sdk = require("GameAlgo")
        sdk.Init(env.makeOptions(overrides))
        return sdk
    end

    function env.connect(sdk, contextId)
        local before = #configs
        sdk.FetchConfig()
        equal(#configs, before + 1, "expected config request")
        env.replyConfig(configs[#configs], contextId)
        equal(sdk.Snapshot().contextId, contextId, "expected Context binding")
    end

    return env
end

-- ============================================================
-- 1. Queued heartbeats are coalesced: one pending snapshot per session
-- ============================================================
do
    local env = createEnvironment()
    local sdk = env.coldStart({
        gameKey = "ga_live_sc_heartbeat",
        sessionId = "s-hb",
        flushIntervalMs = 0,
    })
    env.connect(sdk, "ctx-hb")

    -- Offline: every heartbeat request stays unanswered for the whole run.
    env.stepSeconds(400)
    equal(sdk.Snapshot().queuedEvents, 1, "1: older queued heartbeats are superseded")

    local before = #env.batches
    sdk.Flush(nil)
    equal(#env.batches, before + 1, "1: one heartbeat request")
    local events = env.batches[#env.batches].body.events
    equal(#events, 1, "1: only the newest heartbeat is sent")
    equal(events[1].payload.reason, "heartbeat")
    equal(events[1].payload.sessionDurationMs, 390000, "1: newest duration wins")
    env.ack(env.batches[#env.batches])
end

-- ============================================================
-- 2. A rejected recovery event keeps the checkpoint retryable
-- ============================================================
do
    local env = createEnvironment()
    local sdk = env.coldStart({
        gameKey = "ga_live_sc_rejected",
        sessionId = "s-r1",
        maxQueueSize = 2,
        maxBatchSize = 2,
        flushIntervalMs = 0,
        autoSessionHeartbeat = false,
    })
    env.connect(sdk, "ctx-r")
    env.stepSeconds(5)
    assert(sdk.TrackEvent("busy", { n = 1 }))
    env.setNow(env.getNow() + 6000)
    sdk.Update()

    -- Chunk writes fail from here on, so the recovery event stays in memory only and
    -- the old checkpoint cannot be released yet.
    env.setWriteFilter(function(path)
        if path:find("gaq_", 1, true) then return false end
        return true
    end)
    local sdk2 = env.coldStart({
        gameKey = "ga_live_sc_rejected",
        sessionId = "s-r2",
        maxQueueSize = 2,
        maxBatchSize = 2,
        flushIntervalMs = 0,
        autoSessionHeartbeat = false,
    })
    equal(sdk2.Snapshot().queuedEvents, 2, "2: restored event plus in-memory recovery")

    -- The server accepts the business event and rejects the recovery event.
    local before = #env.batches
    sdk2.Flush(nil)
    equal(#env.batches, before + 1, "2: mixed batch sent")
    local sent = env.batches[#env.batches].body.events
    local recoveryEvent = nil
    for _, event in ipairs(sent) do
        if event.eventType == "session_end" then recoveryEvent = event end
    end
    assert(recoveryEvent ~= nil, "2: recovery event is in the batch")
    env.ack(env.batches[#env.batches], 1, {
        { index = 1, eventId = recoveryEvent.eventId, reason = "invalid_event" },
    })

    env.setWriteFilter(nil)
    local sdk3 = env.coldStart({
        gameKey = "ga_live_sc_rejected",
        sessionId = "s-r3",
        flushIntervalMs = 0,
        autoSessionHeartbeat = false,
    })
    equal(sdk3.Snapshot().queuedEvents >= 1, true, "2: rejected recovery is retried on the next cold start")
    local retryBefore = #env.batches
    sdk3.Flush(nil)
    equal(#env.batches, retryBefore + 1)
    local retried = nil
    for _, event in ipairs(env.batches[#env.batches].body.events) do
        if event.eventType == "session_end" and event.sessionId == "s-r1" then retried = event end
    end
    assert(retried ~= nil, "2: recovery event is retried")
    equal(retried.payload.reason, "crash_recovery")
    equal(retried.eventId, recoveryEvent.eventId, "2: retry reuses the deterministic eventId")
    env.ack(env.batches[#env.batches])
end

-- ============================================================
-- 3. A stale ACK before the new Context exists does not end the new run
-- ============================================================
do
    local env = createEnvironment()
    local sdk = env.coldStart({
        gameKey = "ga_live_sc_stale",
        sessionId = "s-same",
        flushIntervalMs = 0,
    })
    env.connect(sdk, "ctx-same")
    env.stepSeconds(10)

    -- Same process, same sessionId: the old run is closed with reason "reinit".
    sdk.Init(env.makeOptions({
        gameKey = "ga_live_sc_stale",
        sessionId = "s-same",
        flushIntervalMs = 0,
    }))
    equal(sdk.Snapshot().contextId, nil, "3: new run has no Context yet")

    local before = #env.batches
    sdk.Flush(nil)
    equal(#env.batches, before + 1, "3: reinit event sent")
    local reinit = env.batches[#env.batches].body.events[1]
    equal(reinit.payload.reason, "reinit")
    equal(reinit.sessionId, "s-same")
    -- The ACK arrives while the new run still has no Context of its own.
    env.ack(env.batches[#env.batches])

    env.connect(sdk, "ctx-same-2")
    env.stepSeconds(35)
    assert(sdk.Snapshot().queuedEvents >= 1, "3: new run keeps emitting session snapshots")
end

-- ============================================================
-- 4. A failed re-Init leaves the previous session recording
-- ============================================================
do
    local env = createEnvironment()
    local sdk = env.coldStart({
        gameKey = "ga_live_sc_reinit_fail",
        sessionId = "s-f1",
        flushIntervalMs = 0,
        autoSessionHeartbeat = false,
    })
    env.connect(sdk, "ctx-f")
    env.stepSeconds(6)
    assert(sdk.TrackEvent("busy", { n = 1 }))

    env.setWriteFilter(function() return false end)
    local ok = pcall(function()
        sdk.Init(env.makeOptions({
            gameKey = "ga_live_sc_reinit_fail",
            sessionId = "s-f2",
            flushIntervalMs = 0,
            autoSessionHeartbeat = false,
        }))
    end)
    env.setWriteFilter(nil)
    equal(ok, false, "4: re-Init fails while the queue cannot be persisted")

    -- The surviving instance must keep sampling the same session.
    env.stepSeconds(25)
    local sdk2 = env.coldStart({
        gameKey = "ga_live_sc_reinit_fail",
        sessionId = "s-f9",
        flushIntervalMs = 0,
        autoSessionHeartbeat = false,
    })
    equal(sdk2.Snapshot().queuedEvents >= 1, true, "4: previous session still recoverable")
    local before = #env.batches
    sdk2.Flush(nil)
    local recovered = nil
    for _, request in ipairs({ env.batches[#env.batches] }) do
        for _, event in ipairs(request.body.events) do
            if event.eventType == "session_end" and event.payload.reason == "crash_recovery" then
                recovered = event
            end
        end
    end
    assert(#env.batches == before + 1, "4: recovery batch sent")
    assert(recovered ~= nil, "4: crash recovery is reported")
    equal(recovered.sessionId, "s-f1", "4: recovery keeps the previous session identity")
    assert(recovered.payload.sessionDurationMs >= 15000,
        "4: recovery keeps the duration sampled after the failed re-Init, got "
            .. tostring(recovered.payload.sessionDurationMs))
    env.ack(env.batches[#env.batches])
end

-- ============================================================
-- 5. A receipt that names the rejected event only by position still keeps the checkpoint
-- ============================================================
do
    local env = createEnvironment()
    local sdk = env.coldStart({
        gameKey = "ga_live_sc_index_reject",
        sessionId = "s-x1",
        maxQueueSize = 2,
        maxBatchSize = 2,
        flushIntervalMs = 0,
        autoSessionHeartbeat = false,
    })
    env.connect(sdk, "ctx-x")
    env.stepSeconds(5)
    assert(sdk.TrackEvent("busy", { n = 1 }))
    env.setNow(env.getNow() + 6000)
    sdk.Update()

    env.setWriteFilter(function(path)
        if path:find("gaq_", 1, true) then return false end
        return true
    end)
    local sdk2 = env.coldStart({
        gameKey = "ga_live_sc_index_reject",
        sessionId = "s-x2",
        maxQueueSize = 2,
        maxBatchSize = 2,
        flushIntervalMs = 0,
        autoSessionHeartbeat = false,
    })
    equal(sdk2.Snapshot().queuedEvents, 2, "5: restored event plus in-memory recovery")

    local before = #env.batches
    sdk2.Flush(nil)
    equal(#env.batches, before + 1, "5: mixed batch sent")
    local sent = env.batches[#env.batches].body.events
    local recoveryIndex, recoveryEvent = nil, nil
    for index, event in ipairs(sent) do
        if event.eventType == "session_end" then recoveryIndex, recoveryEvent = index, event end
    end
    assert(recoveryEvent ~= nil, "5: recovery event is in the batch")
    equal(recoveryIndex, 2, "5: recovery event follows the restored event")

    -- The server accepts the business event and names the rejected recovery by its
    -- zero-based position only; no eventId is echoed back.
    env.ack(env.batches[#env.batches], 1, {
        { index = recoveryIndex - 1, reason = "invalid_event" },
    })

    env.setWriteFilter(nil)
    local sdk3 = env.coldStart({
        gameKey = "ga_live_sc_index_reject",
        sessionId = "s-x3",
        flushIntervalMs = 0,
        autoSessionHeartbeat = false,
    })
    equal(sdk3.Snapshot().queuedEvents >= 1, true, "5: position-only rejection keeps the checkpoint retryable")
    local retryBefore = #env.batches
    sdk3.Flush(nil)
    equal(#env.batches, retryBefore + 1)
    local retried = nil
    for _, event in ipairs(env.batches[#env.batches].body.events) do
        if event.eventType == "session_end" and event.sessionId == "s-x1" then retried = event end
    end
    assert(retried ~= nil, "5: recovery event is retried")
    equal(retried.payload.reason, "crash_recovery")
    equal(retried.eventId, recoveryEvent.eventId, "5: retry reuses the deterministic eventId")
    env.ack(env.batches[#env.batches])
end

-- ============================================================
-- 6. A re-Init whose ending cannot be committed keeps the previous session recording
-- ============================================================
do
    local env = createEnvironment()
    local sdk = env.coldStart({
        gameKey = "ga_live_sc_reinit_uncommitted",
        sessionId = "s-u1",
        flushIntervalMs = 0,
        autoSessionHeartbeat = false,
    })
    env.connect(sdk, "ctx-u")
    env.stepSeconds(6)
    assert(sdk.TrackEvent("busy", { n = 1 }))

    -- Only the queue write carrying the reinit ending fails; the queue itself and the
    -- checkpoint snapshot still commit.
    env.setWriteFilter(function(_, value)
        -- Event JSON is nested and escaped inside the chunk, so match the bare reason.
        return not (type(value) == "string" and value:find("reinit", 1, true) ~= nil)
    end)
    local ok = pcall(function()
        sdk.Init(env.makeOptions({
            gameKey = "ga_live_sc_reinit_uncommitted",
            sessionId = "s-u2",
            flushIntervalMs = 0,
            autoSessionHeartbeat = false,
        }))
    end)
    env.setWriteFilter(nil)
    equal(ok, false, "6: re-Init fails while the ending cannot be persisted")
    equal(sdk.Snapshot().sessionId, "s-u1", "6: the previous instance keeps its session")

    -- The rolled-back ending must never surface as a normal reinit close.
    local before = #env.batches
    sdk.Flush(nil)
    equal(#env.batches, before + 1, "6: surviving instance still flushes")
    for _, event in ipairs(env.batches[#env.batches].body.events) do
        assert(type(event.payload) ~= "table" or event.payload.reason ~= "reinit",
            "6: uncommitted ending is discarded")
    end
    env.ack(env.batches[#env.batches])

    -- The surviving instance must keep sampling, otherwise the checkpoint would stop
    -- at the failed re-Init and the run would stay under-reported.
    env.stepSeconds(25)
    local sdk2 = env.coldStart({
        gameKey = "ga_live_sc_reinit_uncommitted",
        sessionId = "s-u9",
        flushIntervalMs = 0,
        autoSessionHeartbeat = false,
    })
    equal(sdk2.Snapshot().queuedEvents >= 1, true, "6: previous session still recoverable")
    local recoveryBefore = #env.batches
    sdk2.Flush(nil)
    assert(#env.batches == recoveryBefore + 1, "6: recovery batch sent")
    local recovered = nil
    for _, event in ipairs(env.batches[#env.batches].body.events) do
        if event.eventType == "session_end" and event.payload.reason == "crash_recovery" then
            recovered = event
        end
    end
    assert(recovered ~= nil, "6: crash recovery is reported")
    equal(recovered.sessionId, "s-u1", "6: recovery keeps the previous session identity")
    assert(recovered.payload.sessionDurationMs >= 15000,
        "6: recovery keeps the duration sampled after the failed re-Init, got "
            .. tostring(recovered.payload.sessionDurationMs))
    env.ack(env.batches[#env.batches])
end

local function sessionEndsOf(request)
    local out = {}
    for _, event in ipairs(request and request.body.events or {}) do
        if event.eventType == "session_end" then table.insert(out, event) end
    end
    return out
end

-- ============================================================
-- 7. NewSession keeps the previous session when its ending cannot be persisted
-- ============================================================
do
    local env = createEnvironment()
    local sdk = env.coldStart({
        gameKey = "ga_live_sc_newsession_fail",
        sessionId = "first",
        flushIntervalMs = 0,
        flushTimeoutMs = 600000,
        autoSessionHeartbeat = false,
    })
    env.connect(sdk, "ctx-n1")
    env.stepSeconds(10)

    -- Only the queue write carrying the new_session ending fails.
    env.setWriteFilter(function(_, value)
        return not (type(value) == "string" and value:find("new_session", 1, true) ~= nil)
    end)
    local callbackError = nil
    local nextId, switchError = sdk.NewSession("second", function(error) callbackError = error end)
    equal(nextId, nil, "7: NewSession fails while the ending cannot be persisted")
    assert(switchError ~= nil, "7: NewSession reports the failure")
    equal(callbackError, switchError, "7: callback receives the same failure")
    equal(sdk.Snapshot().sessionId, "first", "7: previous session stays active")

    -- The surviving session keeps sampling; its checkpoint is not overwritten.
    env.stepSeconds(20)
    env.setWriteFilter(nil)
    local sdk2 = env.coldStart({
        gameKey = "ga_live_sc_newsession_fail",
        sessionId = "third",
        flushIntervalMs = 0,
        autoSessionHeartbeat = false,
    })
    local before = #env.batches
    sdk2.Flush(nil)
    equal(#env.batches, before + 1, "7: recovery batch sent")
    local recovered = nil
    for _, event in ipairs(sessionEndsOf(env.batches[#env.batches])) do
        assert(event.payload.reason ~= "new_session", "7: uncommitted ending is discarded")
        if event.sessionId == "first" then recovered = event end
    end
    assert(recovered ~= nil, "7: previous session is still recovered")
    equal(recovered.payload.reason, "crash_recovery")
    assert(recovered.payload.sessionDurationMs >= 20000,
        "7: recovery keeps the duration sampled after the failed switch, got "
            .. tostring(recovered.payload.sessionDurationMs))
    env.ack(env.batches[#env.batches])
end

-- ============================================================
-- 8. NewSession after an explicit ending that is still memory-only keeps the session
-- ============================================================
do
    local env = createEnvironment()
    local sdk = env.coldStart({
        gameKey = "ga_live_sc_newsession_ended",
        sessionId = "first",
        flushIntervalMs = 600000,
        flushTimeoutMs = 600000,
        autoSessionHeartbeat = false,
    })
    env.connect(sdk, "ctx-e1")
    env.stepSeconds(10)

    env.setWriteFilter(function(_, value)
        return not (type(value) == "string" and value:find("finished", 1, true) ~= nil)
    end)
    assert(sdk.TrackSessionEnd({ reason = "finished" }))
    local nextId = sdk.NewSession("second")
    equal(nextId, nil, "8: switch waits until the explicit ending is durable")
    equal(sdk.Snapshot().sessionId, "first", "8: previous session stays active")

    -- Once the ending is acknowledged the switch succeeds even with the disk still failing.
    sdk.Flush(nil)
    local sent = env.batches[#env.batches]
    assert(sent ~= nil, "8: explicit ending sent")
    env.ack(sent)
    equal(sdk.NewSession("second"), "second", "8: acknowledged ending allows the switch")
    env.setWriteFilter(nil)
end

-- ============================================================
-- 9. TrackSessionEnd replaces a queued heartbeat when the queue is full
-- ============================================================
do
    local env = createEnvironment()
    local sdk = env.coldStart({
        gameKey = "ga_live_sc_end_evicts",
        sessionId = "s-evict",
        maxQueueSize = 3,
        maxBatchSize = 1,
        flushIntervalMs = 600000,
        flushTimeoutMs = 600000,
    })
    env.connect(sdk, "ctx-evict")
    -- busy1 stays in flight, the 30 s heartbeat queues, busy2 takes the last slot.
    assert(sdk.TrackEvent("busy1", {}))
    equal(sdk.Snapshot().inflightEvents, 1, "9: first event in flight")
    env.stepSeconds(31)
    equal(sdk.Snapshot().queuedEvents, 2, "9: heartbeat queued behind the in-flight event")
    assert(sdk.TrackEvent("busy2", {}))
    equal(sdk.Snapshot().queuedEvents, 3, "9: queue is full")

    local ok, err = sdk.TrackSessionEnd({ reason = "finished" })
    assert(ok, "9: explicit ending replaces the queued heartbeat, err=" .. tostring(err))
    equal(sdk.Snapshot().queuedEvents, 3, "9: heartbeat slot reused")

    env.ack(env.batches[#env.batches])
    local reasons = {}
    for _ = 1, 4 do
        local last = env.batches[#env.batches]
        if last and not last.acked then
            for _, event in ipairs(last.body.events) do
                if event.eventType == "session_end" then table.insert(reasons, event.payload.reason) end
            end
            last.acked = true
            env.ack(last)
        end
        sdk.Flush(nil)
    end
    equal(table.concat(reasons, ","), "finished", "9: only the explicit ending is delivered")
end

-- ============================================================
-- 10. A rejected heartbeat does not write the queue on every frame
-- ============================================================
do
    local function queueWritesPerSecond(heartbeat)
        local env = createEnvironment()
        local sdk = env.coldStart({
            gameKey = "ga_live_sc_hb_throttle",
            sessionId = "s-throttle",
            maxQueueSize = 1,
            maxBatchSize = 1,
            flushIntervalMs = 600000,
            flushTimeoutMs = 600000,
            autoSessionHeartbeat = heartbeat,
        })
        env.connect(sdk, "ctx-throttle")
        local attempts = 0
        env.setWriteFilter(function(path)
            if path:find("gaq_", 1, true) then
                attempts = attempts + 1
                return false
            end
            return true
        end)
        assert(sdk.TrackEvent("busy", {}))
        env.stepSeconds(31)
        attempts = 0
        env.stepSeconds(1, 1 / 60)
        env.setWriteFilter(nil)
        return attempts
    end
    local withHeartbeat = queueWritesPerSecond(true)
    local withoutHeartbeat = queueWritesPerSecond(false)
    equal(withHeartbeat, withoutHeartbeat,
        "10: a due heartbeat adds no queue writes beyond periodic persistence")
end

-- ============================================================
-- 11. A switch never evicts another session's queued heartbeat
-- ============================================================
do
    local env = createEnvironment()
    -- Session A leaves a business event and an unsent heartbeat behind, then the process dies.
    local a = env.coldStart({
        gameKey = "ga_live_sc_foreign_heartbeat",
        sessionId = "sess-a",
        maxQueueSize = 3,
        maxBatchSize = 1,
        flushIntervalMs = 600000,
        flushTimeoutMs = 600000,
    })
    env.connect(a, "ctx-fa")
    assert(a.TrackEvent("bizA", {}))
    env.stepSeconds(30)

    -- Session B restores A's queue; A's heartbeat is now A's only remaining record.
    local b = env.coldStart({
        gameKey = "ga_live_sc_foreign_heartbeat",
        sessionId = "sess-b",
        maxQueueSize = 3,
        maxBatchSize = 1,
        flushIntervalMs = 600000,
        flushTimeoutMs = 600000,
        autoSessionHeartbeat = false,
    })
    env.connect(b, "ctx-fb")
    local firstBatch = #env.batches + 1
    b.Flush(nil)
    assert(b.TrackEvent("bizB", {}), "11: queue filled with this session's event")
    equal(b.Snapshot().queuedEvents, 3, "11: queue is full")

    -- With no heartbeat of its own queued, the ending must not borrow A's slot.
    local ok, err = b.TrackSessionEnd({ reason = "finished" })
    equal(ok, false, "11: ending is rejected instead of dropping another session's heartbeat")
    assert(tostring(err):find("full", 1, true) ~= nil, "11: rejection is a capacity error")

    -- A's heartbeat must still be delivered once the queue drains.
    local heartbeatDelivered = false
    local busyDelivered = false
    for _ = 1, 6 do
        local last = env.batches[#env.batches]
        if last and not last.acked then
            for _, event in ipairs(last.body.events) do
                if event.sessionId == "sess-a" and event.payload
                    and event.payload.reason == "heartbeat" then
                    heartbeatDelivered = true
                elseif event.sessionId == "sess-b" and event.eventType == "_bizB" then
                    busyDelivered = true
                end
            end
            last.acked = true
            env.ack(last)
        end
        b.Flush(nil)
        if heartbeatDelivered and busyDelivered then break end
    end
    equal(heartbeatDelivered, true, "11: previous session's heartbeat survives the switch")
    equal(busyDelivered, true, "11: this session's events still drain")
end

print("Lua SDK session control regression tests passed (11 cases)")

