local json=require("cjson")
local Delivery={};Delivery.__index=Delivery
local locks={}
-- storage.transaction(key, update) must atomically persist the returned JSON and return true on commit.
-- A failed commit must throw or return false; never acknowledge before durable storage.
-- The existing SDK tracker (injected below) remains the sole network sender.
function Delivery.new(o)
    assert(type(o.scope)=="string" and #o.scope>0 and #o.scope<=256,"stable game/user scope required")
    assert(type(o.sessionId)=="string" and #o.sessionId>0,"session required")
    assert(type(o.track)=="function" and type(o.isCurrentIdentity)=="function","public tracker and identity callback required")
    assert(type(o.storage)=="table" and type(o.storage.transaction)=="function","atomic persistent budget store required")
    return setmetatable({o=o,queue={},accepted=0,dropped=0,closed=false,busy=false},Delivery)
end
function Delivery:accept(e)
    if self.closed or e.sessionId~=self.o.sessionId then return "drop" end
    for _,old in ipairs(self.queue) do if old.id==e.id then return "accepted" end end
    if #self.queue>=64 then return "retry" end
    local ok,copy=pcall(function()return json.decode(json.encode(e))end);if not ok then return "drop" end
    self.queue[#self.queue+1]=copy;return "accepted"
end
local function empty(day) return {day=day,diagnostics=0,errors=0,minute=0,minuteErrors=0,types={},keys={}} end
function Delivery:reserve(e)
    local now=self.o.now and self.o.now() or os.time()*1000
    local day=os.date("!%Y-%m-%d",math.floor(now/1000))
    local result=false
    local committed=self.o.storage.transaction("gamepropel-perf-v1:"..self.o.scope,function(raw)
        local s=raw and json.decode(raw) or empty(day)
        if type(s.day)~="string" or s.day>day then return raw,false end
        if s.day<day then s=empty(day) end
        assert(type(s.keys)=="table" and #s.keys<=64 and s.diagnostics>=0 and s.errors>=0 and s.minuteErrors>=0,"corrupt performance budget")
        local p=e.payload;local kind=p.fault_kind or "";local error=e.type=="_sdk_perf_fault" and (kind=="error" or kind=="unhandledrejection")
        local typ=error and "error" or e.type=="_sdk_perf_fault" and "render" or e.type
        local signature
        if error then signature="error:"..kind..":"..tostring(p.fingerprint)
        elseif typ=="_sdk_perf_window" then signature="window"
        elseif typ=="_sdk_perf_loading" then signature="loading:"..tostring(p.build_id)..":"..tostring(p.loading_name)
        elseif typ=="render" then signature="render:"..tostring(p.build_id)..":"..kind
        else signature="env:"..json.encode({p.build_id or json.null,p.render_backend or json.null,p.gl_version or json.null,p.gpu_renderer or json.null,p.antialias==nil and json.null or p.antialias,p.render_resolution or json.null}) end
        for _,key in ipairs(s.keys) do if key==signature then return raw,false end end
        local minute=math.floor(now/60000);if minute>s.minute then s.minute=minute;s.minuteErrors=0 end
        if error then if s.errors>=20 or s.minuteErrors>=3 then return raw,false end;s.errors=s.errors+1;s.minuteErrors=s.minuteErrors+1
        else
            if typ~="_sdk_perf_environment" and typ~="_sdk_perf_window" and typ~="_sdk_perf_loading" and typ~="render" then return raw,false end
            local count=s.types[typ] or 0;if count<0 or s.diagnostics>=24 or count>=(typ=="_sdk_perf_window" and 1 or 4) then return raw,false end
            s.diagnostics=s.diagnostics+1;s.types[typ]=count+1
        end
        s.keys[#s.keys+1]=signature;result=true;return json.encode(s),true
    end)
    return committed==true and result
end
function Delivery:update()
    if self.closed or self.busy or locks[self.o.scope] then return end
    self.busy=true;locks[self.o.scope]=true
    for _=1,16 do
        local e=self.queue[1];if not e or self.closed then break end
        local ok,accepted=pcall(function()
            return self.o.isCurrentIdentity() and self:reserve(e) and not self.closed and self.o.isCurrentIdentity() and self.o.track(e.type,e.payload,e)
        end)
        if not self.closed then table.remove(self.queue,1);if ok and accepted==true then self.accepted=self.accepted+1 else self.dropped=self.dropped+1 end end
    end
    locks[self.o.scope]=nil;self.busy=false
end
function Delivery:dispose() self.closed=true;self.dropped=self.dropped+#self.queue;self.queue={} end
function Delivery:status() return {pending=#self.queue,acceptedByTracker=self.accepted,dropped=self.dropped,inFlight=self.busy} end
return Delivery
