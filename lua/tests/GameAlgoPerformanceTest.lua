package.path = "lua/?.lua;lua/?/init.lua;" .. package.path

local Performance = require("Performance")
local PerformanceDelivery = require("PerformanceDelivery")
local PerformanceBudgetStore = require("PerformanceBudgetStore")

local function assertErrorContains(fn, pattern, label)
    local ok, err = pcall(fn)
    assert(not ok, (label or "call") .. " should have failed")
    assert(tostring(err):find(pattern, 1, true), (label or "call") .. " unexpected error: " .. tostring(err))
end

-- 1. Argument validation on nil / malformed inputs
assertErrorContains(function() Performance.new(nil) end, "options table", "Performance.new(nil)")
assertErrorContains(function() Performance.new("bad") end, "options table", "Performance.new(string)")
assertErrorContains(function()
    Performance.new({ sessionId = "s1", monitoringId = "m1", buildId = "b1", now = function() return 0 end, wallNow = "nope" })
end, "wallNow must be a function", "Performance.new invalid wallNow")
assertErrorContains(function() PerformanceDelivery.new(nil) end, "options table", "Delivery.new(nil)")
assertErrorContains(function() PerformanceBudgetStore.new(nil) end, "durable host store required", "BudgetStore.new(nil)")

-- 2. Scrubbing redacts all GameGrowth API keys, URL queries/fragments, and Bearer tokens
local monoMs = 1000
local wallMs = 1765843200123 -- 2025-12-16T00:00:00.123Z
local monitor = Performance.new({
    enabled = true,
    sampleRate = 1,
    faultSampleRate = 1,
    sessionId = "sess-perf-1",
    monitoringId = "mon-perf-1",
    buildId = "2.6.0-lua",
    now = function() return monoMs end,
    wallNow = function() return wallMs end,
})
monitor:breadcrumb("open https://api.example.com/v1?token=secret#frag")
monitor:reportError(
    "RuntimeError",
    "keys: ga_live_abc123 ga_test_xyz999 ga_admin_root01 ga_org_studio7 ga_setup_init8 ga_game_k9 Bearer tok_secret_42",
    "stack at https://cdn.example.com/app.lua?sig=deadbeef line 42"
)
local pending = monitor:pendingEvents()
local fault = nil
for _, ev in ipairs(pending) do
    if ev.type == "_sdk_perf_fault" then fault = ev end
end
assert(fault ~= nil, "expected _sdk_perf_fault event")
local msg = fault.payload.error_message
for _, leaked in ipairs({ "ga_live_abc123", "ga_test_xyz999", "ga_admin_root01", "ga_org_studio7", "ga_setup_init8", "ga_game_k9", "tok_secret_42" }) do
    assert(not msg:find(leaked, 1, true), "secret leaked in error_message: " .. leaked)
end
assert(msg:find("Bearer [redacted]", 1, true), "expected Bearer token redacted")
assert(not fault.payload.error_stack:find("deadbeef", 1, true), "URL query leaked in error_stack")
assert(not fault.payload.breadcrumbs:find("secret", 1, true), "URL query leaked in breadcrumbs")
assert(not fault.payload.breadcrumbs:find("#frag", 1, true), "URL fragment leaked in breadcrumbs")
assert(fault.occurredAt == "2025-12-16T00:00:00.123Z", "unexpected occurredAt: " .. tostring(fault.occurredAt))

-- 2b. P2 #6: scene (initial & setScene) and loading_name are scrubbed of URL query/tokens
local sceneMonitor = Performance.new({
    enabled = true,
    sampleRate = 1,
    faultSampleRate = 1,
    sessionId = "sess-scene-scrub",
    monitoringId = "mon-scene-scrub",
    buildId = "2.7.0-lua",
    scene = "https://demo.test/init?token=secret_init",
    now = function() return monoMs end,
    wallNow = function() return wallMs end,
})
local initEnv = sceneMonitor:pendingEvents()[1]
assert(initEnv and initEnv.payload.scene == "https://demo.test/init",
    "initial scene must scrub URL query, got: " .. tostring(initEnv and initEnv.payload.scene))
