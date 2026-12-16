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
end)
_G.os = savedOs
assert(sandboxOk, sandboxErr)

print("Lua performance module tests passed")
