local cjson = require("cjson")
local Delivery = {}; Delivery.__index = Delivery

function Delivery.new(options)
    assert(type(options.now)=="function", "performance delivery requires a monotonic millisecond clock")
    assert(type(options.transport)=="table" and type(options.transport.Request)=="function", "performance delivery requires an HTTP transport")
    for _,key in ipairs({"userId","contextId","sessionId","platform","gameKey"}) do assert(type(options[key])=="string" and #options[key]>0 and #options[key]<=256,"invalid performance identity") end
    local base=options.baseUrl or ""
    local scheme,authority,path=base:match("^(https?)://([^/]+)(/?.*)$")
    local host=authority and authority:match("^([%w%.%-]+):?%d*$")
    local localHttp=options.allowLocalHttp and (host=="localhost" or host=="127.0.0.1")
    assert(scheme and host and not base:find("[?#%s]") and (scheme=="https" or localHttp),"performance endpoint requires HTTPS")
    return setmetatable({user=options.userId,context=options.contextId,session=options.sessionId,platform=options.platform,key=options.gameKey,
        endpoint=base:gsub("/$","").."/v1/performance/batch",transport=options.transport,now=options.now,queue={},busy=false,closed=false,next=0,failures=0,delivered=0,dropped=0},Delivery)
end
function Delivery:prune()
    if self.busy then return end
    for i=#self.queue,1,-1 do local e=self.queue[i];if self.now()-e.time>=86400000 or e.attempts>=8 then table.remove(self.queue,i);self.dropped=self.dropped+1 end end
end
function Delivery:accept(event)
    if self.closed then return "drop" end
    local ok,json=pcall(cjson.encode,event)
    if not ok or #json>4096 or event.sessionId~=self.session then self.dropped=self.dropped+1;return "drop" end
    for _,old in ipairs(self.queue) do if old.id==event.id then return old.json==json and "accepted" or "drop" end end
    self:prune();if #self.queue>=64 then return "retry" end
    self.queue[#self.queue+1]={id=event.id,json=json,time=self.now(),attempts=0};return "accepted"
end
function Delivery:update()
    if self.closed or self.busy or self.now()<self.next then return end
    self:prune();if #self.queue==0 then return end
    local batch,events,ids={},{},{}
    for i=1,math.min(16,#self.queue) do local e=self.queue[i];e.attempts=e.attempts+1;batch[#batch+1]=e;events[#events+1]=cjson.decode(e.json);ids[e.id]=true end
    self.busy=true
    local settled=false
    local function complete(err,response)
        if settled then return end;settled=true
        if self.closed then self.busy=false;return end
        local status=tonumber(response and response.status) or 0
        local ok,ack=pcall(cjson.decode,response and type(response.body)=="string" and #response.body<=16384 and response.body or "")
        local valid=not err and status>=200 and status<300 and ok and type(ack)=="table" and ack.version==1 and type(ack.results)=="table" and #ack.results==#batch
        local results={}
        if valid then for _,r in ipairs(ack.results) do if type(r)~="table" or not ids[r.id] or results[r.id] or (r.status~="stored" and r.status~="duplicate" and r.status~="dropped") then valid=false;break end;results[r.id]=r.status end end
        local terminal=status>=400 and status<500 and status~=408 and status~=425 and status~=429
        if valid or terminal then
            for i=#self.queue,1,-1 do if ids[self.queue[i].id] then table.remove(self.queue,i) end end
            for _,e in ipairs(batch) do if valid and results[e.id]~="dropped" then self.delivered=self.delivered+1 else self.dropped=self.dropped+1 end end
            self.failures=0;self.next=self.now()+5000
        else
            self.failures=self.failures+1
            self.next=self.now()+math.max(math.min(300000,math.max(0,tonumber(response and response.retryAfterMs) or 0)),math.min(60000,1000*2^math.min(self.failures-1,6))*(.8+math.random()*.4))
        end
        self.busy=false;self.handle=nil
    end
    local ok,handle=pcall(self.transport.Request,{method="POST",url=self.endpoint,headers={["Content-Type"]="application/json",["X-GameAlgo-Key"]=self.key},timeoutMs=10000,
        body=cjson.encode({version=1,userId=self.user,contextId=self.context,platform=self.platform,events=events})},complete)
    if not ok then complete("request failed",nil) elseif not settled then self.handle=handle end
end
function Delivery:dispose()
    if self.closed then return end;self.closed=true;self.dropped=self.dropped+#self.queue;self.queue={}
    if self.handle and self.transport.Cancel then pcall(self.transport.Cancel,self.handle) end;self.handle=nil
end
function Delivery:status() return {pending=#self.queue,inFlight=self.busy,delivered=self.delivered,dropped=self.dropped,failures=self.failures} end
return Delivery
