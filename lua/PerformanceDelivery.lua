local json = require("cjson")
local Delivery = {}
Delivery.__index = Delivery

local locks = {}

local function formatUtcDay(wholeSec)
    if type(os) == "table" and type(os.date) == "function" then
        return os.date("!%Y-%m-%d", wholeSec)
    end
    local days = math.floor(wholeSec / 86400)
    local z = days + 719468
    local era = math.floor(z / 146097)
    local doe = z - era * 146097
    local yoe = math.floor((doe - math.floor(doe / 1460) + math.floor(doe / 36524) - math.floor(doe / 146096)) / 365)
    local y = yoe + era * 400
    local doy = doe - (365 * yoe + math.floor(yoe / 4) - math.floor(yoe / 100))
    local mp = math.floor((5 * doy + 2) / 153)
    local d = doy - math.floor((153 * mp + 2) / 5) + 1
    local m = mp < 10 and (mp + 3) or (mp - 9)
    if m <= 2 then y = y + 1 end
    return string.format("%04d-%02d-%02d", y, m, d)
end

-- storage.transaction(key, update) must atomically persist the returned JSON and return true on commit.
-- A failed commit must throw or return false; never acknowledge before durable storage.
-- The existing SDK tracker (injected below) remains the sole network sender.
function Delivery.new(options)
    assert(type(options) == "table", "Delivery.new requires an options table")
    assert(type(options.scope) == "string" and #options.scope > 0 and #options.scope <= 256, "stable game/user scope required")
    assert(type(options.sessionId) == "string" and #options.sessionId > 0, "session required")
    assert(type(options.track) == "function" and type(options.isCurrentIdentity) == "function", "public tracker and identity callback required")
    assert(type(options.storage) == "table" and type(options.storage.transaction) == "function", "atomic persistent budget store required")
    if options.now ~= nil then
        assert(type(options.now) == "function", "Delivery now must be a function")
    else
        assert(type(os) == "table" and type(os.time) == "function", "Delivery requires now() when os.time is unavailable")
    end
    return setmetatable({
        o = options,
        queue = {},
        accepted = 0,
        dropped = 0,
        lastError = nil,
        errorLogged = false,
        closed = false,
        busy = false,
    }, Delivery)
end

function Delivery:accept(event)
    if self.closed or event.sessionId ~= self.o.sessionId then
        return "drop"
    end
    for _, existing in ipairs(self.queue) do
        if existing.id == event.id then
            return "accepted"
        end
    end
    if #self.queue >= 64 then
        return "retry"
    end
    local ok, copy = pcall(function()
        return json.decode(json.encode(event))
    end)
    if not ok then
        return "drop"
    end
    self.queue[#self.queue + 1] = copy
    return "accepted"
end

local function emptyBudget(day)
    return {
        day = day,
        diagnostics = 0,
        errors = 0,
        minute = 0,
        minuteErrors = 0,
        types = {},
        keys = {},
    }
end

function Delivery:reserve(event)
    local now = self.o.now and self.o.now() or os.time() * 1000
    local day = formatUtcDay(math.floor(now / 1000))
    local allowed = false
    -- Fail-closed by cross-platform performance delivery contract (performance/DELIVERY.md):
    -- corrupt or unreadable budget records MUST reject admission rather than silently resetting
    -- to an empty budget (which would let a persistently broken disk bypass daily rate limits).
    local committed = self.o.storage.transaction("gamepropel-perf-v1:" .. self.o.scope, function(raw)
        local state = raw and json.decode(raw) or emptyBudget(day)
        if type(state) ~= "table" then
            error("corrupt performance budget")
        end
        if type(state.day) ~= "string" or state.day > day then
            return raw, false
        end
        if state.day < day then
            state = emptyBudget(day)
        end
        assert(
            type(state.keys) == "table"
                and #state.keys <= 64
                and state.diagnostics >= 0
                and state.errors >= 0
                and state.minuteErrors >= 0,
            "corrupt performance budget"
        )

        local payload = event.payload
        local kind = payload.fault_kind or ""
        local isError = event.type == "_sdk_perf_fault" and (kind == "error" or kind == "unhandledrejection")
        local typ = isError and "error" or (event.type == "_sdk_perf_fault" and "render" or event.type)

        local signature
        if isError then
            signature = "error:" .. kind .. ":" .. tostring(payload.fingerprint)
        elseif typ == "_sdk_perf_window" then
            signature = "window"
        elseif typ == "_sdk_perf_loading" then
            signature = "loading:" .. tostring(payload.build_id) .. ":" .. tostring(payload.loading_name)
        elseif typ == "render" then
            signature = "render:" .. tostring(payload.build_id) .. ":" .. kind
        else
            signature = "env:" .. json.encode({
                payload.build_id or json.null,
                payload.render_backend or json.null,
                payload.gl_version or json.null,
                payload.gpu_renderer or json.null,
                payload.antialias == nil and json.null or payload.antialias,
                payload.render_resolution or json.null,
            })
        end

        for _, key in ipairs(state.keys) do
            if key == signature then
                return raw, false
            end
        end

        local minute = math.floor(now / 60000)
        if minute > state.minute then
            state.minute = minute
            state.minuteErrors = 0
        end

        if isError then
            if state.errors >= 20 or state.minuteErrors >= 3 then
                return raw, false
            end
            state.errors = state.errors + 1
            state.minuteErrors = state.minuteErrors + 1
        else
            if typ ~= "_sdk_perf_environment" and typ ~= "_sdk_perf_window" and typ ~= "_sdk_perf_loading" and typ ~= "render" then
                return raw, false
            end
            local count = state.types[typ] or 0
            local cap = typ == "_sdk_perf_window" and 1 or 4
            if count < 0 or state.diagnostics >= 24 or count >= cap then
                return raw, false
            end
            state.diagnostics = state.diagnostics + 1
            state.types[typ] = count + 1
        end

        state.keys[#state.keys + 1] = signature
        allowed = true
        return json.encode(state), true
    end)
    return committed == true and allowed
end

function Delivery:update()
    if self.closed or self.busy or locks[self.o.scope] then
        return
    end
    self.busy = true
    locks[self.o.scope] = true
    for _ = 1, 16 do
        local event = self.queue[1]
        if not event or self.closed then
            break
        end
        local ok, accepted = pcall(function()
            -- Best-effort by design: reserve durable daily budget before tracker admission
            -- so a full/unready tracker cannot trigger unbounded retries of the same fingerprint.
            return self.o.isCurrentIdentity()
                and self:reserve(event)
                and not self.closed
                and self.o.isCurrentIdentity()
                and self.o.track(event.type, event.payload, event)
        end)
        if not self.closed then
            table.remove(self.queue, 1)
            if ok and accepted == true then
                self.accepted = self.accepted + 1
            else
                self.dropped = self.dropped + 1
                if not ok then
                    self.lastError = tostring(accepted)
                    if not self.errorLogged and type(self.o.logger) == "function" then
                        self.errorLogged = true
                        pcall(self.o.logger, "[GameAlgoPerf] performance delivery failed closed: " .. self.lastError)
                    end
                end
            end
        end
    end
    locks[self.o.scope] = nil
    self.busy = false
end

function Delivery:dispose()
    self.closed = true
    self.dropped = self.dropped + #self.queue
    self.queue = {}
end

function Delivery:status()
    return {
        pending = #self.queue,
        acceptedByTracker = self.accepted,
        dropped = self.dropped,
        lastError = self.lastError,
        inFlight = self.busy,
    }
end

return Delivery
