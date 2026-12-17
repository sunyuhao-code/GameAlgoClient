package.path = "lua/?.lua;lua/tests/?.lua;" .. package.path

local cjson = require("cjson")
local files = {}
FILE_READ = 1
FILE_WRITE = 2
function File(name, mode)
    local buffer = files[name] or ""
    return {
        IsOpen = function() return mode == FILE_WRITE or files[name] ~= nil end,
        ReadString = function() return buffer end,
        WriteString = function(_, value) buffer = value; files[name] = value end,
        Flush = function() files[name] = buffer end,
        Close = function() end,
    }
end

local GameAlgo = require("GameAlgo")

local now = 1797408000000 -- 2026-12-16T08:00:00Z
local requests = {}
local nextResponse = nil

local transport = {
    Request = function(req, complete)
        requests[#requests + 1] = {
            method = req.method,
            url = req.url,
            headers = req.headers,
            body = req.body ~= "" and cjson.decode(req.body) or nil,
        }
        if req.url:find("/v1/config", 1, true) then
            complete(nil, {
                status = 200,
                body = cjson.encode({
                    configVersion = "cfg-lb-1",
                    contextId = "ctx-lb-1",
                    assignments = {},
                    configFiles = {},
                }),
                headers = {},
            })
            return
        end
        if nextResponse then
            local res = nextResponse
            nextResponse = nil
            complete(res.err, res.response)
            return
        end
        complete(nil, { status = 200, body = '{"ok":true}', headers = {} })
    end,
}

GameAlgo.Init({
    baseUrl = "https://sdk.example.test",
    gameKey = "ga_live_lb_test_key",
    userId = "dev-user-1",
    accountUserId = "acc-user-1",
    sessionId = "sess-lb-1",
    experimentIntegrationVersion = 1,
    transport = transport,
    nowMs = function() return now end,
    autoFetch = false,
    preloadConfigFiles = false,
    logger = function() end,
})

-- 1. SubmitScore sends POST /v1/leaderboards/:key/submit with X-GameAlgo-Key & identity
nextResponse = {
    response = {
        status = 200,
        body = cjson.encode({
            ok = true,
            boardKey = "endless_score",
            env = "live",
            playerId = "acc-user-1",
            sortOrder = "desc",
            updateStrategy = "best",
            accepted = true,
            updated = true,
            primaryPeriod = {
                periodType = "weekly",
                periodKey = "2026-W51",
                score = 3200,
                rank = 12,
                totalPlayers = 500,
                percentile = 0.024,
                updated = true,
            },
            periods = {
                { periodType = "all_time", periodKey = "all", endsAt = cjson.null, score = 3200, updated = true },
                { periodType = "weekly", periodKey = "2026-W51", endsAt = "2026-12-20T16:00:00.000Z", score = 3200, updated = true },
            },
        }),
        headers = {},
    },
}

local submitErr, submitRes = nil, nil
assert(GameAlgo.SubmitScore("endless_score", 3200, {
    displayName = "小鸟一号",
    metadata = { level = 15 },
    returnPeriod = "weekly",
}, function(err, res)
    submitErr = err
    submitRes = res
end) == true)

