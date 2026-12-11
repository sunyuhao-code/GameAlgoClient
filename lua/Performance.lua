-- Optional Lua/Maker performance collector. No dependency on GameAlgo.lua,
-- engine globals, timers, storage or network. Supply a monotonic millisecond clock.
local json = require("cjson")
local Performance = {}
local Monitor = {}; Monitor.__index = Monitor
local bounds = {1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,25,34,50,75,100,150,250,500,1000,2000,5000,math.huge}
local function finite(n) return type(n) == "number" and n == n and n ~= math.huge and n ~= -math.huge end
local function text(value, limit)
    if type(value) ~= "string" then return "" end
    local n = math.min(#value, limit)
    while n > 0 and value:byte(n + 1) and value:byte(n + 1) >= 128 and value:byte(n + 1) < 192 do n = n - 1 end
    return value:sub(1, n)
end
local function clone(value)
    if type(value) ~= "table" then return value end
    local result = {}; for key, item in pairs(value) do result[key] = clone(item) end; return result
end
local function xor(a, b)
    local result, bit = 0, 1
    while a > 0 or b > 0 do
        local x, y = a % 2, b % 2
        if x ~= y then result = result + bit end
        a, b, bit = math.floor(a / 2), math.floor(b / 2), bit * 2
    end
    return result
end
function Performance.hash(value)
    local h = 2166136261
    local function unit(u)
        h = xor(h, u)
        h = ((h % 65536) * 16777619 + math.floor(h / 65536) * 403 * 65536) % 4294967296
    end
    local i = 1
    while i <= #value do
        local b = value:byte(i); local cp, length = b, 1
        if b >= 240 and b <= 244 then cp, length = b - 240, 4
        elseif b >= 224 and b < 240 then cp, length = b - 224, 3
        elseif b >= 192 and b < 224 then cp, length = b - 192, 2 end
        for j = 1, length - 1 do cp = cp * 64 + ((value:byte(i + j) or 128) - 128) end
        if cp > 65535 then cp = cp - 65536; unit(55296 + math.floor(cp / 1024)); unit(56320 + cp % 1024) else unit(cp) end
        i = i + length
    end
    return h
end
local function scrub(value, size)
    local clean = text(value, 4096):gsub("[hH][tT][tT][pP][sS]?://[^%s)]+", function(url) return (url:gsub("[?#].*", "")) end)
    clean = clean:gsub("[gG][aA]_[lL][iI][vV][eE]_[%w_-]+", "[redacted]"):gsub("[gG][aA]_[aA][dD][mM][iI][nN]_[%w_-]+", "[redacted]")
    return text(clean:gsub("[bB][eE][aA][rR][eE][rR]%s+[^%s,;]+", "Bearer [redacted]"), size)
end
local function bounded(n, fallback, low, high) return finite(n) and math.max(low, math.min(high, n)) or fallback end
local function required(s) assert(type(s) == "string" and #s > 0 and #s <= 128, "Performance IDs must contain 1–128 bytes"); return s end

function Performance.new(input)
    local o = {}; for key, value in pairs(input) do o[key] = value end
    o.sessionId, o.monitoringId, o.buildId = required(o.sessionId), required(o.monitoringId), required(o.buildId)
    assert(type(o.now) == "function", "Performance requires now() in monotonic milliseconds; do not use os.clock CPU time")
    o.sampleRate = o.sampleRate == nil and 0.1 or bounded(o.sampleRate, 0, 0, 1)
    o.targetFps = bounded(o.targetFps, 0, 0, 1000)
    o.firstWindowMs, o.windowMs = bounded(o.firstWindowMs, 30000, 1, 300000), bounded(o.windowMs, 60000, 1, 300000)
    o.maxWindows, o.maxFaults, o.maxLoadings = math.floor(bounded(o.maxWindows, 20, 1, 20)), math.floor(bounded(o.maxFaults, 4, 0, 4)), math.floor(bounded(o.maxLoadings, 4, 0, 4))
    local self = setmetatable({o=o, sampled=o.enabled == true and Performance.hash(o.sampleKey or o.sessionId) / 4294967296 < o.sampleRate,
        startedAt=o.now(), scene=text(o.scene or "unknown", 64), frameSource="engine", queue={}, pauses={}, pauseCount=0,
        faults={}, faultOrder={}, loadings={}, loadingCount=0, bins={}, count=0, totalMs=0, maxMs=0,
        over50=0, over100=0, over250=0, gaps=0, invalid=0, errors=0, suppressed=0,
        sequence=0, windows=0, faultEvents=0, loadingEvents=0, pauseEpoch=0}, Monitor)
    for i = 1, 32 do self.bins[i] = 0 end
    if self.sampled then self:_emit("_sdk_perf_environment", {platform=text(o.platform or "lua", 32), long_tasks_supported=false}) end
    return self
end
function Monitor:isActive() return self.sampled and not self.disposed and not self.exhausted end
function Monitor:isCollecting() return self:isActive() and self.pauseCount == 0 and not self.pauseLimitReached end
function Monitor:pendingEvents() return clone(self.queue) end
function Monitor:settle(id, accepted) for i, event in ipairs(self.queue) do if event.id == id then table.remove(self.queue, i); return end end end
function Monitor:frame(timestamp)
    if not self:isCollecting() then return end
    timestamp = timestamp or self.o.now()
    if not finite(timestamp) or timestamp < 0 then self.invalid = self.invalid + 1; self.previous = nil; return end
    local previous = self.previous; self.previous = timestamp
    if previous == nil then return end
    local dt = timestamp - previous
    if dt <= 0 then self.invalid = self.invalid + 1; return end
    self.count = self.count + 1; self.totalMs = self.totalMs + dt; self.maxMs = math.max(self.maxMs, dt)
    if dt > 50 then self.over50 = self.over50 + 1 end; if dt > 100 then self.over100 = self.over100 + 1 end
    if dt > 250 then self.over250 = self.over250 + 1 end; if dt > 1000 then self.gaps = self.gaps + 1 end
    local lo, hi = 1, 32
    while lo < hi do local mid = math.floor((lo + hi) / 2); if dt <= bounds[mid] then hi = mid else lo = mid + 1 end end
    self.bins[lo] = self.bins[lo] + 1
    if self.totalMs >= (self.windows == 0 and self.o.firstWindowMs or self.o.windowMs) then self:_closeWindow("interval"); self:_transfer() end
end
function Monitor:setScene(scene) local next = text(scene, 64); if self:isActive() and next ~= self.scene then self:_closeWindow("scene"); self.scene = next end end
function Monitor:pause(reason)
    local key = text(reason, 64)
    if not self:isActive() or self.pauses[key] then return end
    if self.pauseCount >= 16 then self.pauseLimitReached = true; return end
    if self.pauseCount == 0 then self:_closeWindow("pause") end
    self.pauses[key] = true; self.pauseCount = self.pauseCount + 1; self.pauseEpoch = self.pauseEpoch + 1; self.previous = nil; self:_transfer()
end
function Monitor:resume(reason)
    local key = text(reason, 64)
    if self.pauses[key] then self.pauses[key] = nil; self.pauseCount = self.pauseCount - 1; if self.pauseCount == 0 then self.previous = nil end end
end
function Monitor:markReady()
    if not self:isActive() or self.ready then return end; self.ready = true
    local boot = self.o.bootStartMs; local valid = finite(boot) and boot >= 0 and boot <= self.startedAt
    self:_loading("startup", valid and boot or self.startedAt, 0, valid and "boot_to_ready" or "monitor_to_ready")
end
function Monitor:startLoading(name)
    local key = text(name, 64)
    if self:isActive() and self.loadingCount < 4 and not self.loadings[key] then self.loadings[key] = {self.o.now(), self.pauseEpoch}; self.loadingCount = self.loadingCount + 1 end
end
function Monitor:endLoading(name)
    local key = text(name, 64); local start = self.loadings[key]
    if not start then return end; self.loadings[key] = nil; self.loadingCount = self.loadingCount - 1
    if self:isActive() then self:_loading(key, start[1], start[2], "explicit_span") end
end
function Monitor:_loading(name, start, epoch, scope)
    local elapsed = self.o.now() - start
    if self.loadingEvents >= self.o.maxLoadings or not finite(elapsed) or elapsed < 0 then return end
    self.loadingEvents = self.loadingEvents + 1; self:_emit("_sdk_perf_loading", {loading_name=name, duration_ms=elapsed, measurement_scope=scope, crossed_pause=self.pauseEpoch ~= epoch})
end
function Monitor:reportError(name, message, stack)
    if not self:isCollecting() then return end; self.errors = self.errors + 1
    local n,m,s = scrub(name,80), scrub(message,300), scrub(stack,1200)
    local key = string.format("%x", Performance.hash("error|"..n.."|"..m.."|"..s)); local f = self.faults[key]
    if not f then
        if #self.faultOrder >= 8 then self.suppressed = self.suppressed + 1; return end
        f = {key=key,name=n,message=m,stack=s,count=0,pending=0}; self.faults[key]=f; self.faultOrder[#self.faultOrder+1]=key
    end
    f.count=f.count+1; f.pending=f.pending+1; if f.count == 1 then self:_emitFault(f) end
end
function Monitor:_emitFault(f)
    if f.pending == 0 then return end
    if self.faultEvents >= self.o.maxFaults then self.suppressed=self.suppressed+f.pending; f.pending=0; return end
    self.faultEvents=self.faultEvents+1; self:_emit("_sdk_perf_fault", {fault_kind="error", fingerprint=f.key, error_name=f.name, error_message=f.message, error_stack=f.stack, count_delta=f.pending}); f.pending=0
end
function Monitor:flush() self:_closeWindow("manual"); self:_transfer() end
function Monitor:dispose()
    if self.disposed then return end; self:_closeWindow("dispose"); self.disposed=true
    self.pauses={}; self.pauseCount=0; self.faults={}; self.faultOrder={}; self.loadings={}; self:_transfer()
end
function Monitor:_closeWindow(reason)
    if not self:isActive() then return end
    for _, key in ipairs(self.faultOrder) do self:_emitFault(self.faults[key]) end
    if self.count > 0 or self.errors > 0 or self.suppressed > 0 then
        self.windows=self.windows+1; self.exhausted=self.windows >= self.o.maxWindows
        local p={window_seq=self.windows, observed_ms=self.totalMs, interval_count=self.count, interval_sum_ms=self.totalMs, interval_max_ms=self.maxMs,
            fps_mean=self.totalMs > 0 and 1000*self.count/self.totalMs or json.null, over_50ms_count=self.over50, over_100ms_count=self.over100, over_250ms_count=self.over250,
            unclassified_large_gap_count=self.gaps, invalid_interval_count=self.invalid, histogram_version=1, close_reason=self.exhausted and "budget_exhausted" or reason,
            partial=reason ~= "interval", runtime_error_count=self.errors, suppressed_fault_count=self.suppressed, runtime_errors_available=false,
            long_tasks_available=false, long_task_count=0, long_task_sum_ms=0, long_task_max_ms=0, unattributed_long_task_count=0}
        for i=1,32 do p[string.format("hist_%02d",i-1)]=self.bins[i] end; self:_emit("_sdk_perf_window",p)
    end
    if self.exhausted or (reason ~= "interval" and reason ~= "manual") then self.previous=nil end
    for i=1,32 do self.bins[i]=0 end
    self.count,self.totalMs,self.maxMs,self.over50,self.over100,self.over250,self.gaps,self.invalid,self.errors,self.suppressed=0,0,0,0,0,0,0,0,0,0
end
function Monitor:_transfer()
    if type(self.o.sink) ~= "function" or self.draining then return end; self.draining=true
    for _=1,32 do
        local event=self.queue[1]; if not event then break end
        local ok,result=pcall(self.o.sink,clone(event))
        if not ok or (result ~= "accepted" and result ~= "drop") then break end
        self:settle(event.id,result == "accepted")
    end
    self.draining=false
end
function Monitor:_emit(kind,p)
    self.sequence=self.sequence+1
    p.schema_version=1; p.policy_version=text(self.o.policyVersion or "local-v1",64); p.monitoring_id=self.o.monitoringId; p.sequence=self.sequence
    p.build_id=self.o.buildId; p.sample_rate=self.o.sampleRate; p.frame_source=self.frameSource; p.scene=self.scene; p.target_fps=self.o.targetFps > 0 and self.o.targetFps or json.null
    local event={id=self.o.monitoringId..":"..self.sequence,type=kind,sessionId=self.o.sessionId,occurredAt=os.date("!%Y-%m-%dT%H:%M:%S.000Z"),payload=p}
    local ok,encoded=pcall(json.encode,event)
    for _,key in ipairs({"error_stack","error_message"}) do
        while ok and #encoded > 4096 and type(p[key]) == "string" and #p[key] > 0 do p[key]=text(p[key],math.floor(#p[key]/2)); ok,encoded=pcall(json.encode,event) end
    end
    if not ok or #encoded > 4096 then return end
    if #self.queue == 32 then table.remove(self.queue,1) end; self.queue[#self.queue+1]=event
end
return Performance
