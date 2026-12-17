local moduleName = ...
local function requireSibling(name)
    if type(moduleName) == "string" then
        local prefix, sep = moduleName:match("^(.*)([./])[^./]+$")
        if prefix and prefix ~= "" then
            local ok, mod = pcall(require, prefix .. sep .. name)
            if ok then return mod end
        end
    end
    local ok, mod = pcall(require, "sdk." .. name)
    if ok then return mod end
    return require(name)
end

local Store = {}
local locks = {}
-- Pass one isolated, synchronous, durable host store. SetItem must return true
-- only after persistence. NEVER pass a separate default MakerAutoStorage.New()
-- instance because it shares the SDK's default snapshot files and can overwrite
-- persisted SDK events; in TapTap Maker, use Store.newMakerFile() instead.
-- For multiple Lua states/processes, inject a host-atomic transaction instead.
function Store.new(host)
    assert(type(host)=="table" and type(host.GetItem)=="function" and type(host.SetItem)=="function","durable host store required")
    assert(host._isDefaultSdkSnapshot ~= true,
        "do not pass default MakerAutoStorage.New() to PerformanceBudgetStore (shares SDK snapshot files); use PerformanceBudgetStore.newMakerFile() or pass an isolated host store")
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

--- Creates a Maker-safe isolated persistent budget store backed by its own
--- dual-bank snapshot files (`gamealgo_perf_budget_v1.json` / `.backup.json`),
--- never touching the core GameAlgo SDK snapshot or persisted event queues.
---@param filePrefix string|nil Optional custom ASCII file prefix (default `"gamealgo_perf_budget_v1"`).
function Store.newMakerFile(filePrefix)
    local MakerAutoStorage = requireSibling("MakerAutoStorage")
    local prefix = type(filePrefix) == "string" and filePrefix ~= "" and filePrefix or "gamealgo_perf_budget_v1"
    local isolated, err = MakerAutoStorage.New({ filePrefix = prefix })
    assert(isolated ~= nil, tostring(err or "failed to create isolated Maker performance budget storage"))
    return Store.new(isolated)
end

return Store