assert(submitErr == nil, "expected nil error, got " .. tostring(submitErr))
assert(submitRes.primaryPeriod.rank == 12)
assert(#requests == 1)
assert(requests[1].method == "POST")
assert(requests[1].url == "https://sdk.example.test/v1/leaderboards/endless_score/submit")
assert(requests[1].headers["X-GameAlgo-Key"] == "ga_live_lb_test_key")
assert(requests[1].body.accountUserId == "acc-user-1")
assert(requests[1].body.userId == "dev-user-1")
assert(requests[1].body.score == 3200)
assert(requests[1].body.displayName == "小鸟一号")
assert(requests[1].body.metadata.level == 15)

-- 2. Local best-score dedupe skips HTTP when submitting <= 3200 with matching returnPeriod before period ends
local dedupeErr, dedupeRes, dedupeHttp = nil, nil, nil
assert(GameAlgo.SubmitScore("endless_score", 2800, { returnPeriod = "weekly" }, function(err, res, resp)
    dedupeErr = err
    dedupeRes = res
    dedupeHttp = resp
end) == true)
assert(dedupeErr == nil)
assert(dedupeRes.deduped == true)
assert(dedupeRes.updated == false)
assert(dedupeHttp.localOnly == true)
assert(#requests == 1, "local best dedupe must skip redundant HTTP call")

-- 3. Higher score 4500 bypasses dedupe and sends HTTP
nextResponse = {
    response = {
        status = 200,
        body = cjson.encode({
            ok = true,
            boardKey = "endless_score",
            env = "live",
            playerId = "acc-user-1",
            sortOrder = "desc",
            updateStrategy = "best",
            accepted = true,
            updated = true,
            primaryPeriod = { periodType = "weekly", periodKey = "2026-W51", score = 4500, rank = 5, totalPlayers = 500, updated = true },
            periods = {
                { periodType = "weekly", periodKey = "2026-W51", endsAt = "2026-12-20T16:00:00.000Z", score = 4500, updated = true },
            },
        }),
        headers = {},
    },
}
assert(GameAlgo.SubmitScore("endless_score", 4500, function(err, res)
    assert(err == nil)
    assert(res.primaryPeriod.rank == 5)
end) == true)
assert(#requests == 2, "higher score must bypass local best dedupe")

-- 4. After period ends (past 2026-12-20T16:00:00Z), lower score 100 MUST send HTTP (new period!)
now = 1797782401000 -- 2026-12-20T16:00:01Z
nextResponse = {
    response = {
        status = 200,
        body = cjson.encode({
            ok = true,
            boardKey = "endless_score",
            env = "live",
            playerId = "acc-user-1",
            sortOrder = "desc",
            updateStrategy = "best",
            accepted = true,
            updated = true,
            primaryPeriod = { periodType = "weekly", periodKey = "2026-W52", score = 100, rank = 1, totalPlayers = 1, updated = true },
            periods = {
                { periodType = "weekly", periodKey = "2026-W52", endsAt = "2026-12-27T16:00:00.000Z", score = 100, updated = true },
            },
        }),
        headers = {},
    },
}
assert(GameAlgo.SubmitScore("endless_score", 100, function(err, res)
    assert(err == nil)
    assert(res.primaryPeriod.periodKey == "2026-W52")
end) == true)
assert(#requests == 3, "period rollover must invalidate local best dedupe cache")

-- 5. GetLeaderboard builds query parameters and parses entries + me
nextResponse = {
    response = {
        status = 200,
        body = cjson.encode({
            board = { boardKey = "endless_score", name = "无尽分数" },
            env = "live",
            period = { periodType = "weekly", periodKey = "2026-W52", isCurrent = true },
            totalPlayers = 2,
            entries = {
                { rank = 1, score = 100, displayName = "小鸟一号", metadata = {}, isMe = true },
            },
            me = { rank = 1, playerId = "acc-user-1", score = 100 },
            around = {},
        }),
        headers = {},
    },
}
local lbErr, lbRes = nil, nil
assert(GameAlgo.GetLeaderboard("endless_score", { period = "weekly", limit = 20, aroundMe = 3 }, function(err, res)
    lbErr = err
    lbRes = res
end) == true)
assert(lbErr == nil)
assert(#lbRes.entries == 1)
assert(requests[4].method == "GET")
assert(requests[4].url:find("/v1/leaderboards/endless_score?", 1, true) ~= nil)
assert(requests[4].url:find("period=weekly", 1, true) ~= nil)
assert(requests[4].url:find("limit=20", 1, true) ~= nil)
assert(requests[4].url:find("aroundMe=3", 1, true) ~= nil)
assert(requests[4].url:find("accountUserId=acc%-user%-1") ~= nil)

-- 6. GetMyRank queries /me for previous period & surfaces 403 Pro-required error cleanly
nextResponse = {
    response = {
        status = 403,
        body = cjson.encode({
            error = "forbidden",
            message = "Leaderboards require Pro or Enterprise plan",
        }),
        headers = {},
    },
}
local myErr, myRes = nil, nil
assert(GameAlgo.GetMyRank("endless_score", { period = "weekly", periodKey = "previous" }, function(err, res)
    myErr = err
    myRes = res
end) == true)
assert(myErr == "Leaderboards require Pro or Enterprise plan")
assert(myRes.error == "forbidden")
assert(requests[5].url:find("/v1/leaderboards/endless_score/me?", 1, true) ~= nil)
assert(requests[5].url:find("periodKey=previous", 1, true) ~= nil)

-- 7. Validation guards
local badErr = nil
assert(GameAlgo.SubmitScore("", 100, function(err) badErr = err end) == false)
assert(badErr == "boardKey is required")
badErr = nil
assert(GameAlgo.SubmitScore("endless_score", 0/0, function(err) badErr = err end) == false)
assert(badErr == "score must be a finite number")

-- 8. Multi-period best dedup uses the lowest period score (daily=1000 < all_time=5000)
now = 1797408000000
nextResponse = {
    response = {
        status = 200,
        body = cjson.encode({
            ok = true,
            boardKey = "multi_best",
            env = "live",
            playerId = "acc-user-1",
            sortOrder = "desc",
            updateStrategy = "best",
            accepted = true,
            updated = true,
            primaryPeriod = { periodType = "all_time", periodKey = "all", score = 5000, rank = 1, totalPlayers = 1, percentile = 1, updated = false },
            periods = {
                { periodType = "all_time", periodKey = "all", endsAt = cjson.null, score = 5000, updated = false },
                { periodType = "daily", periodKey = "2026-12-16", endsAt = "2026-12-17T00:00:00.000Z", score = 1000, updated = true },
            },
        }),
        headers = {},
    },
}
assert(GameAlgo.SubmitScore("multi_best", 1000, function(err) assert(err == nil) end) == true)
local reqCountBeforeMulti = #requests
local lowDedupRes = nil
assert(GameAlgo.SubmitScore("multi_best", 800, function(err, res) assert(err == nil); lowDedupRes = res end) == true)
assert(lowDedupRes.deduped == true)
assert(#requests == reqCountBeforeMulti)

nextResponse = {
    response = {
        status = 200,
        body = cjson.encode({
            ok = true,
            boardKey = "multi_best",
            env = "live",
            playerId = "acc-user-1",
            sortOrder = "desc",
            updateStrategy = "best",
            accepted = true,
            updated = true,
            primaryPeriod = { periodType = "all_time", periodKey = "all", score = 5000, rank = 1, totalPlayers = 1, percentile = 1, updated = false },
            periods = {
                { periodType = "all_time", periodKey = "all", endsAt = cjson.null, score = 5000, updated = false },
                { periodType = "daily", periodKey = "2026-12-16", endsAt = "2026-12-17T00:00:00.000Z", score = 2000, updated = true },
            },
        }),
        headers = {},
    },
}
local beatDailyRes = nil
assert(GameAlgo.SubmitScore("multi_best", 2000, function(err, res) assert(err == nil); beatDailyRes = res end) == true)
assert(beatDailyRes.deduped == nil)
assert(#requests == reqCountBeforeMulti + 1)

-- 9. Review regressions: device_only cross-user isolation, dedupTtlMs, returnPeriod, env preservation,
-- nested updated=false cloning, untimed no-TTL safety, and re-Init lifecycleGeneration isolation.
now = 1797408000000
nextResponse = {
    response = {
        status = 200,
        body = cjson.encode({
            ok = true,
            boardKey = "reg_board",
            env = "test",
            playerId = "dev-user-1",
            sortOrder = "desc",
            updateStrategy = "best",
            accepted = true,
            updated = true,
            dedupTtlMs = 90000,
            primaryPeriod = { periodType = "all_time", periodKey = "all", score = 100, rank = 1, totalPlayers = 1, updated = true },
            periods = {
                { periodType = "all_time", periodKey = "all", endsAt = cjson.null, score = 100, updated = true },
            },
        }),
        headers = {},
    },
}
assert(GameAlgo.SubmitScore("reg_board", 100, function(err) assert(err == nil) end) == true)
local beforeDedupReqs = #requests

-- Dedup hit preserves server env="test" and clones nested updated=false
local regDedup = nil
assert(GameAlgo.SubmitScore("reg_board", 80, function(err, res) assert(err == nil); regDedup = res end) == true)
assert(regDedup.deduped == true)
assert(regDedup.env == "test")
assert(regDedup.primaryPeriod.updated == false)
assert(regDedup.periods[1].updated == false)
assert(#requests == beforeDedupReqs)

-- Different returnPeriod bypasses dedup
nextResponse = {
    response = {
        status = 200,
        body = cjson.encode({
            ok = true,
            boardKey = "reg_board",
            env = "test",
            playerId = "dev-user-1",
            sortOrder = "desc",
            updateStrategy = "best",
            accepted = true,
            updated = false,
            dedupTtlMs = 90000,
            primaryPeriod = { periodType = "weekly", periodKey = "2026-W51", score = 100, rank = 1, totalPlayers = 1, updated = false },
            periods = { { periodType = "all_time", periodKey = "all", endsAt = cjson.null, score = 100, updated = false } },
        }),
        headers = {},
    },
}
local diffPeriodRes = nil
assert(GameAlgo.SubmitScore("reg_board", 80, { returnPeriod = "weekly" }, function(err, res) assert(err == nil); diffPeriodRes = res end) == true)
assert(diffPeriodRes.deduped == nil)
assert(diffPeriodRes.primaryPeriod.periodType == "weekly")
assert(#requests == beforeDedupReqs + 1)

-- Different userId sharing same accountUserId MUST NOT hit dev-user-1 cache
nextResponse = {
    response = {
        status = 200,
        body = cjson.encode({
            ok = true,
            boardKey = "reg_board",
            env = "test",
            playerId = "dev-user-2",
            sortOrder = "desc",
            updateStrategy = "best",
            accepted = true,
            updated = true,
            dedupTtlMs = 90000,
            primaryPeriod = { periodType = "all_time", periodKey = "all", score = 50, rank = 2, totalPlayers = 2, updated = true },
            periods = { { periodType = "all_time", periodKey = "all", endsAt = cjson.null, score = 50, updated = true } },
        }),
        headers = {},
    },
}
local otherDevRes = nil
assert(GameAlgo.SubmitScore("reg_board", 50, { userId = "dev-user-2" }, function(err, res) assert(err == nil); otherDevRes = res end) == true)
assert(otherDevRes.deduped == nil)
assert(#requests == beforeDedupReqs + 2)

-- dedupTtlMs expires after 90_000ms
now = now + 90001
nextResponse = {
    response = {
        status = 200,
        body = cjson.encode({
            ok = true,
            boardKey = "reg_board",
            env = "test",
            playerId = "dev-user-1",
            sortOrder = "desc",
            updateStrategy = "best",
            accepted = true,
            updated = true,
            dedupTtlMs = 60000,
            primaryPeriod = { periodType = "season", periodKey = "s1", score = 40, rank = 1, totalPlayers = 1, updated = true },
            periods = { { periodType = "all_time", periodKey = "all", endsAt = cjson.null, score = 100, updated = false } },
        }),
        headers = {},
    },
}
local expiredTtlRes = nil
assert(GameAlgo.SubmitScore("reg_board", 40, function(err, res) assert(err == nil); expiredTtlRes = res end) == true)
assert(expiredTtlRes.deduped == nil)
assert(#requests == beforeDedupReqs + 3)

-- Stale in-flight response from game A is ignored after re-Init to game B (lifecycleGeneration)
local deferredComplete = nil
local asyncTransport = {
    Request = function(req, complete)
        deferredComplete = complete
    end,
}
GameAlgo.Init({
    baseUrl = "https://sdk.example.test",
    gameKey = "ga_live_game_A",
    userId = "u-game-a",
    sessionId = "sess-a",
    experimentIntegrationVersion = 1,
    transport = asyncTransport,
    nowMs = function() return now end,
    autoFetch = false,
    preloadConfigFiles = false,
    logger = function() end,
})
local staleCallbackErr = nil
assert(GameAlgo.SubmitScore("shared_board", 999, function(err)
    staleCallbackErr = err
end) == true)
assert(deferredComplete ~= nil)

-- Re-init to game B before game A's response returns
GameAlgo.Init({
    baseUrl = "https://sdk.example.test",
    gameKey = "ga_live_game_B",
    userId = "u-game-a",
    sessionId = "sess-b",
    experimentIntegrationVersion = 1,
    transport = transport,
    nowMs = function() return now end,
    autoFetch = false,
    preloadConfigFiles = false,
    logger = function() end,
})
-- Now game A's stale HTTP response arrives
deferredComplete(nil, {
    status = 200,
    body = cjson.encode({
        ok = true,
        boardKey = "shared_board",
        env = "live",
        playerId = "u-game-a",
        sortOrder = "desc",
        updateStrategy = "best",
        accepted = true,
        updated = true,
        dedupTtlMs = 300000,
        primaryPeriod = { periodType = "all_time", periodKey = "all", score = 999, rank = 1, totalPlayers = 1, updated = true },
        periods = { { periodType = "all_time", periodKey = "all", endsAt = cjson.null, score = 999, updated = true } },
    }),
    headers = {},
})
assert(staleCallbackErr == "SDK reinitialized during leaderboard request",
    "stale leaderboard callback from previous Init must receive reinit error instead of hanging, got: " .. tostring(staleCallbackErr))
-- And game B's submit MUST NOT be deduped by game A's stale response!
local reqsBeforeGameB = #requests
nextResponse = {
    response = {
        status = 200,
        body = cjson.encode({
            ok = true,
            boardKey = "shared_board",
            env = "live",
            playerId = "u-game-a",
            sortOrder = "desc",
            updateStrategy = "best",
            accepted = true,
            updated = true,
            dedupTtlMs = 300000,
            primaryPeriod = { periodType = "all_time", periodKey = "all", score = 10, rank = 1, totalPlayers = 1, updated = true },
            periods = { { periodType = "all_time", periodKey = "all", endsAt = cjson.null, score = 10, updated = true } },
        }),
        headers = {},
    },
}
local gameBRes = nil
assert(GameAlgo.SubmitScore("shared_board", 10, function(err, res) assert(err == nil); gameBRes = res end) == true)
assert(gameBRes.deduped == nil)
assert(#requests == reqsBeforeGameB + 1, "game B submit must not be polluted by game A stale response")

-- 10. P1 #1: Delayed cross-period response (sent at T, dedupTtlMs=1000, arrives at T+2000) MUST NOT cache stale period,
-- and an out-of-order slower response MUST NOT overwrite a newer response's cache.
local delayedCallbacks = {}
local delayedTransport = {
    Request = function(req, complete)
        delayedCallbacks[#delayedCallbacks + 1] = complete
    end,
}
now = 1797465599000 -- 2026-12-16T23:59:59Z
GameAlgo.Init({
    baseUrl = "https://sdk.example.test",
    gameKey = "ga_live_delay_test",
    userId = "u-delay",
    sessionId = "sess-delay",
    experimentIntegrationVersion = 1,
    transport = delayedTransport,
    nowMs = function() return now end,
    autoFetch = false,
    preloadConfigFiles = false,
    logger = function() end,
})
assert(GameAlgo.SubmitScore("daily_delay", 100, function(err) assert(err == nil) end) == true)
assert(#delayedCallbacks == 1)
-- Network delay of 2000ms crosses midnight; server computed dedupTtlMs=1000 at 23:59:59Z
now = now + 2000 -- 2026-12-17T00:00:01Z
delayedCallbacks[1](nil, {
    status = 200,
    body = cjson.encode({
        ok = true,
        boardKey = "daily_delay",
        env = "live",
        playerId = "u-delay",
        sortOrder = "desc",
        updateStrategy = "best",
        accepted = true,
        updated = true,
        dedupTtlMs = 1000,
        primaryPeriod = { periodType = "daily", periodKey = "2026-12-16", score = 100, rank = 1, totalPlayers = 1, updated = true },
        periods = { { periodType = "daily", periodKey = "2026-12-16", endsAt = "2026-12-17T00:00:00.000Z", score = 100, updated = true } },
    }),
    headers = {},
})
-- Submitting 50 on the new day MUST NOT be deduped!
local newDayRes = nil
assert(GameAlgo.SubmitScore("daily_delay", 50, function(err, res) assert(err == nil); newDayRes = res end) == true)
assert(#delayedCallbacks == 2, "delayed cross-period response must not drop next day's score")
delayedCallbacks[2](nil, {
    status = 200,
    body = cjson.encode({
        ok = true,
        boardKey = "daily_delay",
        env = "live",
        playerId = "u-delay",
        sortOrder = "desc",
        updateStrategy = "best",
        accepted = true,
        updated = true,
        dedupTtlMs = 300000,
        primaryPeriod = { periodType = "daily", periodKey = "2026-12-17", score = 50, rank = 1, totalPlayers = 1, updated = true },
        periods = { { periodType = "daily", periodKey = "2026-12-17", endsAt = "2026-12-18T00:00:00.000Z", score = 50, updated = true } },
    }),
    headers = {},
})
assert(newDayRes.primaryPeriod.periodKey == "2026-12-17")

-- Out-of-order response guard: req1 (score=500) sent before req2 (score=200 with force=true);
-- req2 finishes first, then req1 finishes later -> req1 MUST NOT overwrite req2's newer cache!
assert(GameAlgo.SubmitScore("ooo_board", 500, function() end) == true)
local oooReq1 = delayedCallbacks[#delayedCallbacks]
assert(GameAlgo.SubmitScore("ooo_board", 200, { force = true }, function() end) == true)
local oooReq2 = delayedCallbacks[#delayedCallbacks]
oooReq2(nil, {
    status = 200,
    body = cjson.encode({
        ok = true, boardKey = "ooo_board", env = "live", playerId = "u-delay",
        sortOrder = "desc", updateStrategy = "best", accepted = true, updated = true, dedupTtlMs = 300000,
        primaryPeriod = { periodType = "all_time", periodKey = "all", score = 200, rank = 1, totalPlayers = 1, updated = true },
        periods = { { periodType = "all_time", periodKey = "all", endsAt = cjson.null, score = 200, updated = true } },
    }),
    headers = {},
})
oooReq1(nil, {
    status = 200,
    body = cjson.encode({
        ok = true, boardKey = "ooo_board", env = "live", playerId = "u-delay",
        sortOrder = "desc", updateStrategy = "best", accepted = true, updated = true, dedupTtlMs = 300000,
        primaryPeriod = { periodType = "all_time", periodKey = "all", score = 500, rank = 1, totalPlayers = 1, updated = true },
        periods = { { periodType = "all_time", periodKey = "all", endsAt = cjson.null, score = 500, updated = true } },
    }),
    headers = {},
})
local oooCheck = nil
assert(GameAlgo.SubmitScore("ooo_board", 100, function(err, res) assert(err == nil); oooCheck = res end) == true)
assert(oooCheck.deduped == true and oooCheck.primaryPeriod.score == 200, "older response must not overwrite newer cached score")

-- 11. P2 #3: Omitting returnPeriod after an explicit returnPeriod="weekly" on ["all_time","weekly"] board
-- must NOT return cached "weekly" (server default is periods[1]="all_time").
local countBeforeDefaultCheck = #delayedCallbacks
assert(GameAlgo.SubmitScore("default_period_board", 300, { returnPeriod = "weekly" }, function() end) == true)
delayedCallbacks[#delayedCallbacks](nil, {
    status = 200,
    body = cjson.encode({
        ok = true, boardKey = "default_period_board", env = "live", playerId = "u-delay",
        sortOrder = "desc", updateStrategy = "best", accepted = true, updated = true, dedupTtlMs = 300000,
        primaryPeriod = { periodType = "weekly", periodKey = "2026-W51", score = 300, rank = 1, totalPlayers = 1, updated = true },
        periods = {
            { periodType = "all_time", periodKey = "all", endsAt = cjson.null, score = 300, updated = true },
            { periodType = "weekly", periodKey = "2026-W51", endsAt = "2026-12-20T16:00:00.000Z", score = 300, updated = true },
        },
    }),
    headers = {},
})
local defaultRes = nil
assert(GameAlgo.SubmitScore("default_period_board", 200, function(err, res) assert(err == nil); defaultRes = res end) == true)
assert(#delayedCallbacks == countBeforeDefaultCheck + 2, "omitting returnPeriod after weekly request must query server for default all_time")
delayedCallbacks[#delayedCallbacks](nil, {
    status = 200,
    body = cjson.encode({
        ok = true, boardKey = "default_period_board", env = "live", playerId = "u-delay",
        sortOrder = "desc", updateStrategy = "best", accepted = true, updated = false, dedupTtlMs = 300000,
        primaryPeriod = { periodType = "all_time", periodKey = "all", score = 300, rank = 1, totalPlayers = 1, updated = false },
        periods = {
            { periodType = "all_time", periodKey = "all", endsAt = cjson.null, score = 300, updated = false },
            { periodType = "weekly", periodKey = "2026-W51", endsAt = "2026-12-20T16:00:00.000Z", score = 300, updated = false },
        },
    }),
    headers = {},
})
assert(defaultRes.primaryPeriod.periodType == "all_time")

print("Lua leaderboard SDK tests passed")
