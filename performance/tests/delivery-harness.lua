package.path="lua/?.lua;"..package.path
local Performance=require("Performance")
local Delivery=require("PerformanceDelivery")
local cjson=require("cjson")
local function quote(s) return "'"..s:gsub("'","'\\''").."'" end
-- Test Maker's exact fluent API contract with a local curl bridge. Not a Maker host test.
HTTP_POST=1
http={Create=function()
 local c={headers={}}
 function c:SetUrl(v) self.url=v;return self end
 function c:SetMethod(v) assert(v==HTTP_POST);return self end
 function c:SetTimeout(v) assert(v==10000);return self end
 function c:AddHeader(k,v) self.headers[k]=v;return self end
 function c:SetContentType(v) return self end
 function c:SetBody(v) self.body=v;return self end
 function c:OnSuccess(f) self.success=f;return self end
 function c:OnError(f) self.failure=f;return self end
 function c:Send()
  assert(self.url:match("^http://127%.0%.0%.1:%d+/v1/performance/batch$"))
  local file=os.tmpname();local f=assert(io.open(file,"w"));f:write(self.body);f:close()
  local cmd="curl -sS --max-time 10 -X POST -H 'Content-Type: application/json' -H 'X-GameAlgo-Key: ga_live_performance_e2e' --data-binary @"..quote(file).." -w '\\n%{http_code}' "..quote(self.url)
  local pipe=assert(io.popen(cmd));local text=pipe:read("*a");pipe:close();os.remove(file)
  local body,code=text:match("^(.*)\n(%d+)$");self.success(self,{statusCode=tonumber(code),dataAsString=body});return self
 end
 return c
end}
local clock=0
local q=Delivery.new({baseUrl=arg[1],gameKey="ga_live_performance_e2e",userId="user",contextId="context",sessionId="lua",platform="maker",allowLocalHttp=true,now=function()return clock end,transport=require("PerformanceMakerHttp")})
local p=Performance.new({enabled=true,sampleRate=1,sessionId="lua",monitoringId="lua",buildId="perf-e2e-lua",now=function()return clock end,sink=function(e)return q:accept(e)end})
p:markReady();p:frame(0);p:frame(16);p:flush()
for i=1,10 do q:update();clock=clock+100000;if q:status().pending==0 then break end end
local s=q:status();assert(s.pending==0 and s.delivered==3 and s.dropped==0,cjson.encode(s));q:dispose();print("LUA_DELIVERY_PASS")