sceneMonitor:setScene("https://demo.test/play?token=demo&k=ga_live_xyz")
sceneMonitor:reportError("Err", "boom", "line 1")
sceneMonitor:startLoading("https://cdn.test/lvl?sig=topsecret")
monoMs = monoMs + 250
sceneMonitor:endLoading("https://cdn.test/lvl?sig=topsecret")
local sawFaultScene, sawLoadingName = false, false
for _, ev in ipairs(sceneMonitor:pendingEvents()) do
    if ev.type == "_sdk_perf_fault" then
        assert(not tostring(ev.payload.scene):find("token=demo", 1, true), "setScene leaked query in payload.scene")
        assert(ev.payload.scene == "https://demo.test/play", "unexpected scrubbed scene: " .. tostring(ev.payload.scene))
        sawFaultScene = true
    elseif ev.type == "_sdk_perf_loading" then
        assert(not tostring(ev.payload.loading_name):find("topsecret", 1, true), "loading_name leaked URL query")
        assert(ev.payload.loading_name == "https://cdn.test/lvl")
        sawLoadingName = true
    end
end
assert(sawFaultScene and sawLoadingName, "expected scrubbed fault scene and loading event")

-- 2c. P1 #2: PerformanceBudgetStore rejects default MakerAutoStorage.New() and isolates Maker files from SDK purchases
do
    local disk = {}
    local savedFile, savedRead, savedWrite, savedFs = _G.File, _G.FILE_READ, _G.FILE_WRITE, _G.fileSystem
    local okIso, errIso = pcall(function()
        _G.FILE_READ = 1
        _G.FILE_WRITE = 2
        _G.fileSystem = { FileExists = function(_, name) return disk[name] ~= nil end }
        _G.File = function(name, mode)
            local buf = mode == _G.FILE_WRITE and "" or (disk[name] or "")
            local isOpen = (mode == _G.FILE_WRITE) or (disk[name] ~= nil)
            return {
                IsOpen = function() return isOpen end,
                GetSize = function() return isOpen and (#buf + 1) or 0 end,
                ReadString = function() return buf end,
                WriteString = function(_, v) buf = tostring(v); disk[name] = buf; return true end,
                Flush = function() disk[name] = buf; return true end,
                Close = function() return true end,
            }
        end
        local MakerAutoStorage = require("MakerAutoStorage")
        local cjson = require("cjson")
        local GameAlgo = dofile("lua/GameAlgo.lua")

        -- Default MakerAutoStorage.New() must be rejected by PerformanceBudgetStore.new()
        local rawDefault = MakerAutoStorage.New()
        assertErrorContains(function() PerformanceBudgetStore.new(rawDefault) end,
            "do not pass default MakerAutoStorage.New()", "PerformanceBudgetStore.new(default MakerAutoStorage)")

        -- Isolated PerformanceBudgetStore.newMakerFile() never overwrites SDK persisted purchase events across restart
        local heldRequests = {}
        local holdEvents = true
        local delivered = {}
        local transport = {
            Request = function(req, cb)
                if req.url:find("/v1/config", 1, true) then
                    cb(nil, { status = 200, body = cjson.encode({ contextId = "ctx-iso", configVersion = "v1", ttlSeconds = 300, experiments = {}, configFiles = {} }), headers = {} })
                    return
                end
                local parsed = cjson.decode(req.body)
                if holdEvents then
                    heldRequests[#heldRequests + 1] = { parsed = parsed, cb = cb }
                else
                    for _, ev in ipairs(parsed.events or {}) do delivered[#delivered + 1] = ev end
                    cb(nil, { status = 200, body = cjson.encode({ ok = true, accepted = #(parsed.events or {}) }), headers = {} })
                end
            end,
        }
        GameAlgo.Init({
            gameKey = "ga_live_perf_iso",
            userId = "u-iso",
            sessionId = "s-iso-1",
            experimentIntegrationVersion = 1,
            transport = transport,
            autoFetch = false,
            preloadConfigFiles = false,
            nowMs = function() return wallMs end,
            logger = function() end,
        })
        GameAlgo.FetchConfig(function(e) assert(e == nil, tostring(e)) end)
        assert(GameAlgo.TrackPurchase("gem_pack_1", 6.0, "CNY") == true)
        GameAlgo.Flush() -- writes purchase to SDK snapshot & queue files, HTTP held in-flight

        -- Now PerformanceDelivery persists daily budget via newMakerFile()
        local isolatedBudgetStore = PerformanceBudgetStore.newMakerFile()
        local perfMon = Performance.new({
            enabled = true, sampleRate = 1, faultSampleRate = 1,
            sessionId = "s-iso-1", monitoringId = "m-iso-1", buildId = "2.7.0-lua",
            now = function() return monoMs end, wallNow = function() return wallMs end,
        })
        local perfDelivery = PerformanceDelivery.new({
            scope = "game:u-iso", sessionId = "s-iso-1", now = function() return wallMs end,
            track = function() return true end, isCurrentIdentity = function() return true end,
            storage = isolatedBudgetStore,
        })
        for _, ev in ipairs(perfMon:pendingEvents()) do perfDelivery:accept(ev) end
        perfDelivery:update()
        assert(disk["gamealgo_perf_budget_v1.json"] ~= nil or disk["gamealgo_perf_budget_v1.backup.json"] ~= nil,
            "isolated performance budget file must be written")

        -- Simulate restart: reload SDK from disk and allow HTTP delivery -> purchase MUST survive!
        holdEvents = false
        local GameAlgoRestart = dofile("lua/GameAlgo.lua")
        GameAlgoRestart.Init({
            gameKey = "ga_live_perf_iso",
            userId = "u-iso",
            sessionId = "s-iso-2",
            experimentIntegrationVersion = 1,
            transport = transport,
            autoFetch = false,
            preloadConfigFiles = false,
            nowMs = function() return wallMs + 5000 end,
            logger = function() end,
        })
        GameAlgoRestart.FetchConfig(function(e) assert(e == nil, tostring(e)) end)
        GameAlgoRestart.Flush()
        local purchaseCount = 0
        for _, ev in ipairs(delivered) do
            if ev.eventType == "purchase" then purchaseCount = purchaseCount + 1 end
        end
        assert(purchaseCount == 1, "persisted purchase event must survive PerformanceBudgetStore writes, got " .. tostring(purchaseCount))
    end)
    _G.File, _G.FILE_READ, _G.FILE_WRITE, _G.fileSystem = savedFile, savedRead, savedWrite, savedFs
    assert(okIso, errIso)
end

-- 3. Sandboxed Lua host without global `os` works with wallNow/now and errors clearly without them
local savedOs = _G.os
local sandboxOk, sandboxErr = pcall(function()
    _G.os = nil
    assertErrorContains(function()
        Performance.new({
            enabled = true,
            sessionId = "s-nos",
            monitoringId = "m-nos",
            buildId = "b-nos",
            now = function() return 100 end,
        })
    end, "wallNow() when os.time is unavailable", "Performance.new without wallNow when os=nil")

    local sandboxMonitor = Performance.new({
        enabled = true,
        sampleRate = 1,
        faultSampleRate = 1,
        sessionId = "s-nos",
        monitoringId = "m-nos",
        buildId = "b-nos",
        now = function() return monoMs end,
        wallNow = function() return wallMs end,
    })
    sandboxMonitor:reportError("Err", "sandboxed failure", "line 1")
    local evs = sandboxMonitor:pendingEvents()
    assert(#evs >= 2, "expected environment and fault events in sandboxed host")
    assert(evs[1].occurredAt == "2025-12-16T00:00:00.123Z", "pure-Lua ISO timestamp mismatch: " .. tostring(evs[1].occurredAt))

    -- End-to-end PerformanceBudgetStore + PerformanceDelivery with os = nil
    local kv = {}
    local hostStore = {
        GetItem = function(_, k) return kv[k] end,
        SetItem = function(_, k, v) kv[k] = v; return true end,
    }
    local store = PerformanceBudgetStore.new(hostStore)
    local tracked = {}
    assertErrorContains(function()
        PerformanceDelivery.new({
            scope = "game:user",
            sessionId = "s-nos",
            track = function() return true end,
            isCurrentIdentity = function() return true end,
            storage = store,
        })
    end, "now() when os.time is unavailable", "Delivery.new without now when os=nil")

    local delivery = PerformanceDelivery.new({
        scope = "game:user",
        sessionId = "s-nos",
        now = function() return wallMs end,
        track = function(eventType, payload)
            tracked[#tracked + 1] = { eventType = eventType, payload = payload }
            return true
        end,
        isCurrentIdentity = function() return true end,
        storage = store,
    })
    for _, ev in ipairs(evs) do
        assert(delivery:accept(ev) == "accepted")
    end
    delivery:update()
    assert(#tracked == 2, "expected 2 delivered performance events, got " .. tostring(#tracked))
    assert(kv["gamepropel-perf-v1:game:user"] ~= nil and kv["gamepropel-perf-v1:game:user"]:find("2025-12-16", 1, true))
    -- Duplicate event signature is deduplicated by persistent budget store
    assert(delivery:accept({ id = "dup-2", type = evs[2].type, sessionId = "s-nos", payload = evs[2].payload }) == "accepted")
    delivery:update()
    assert(#tracked == 2, "duplicate fault fingerprint on same day must be deduplicated")
    delivery:dispose()

    -- Corrupt persistent budget JSON fails closed (per performance/DELIVERY.md), records status().lastError, and logs once
    local corruptKv = { ["gamepropel-perf-v1:game:corrupt"] = "{not-valid-json" }
    local corruptStore = PerformanceBudgetStore.new({
        GetItem = function(_, k) return corruptKv[k] end,
        SetItem = function(_, k, v) corruptKv[k] = v; return true end,
    })
    local corruptLogs = {}
    local corruptTracked = 0
    local corruptDelivery = PerformanceDelivery.new({
        scope = "game:corrupt",
        sessionId = "s-corrupt",
        now = function() return wallMs end,
        logger = function(msg) corruptLogs[#corruptLogs + 1] = msg end,
        track = function() corruptTracked = corruptTracked + 1; return true end,
        isCurrentIdentity = function() return true end,
        storage = corruptStore,
    })
    assert(corruptDelivery:accept({ id = "c1", type = "_sdk_perf_window", sessionId = "s-corrupt", payload = { build_id = "1" } }) == "accepted")
    assert(corruptDelivery:accept({ id = "c2", type = "_sdk_perf_window", sessionId = "s-corrupt", payload = { build_id = "1" } }) == "accepted")
    corruptDelivery:update()
    assert(corruptTracked == 0, "corrupt budget must fail closed and admit 0 events")
    local cStatus = corruptDelivery:status()
    assert(cStatus.dropped == 2, "expected 2 dropped events on corrupt budget, got " .. tostring(cStatus.dropped))
    assert(type(cStatus.lastError) == "string" and #cStatus.lastError > 0, "expected lastError diagnostic on corrupt budget")
    assert(#corruptLogs == 1, "expected throttled single diagnostic warning log, got " .. tostring(#corruptLogs))
    corruptDelivery:dispose()

    -- Structurally corrupt budget records ({"day":123}, {"day":"x"}, "null") also record lastError & log once (N3)
    for _, rawCase in ipairs({ '{"day":123}', '{"day":"x","diagnostics":0,"errors":0,"minute":0,"minuteErrors":0,"types":{},"keys":[]}', "null" }) do
        local badKv = { ["gamepropel-perf-v1:game:badstruct"] = rawCase }
        local badStore = PerformanceBudgetStore.new({
            GetItem = function(_, k) return badKv[k] end,
            SetItem = function(_, k, v) badKv[k] = v; return true end,
        })
        local badLogs = {}
        local badTracked = 0
        local badDelivery = PerformanceDelivery.new({
            scope = "game:badstruct",
            sessionId = "s-badstruct",
            now = function() return wallMs end,
            logger = function(msg) badLogs[#badLogs + 1] = msg end,
            track = function() badTracked = badTracked + 1; return true end,
            isCurrentIdentity = function() return true end,
            storage = badStore,
        })
        assert(badDelivery:accept({ id = "b1", type = "_sdk_perf_window", sessionId = "s-badstruct", payload = { build_id = "1" } }) == "accepted")
        badDelivery:update()
        assert(badTracked == 0, "structurally corrupt budget must fail closed for: " .. rawCase)
        local bStatus = badDelivery:status()
        assert(bStatus.dropped == 1)
        assert(type(bStatus.lastError) == "string" and #bStatus.lastError > 0, "expected lastError for corrupt case: " .. rawCase)
        assert(#badLogs == 1, "expected single warning log for corrupt case: " .. rawCase)
        badDelivery:dispose()
    end

    -- Non-durable storage write (SetItem returns false) records lastError & logs once (N3)
    local ndStore = PerformanceBudgetStore.new({
        GetItem = function() return nil end,
        SetItem = function() return false end,
    })
    local ndLogs = {}
    local ndTracked = 0
    local ndDelivery = PerformanceDelivery.new({
        scope = "game:nondurable",
        sessionId = "s-nd",
        now = function() return wallMs end,
        logger = function(msg) ndLogs[#ndLogs + 1] = msg end,
        track = function() ndTracked = ndTracked + 1; return true end,
        isCurrentIdentity = function() return true end,
        storage = ndStore,
    })
    assert(ndDelivery:accept({ id = "nd1", type = "_sdk_perf_window", sessionId = "s-nd", payload = { build_id = "1" } }) == "accepted")
    ndDelivery:update()
    assert(ndTracked == 0, "non-durable storage write must fail closed")
    local ndStatus = ndDelivery:status()
    assert(ndStatus.dropped == 1)
    assert(type(ndStatus.lastError) == "string" and ndStatus.lastError:find("not durable", 1, true))
    assert(#ndLogs == 1)
    ndDelivery:dispose()

    -- Normal daily quota exhaustion stays quiet (no lastError, no warning log) (N3)
    local qKv = {}
    local qStore = PerformanceBudgetStore.new({
        GetItem = function(_, k) return qKv[k] end,
        SetItem = function(_, k, v) qKv[k] = v; return true end,
    })
    local qLogs = {}
    local qTracked = 0
    local qDelivery = PerformanceDelivery.new({
        scope = "game:exhausted",
        sessionId = "s-ex",
        now = function() return wallMs end,
        logger = function(msg) qLogs[#qLogs + 1] = msg end,
        track = function() qTracked = qTracked + 1; return true end,
        isCurrentIdentity = function() return true end,
        storage = qStore,
    })
    -- _sdk_perf_loading cap is 4 per day; 5th distinct loading event is quietly dropped as exhausted
    for i = 1, 5 do
        assert(qDelivery:accept({
            id = "ld-" .. i,
            type = "_sdk_perf_loading",
            sessionId = "s-ex",
            payload = { build_id = "1", loading_name = "scene_" .. i },
        }) == "accepted")
    end
    qDelivery:update()
    assert(qTracked == 4, "expected 4 admitted loading events, got " .. tostring(qTracked))
    local qStatus = qDelivery:status()
    assert(qStatus.dropped == 1)
    assert(qStatus.lastError == nil, "normal quota exhaustion must not set lastError, got: " .. tostring(qStatus.lastError))
    assert(#qLogs == 0, "normal quota exhaustion must not emit warning logs, got: " .. tostring(#qLogs))
    qDelivery:dispose()
end)
_G.os = savedOs
assert(sandboxOk, sandboxErr)

print("Lua performance module tests passed")
