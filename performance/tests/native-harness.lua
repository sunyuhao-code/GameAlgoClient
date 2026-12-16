local json=require('cjson')
local P=dofile(arg[2] or 'lua/Performance.lua')
local f=assert(io.open(arg[1],'r'));local fixture=json.decode(f:read('*a'));f:close()
local result={hashes={},cases={}}
for _,key in ipairs(fixture.hashKeys)do result.hashes[key]=P.hash(key)end
for _,case in ipairs(fixture.cases)do
    local now=0;local o=case.options
    if o.enabled==nil then o.enabled=true end
    o.sampleRate=o.sampleRate or 1;o.sessionId='session';o.monitoringId=case.name;o.buildId='fixture';o.now=function()return now end;o.wallNow=function()return now end
    o.context=function()return case.context or {} end;o.snapshot=function()return case.snapshot or {} end
    local p=P.new(o)
    for _,op in ipairs(case.ops)do
        local kind=op[1]
        if kind=='frame' then now=op[2];p:frame(now)
        elseif kind=='frames' then for i=0,op[2] do now=i*op[3];p:frame(now)end
        elseif kind=='breadcrumb' then p:breadcrumb(op[2])
        elseif kind=='render' then p:reportRenderFault(op[2],op[3])
        elseif kind=='invalid' then p:frame(0/0)
        elseif kind=='clock' then now=op[2]
        elseif kind=='scene' then p:setScene(op[2])
        elseif kind=='pause' then p:pause(op[2])
        elseif kind=='resume' then p:resume(op[2])
        elseif kind=='loadingStart' then p:startLoading(op[2])
        elseif kind=='loadingEnd' then p:endLoading(op[2])
        elseif kind=='ready' then p:markReady()
        elseif kind=='error' then for _=1,op[2] do p:reportError(op[3],op[4],op[5])end
        elseif kind=='flush' then p:flush()
        else error('unknown operation')end
    end
    p:dispose();result.cases[case.name]=p:pendingEvents()
end
print(json.encode(result))
