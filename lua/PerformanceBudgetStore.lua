local Store = {}
local locks = {}
-- Pass one shared, synchronous, durable host store. SetItem must return true only
-- after persistence (e.g. MakerAutoStorage's public instance). No SDK internals.
-- For multiple Lua states/processes, inject a host-atomic transaction instead.
function Store.new(host)
    assert(type(host)=="table" and type(host.GetItem)=="function" and type(host.SetItem)=="function","durable host store required")
    return {transaction=function(key,update)
        assert(not locks[key],"reentrant performance budget transaction")
        locks[key]=true
        local ok,result=pcall(function()
            local raw=host:GetItem(key)
            assert(raw==nil or type(raw)=="string","corrupt performance budget")
            local next=update(raw)
            if next==raw then return true end
            return host:SetItem(key,next)==true and host:GetItem(key)==next
        end)
        locks[key]=nil
        if not ok then error(result) end
        return result
    end}
end
return Store
