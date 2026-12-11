-- Separate Maker HTTP adapter. No GameAlgo.lua or shared request registry.
local Transport = {}
function Transport.Request(request,callback)
    local slot={callback=callback}
    local function complete(err,response)
        local cb=slot.callback;if not cb then return end
        slot.callback=nil;slot.client=nil;cb(err,response)
    end
    local ok=pcall(function()
        local client=http:Create();slot.client=client
        client:SetUrl(request.url):SetMethod(HTTP_POST):SetTimeout(request.timeoutMs or 10000)
        for key,value in pairs(request.headers) do client:AddHeader(key,value) end
        client:SetContentType("application/json"):SetBody(request.body)
        client:OnSuccess(function(_,response)
            local status=response and response.statusCode or 0
            complete(nil,{status=status,body=response and response.dataAsString or ""})
        end):OnError(function(_,code,message) complete(message or "request failed",{status=code or 0,body=""}) end):Send()
    end)
    if not ok then complete("request setup failed",nil) end
    return slot
end
function Transport.Cancel(slot)
    local client=slot.client;slot.callback=nil;slot.client=nil
    if client then pcall(function() local cancel=client.Cancel or client.Abort;if cancel then cancel(client) end end) end
end
return Transport
