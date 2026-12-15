local json=require('cjson')
package.path='lua/?.lua;'..package.path
local f=assert(io.open(arg[1]));local c=json.decode(f:read('*a'));f:close()
local user,root=arg[2],arg[3]
local function path(name) assert(not name:find('[/\\]'));return root..'/'..name end
FILE_READ,FILE_WRITE=1,2
fileSystem={FileExists=function(_,name)local file=io.open(path(name));if file then file:close();return true end;return false end}
function File(name,mode)
 local file=io.open(path(name),mode==FILE_WRITE and 'w' or 'r')
 return {IsOpen=function()return file~=nil end,ReadString=function()return file:read('*a')end,WriteString=function(_,value)assert(file:write(value))end,Flush=function()assert(file:flush())end,Close=function()if file then file:close();file=nil end end}
end
local function exchange(value)io.write(json.encode(value)..'\n');io.flush();return json.decode(assert(io.read('*l')))end
local transport={Request=function(request,callback)local r=exchange({request=request});callback(r.error~=json.null and r.error or nil,r.response);end,Cancel=function()end}
local client=dofile('lua/GameAlgo.lua')
client.Init({gameKey=c.gameKey,baseUrl=c.baseUrl,userId=user,sessionId='lua-session-1',experimentIntegrationVersion=1,transport=transport,preloadConfigFiles=false,flushIntervalMs=0,logger=function()end})
assert(client.Snapshot().contextId,'config ready')
local P=require('Performance');local D=require('PerformanceDelivery');local B=require('PerformanceBudgetStore');local sha=require('Sha256')
local host={GetItem=function(_,k)local file=io.open(root..'/'..sha.hex(k));if not file then return nil end;local v=file:read('*a');file:close();return v end,SetItem=function(_,k,v)local file=assert(io.open(root..'/'..sha.hex(k),'w'));file:write(v);file:close();return true end}
local session=client.Snapshot().sessionId
local q=D.new({scope=c.gameId..'/'..user,sessionId=session,storage=B.new(host),isCurrentIdentity=function()return client.Snapshot().sessionId==session end,track=function(t,p)return client.Track(t,p)end})
local now=0
local p=P.new({enabled=true,sampleRate=1,sessionId=session,monitoringId=user,buildId='lua-v2',now=function()return now end,sink=function(e)return q:accept(e)end})
p:markReady();for i=0,20000 do now=i*16;p:frame(now)end
for i=1,10000 do p:reportError('Error','repeated','fixture')end
p:flush();q:update();assert(q:status().acceptedByTracker==4)
exchange({fault={user=user,mode='lost-ack',count=1}})
local failure;client.Flush(function(e)failure=e end);assert(failure,'lost ACK must fail')
client.Flush(function(e)assert(not e,tostring(e))end);assert(client.Snapshot().queuedEvents==0)
p:dispose();q:dispose()
local second=D.new({scope=c.gameId..'/'..user,sessionId='lua-session-2',storage=B.new(host),isCurrentIdentity=function()return true end,track=function()error('duplicate admission')end})
for _,t in ipairs({'_sdk_perf_environment','_sdk_perf_window','_sdk_perf_loading'})do second:accept({id=t,sessionId='lua-session-2',type=t,payload={build_id='lua-v2',loading_name='startup'}})end
second:update();assert(second:status().acceptedByTracker==0)
io.write(json.encode({result={user=user,accepted=4,recreatedBridgeDuplicateAdmissions=0,lostAckRetried=true}})..'\n');io.flush()
