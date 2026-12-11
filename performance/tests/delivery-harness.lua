package.path="lua/?.lua;"..package.path
local Delivery=require("PerformanceDelivery")
local path=os.tmpname();os.remove(path)
local storage=require("PerformanceBudgetStore").new{
 GetItem=function()local f=io.open(path,"r");local raw=f and f:read("*a");if f then f:close() end;return raw end,
 SetItem=function(_,key,value)local out=assert(io.open(path..".tmp","w"));assert(out:write(value));assert(out:close());assert(os.rename(path..".tmp",path));return true end
}
local now=1800000000000;local seen=0;local seq=0
local function event(typ,s,b,kind)seq=seq+1;return {id="e:"..seq,type=typ,sessionId=s,occurredAt="2026-12-11T00:00:00Z",payload={build_id=b,loading_name=b,fault_kind=kind,fingerprint=b}} end
for i=0,39 do
 now=1800000000000+math.floor(i/3)*60000;local s="s"..i;local b="b"..i
 local q=Delivery.new{scope="g/u",sessionId=s,storage=storage,now=function()return now end,isCurrentIdentity=function()return true end,track=function()seen=seen+1;return true end}
 for _,e in ipairs{event("_sdk_perf_environment",s,b),event("_sdk_perf_window",s,b),event("_sdk_perf_loading",s,b),event("_sdk_perf_fault",s,b,"webgl_context_lost"),event("_sdk_perf_fault",s,b,"error")} do q:accept(e) end
 q:update();assert(q:status().pending==0);q:dispose()
end
assert(seen==33,"daily cap "..seen);now=now+86400000
local q=Delivery.new{scope="g/u",sessionId="new",storage=storage,now=function()return now end,isCurrentIdentity=function()return true end,track=function()seen=seen+1;return true end}
q:accept(event("_sdk_perf_window","new","b"));q:update();assert(seen==34);q:dispose()
local broken=Delivery.new{scope="g/u",sessionId="new",storage={transaction=function(_,update)update(nil);return false end},now=function()return now end,isCurrentIdentity=function()return true end,track=function()error("failed commit must not admit")end}
broken:accept(event("_sdk_perf_window","new","b"));broken:update();assert(broken:status().dropped==1);os.remove(path)
print("LUA_ADMISSION_PASS: 33/day across 40 sessions, persistence, next day, failed commit")
