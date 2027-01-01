-- Invoked by scripts/social-e2e.mjs. The parent process provides a loopback HTTP transport.
package.path = "lua/?.lua;" .. package.path
local json = require("cjson")
local options = json.decode(io.read())
local files = {}
FILE_READ, FILE_WRITE = 1, 2
function File(name, mode)
    local buffer = files[name] or ""
    return {
        IsOpen=function() return mode == FILE_WRITE or files[name] ~= nil end,
        ReadString=function() return buffer end,
        WriteString=function(_, v) buffer = v end,
        Flush=function() files[name] = buffer end,
        Close=function() end,
    }
end
local GameAlgo = require("GameAlgo")
GameAlgo.Init({
    gameKey=options.gameKey,baseUrl=options.baseUrl,userId="maker",sessionId="maker-test",
    experimentIntegrationVersion=1,transport={Request=function(req, complete)
        if req.url:find("/v1/cloud/social/",1,true) then
            print(json.encode({url=req.url,headers=req.headers,body=req.body}))
            io.flush()
            complete(nil,json.decode(io.read()))
        else
            complete(nil,{status=200,body='{"configVersion":"1","configFiles":[],"experiments":[]}'})
        end
    end}
})
local result
local function receive(err,data) result=not err and data or nil end
assert(GameAlgo.OpenSocial({cloudToken=options.cloudToken,name="Maker"},receive))
local social=assert(result)
assert(social:Friend("request",options.friend,receive))
assert(social:Sync({channel="world",target=options.target},receive))
assert(result.messages[1].text=="ready")
assert(social:Sync({channel="direct"},receive))
assert(result.acknowledged and result.messages[1].text=="ROOM-123")
assert(social:Send({channel="direct",target=options.friend,text="ready too"},receive))
assert(result.persisted)
assert(#social:History("direct",options.friend)==2)
social:Close()
