package.path = "lua/?.lua;lua/tests/?.lua;" .. package.path

local cjson = require("cjson")
local files = {}
local failSocialWrite = false
FILE_READ = 1
FILE_WRITE = 2
function File(name, mode)
    if mode == FILE_WRITE and failSocialWrite then error("disk full") end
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

local now = 1798099200000 -- 2026-12-24T08:00:00Z
local requests = {}
local nextResponse = nil

local transport = {
    Request = function(req, complete)
        local decodedBody = nil
        if type(req.body) == "string" and req.body ~= "" then
            decodedBody = cjson.decode(req.body)
        end
        requests[#requests + 1] = {
            method = req.method,
            url = req.url,
            headers = req.headers,
            body = decodedBody,
            timeoutMs = req.timeoutMs,
        }
        if req.url:find("/v1/config", 1, true) then
            complete(nil, {
                status = 200,
                body = cjson.encode({
                    configVersion = "cfg-cloud-1",
                    contextId = "ctx-cloud-1",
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
    baseUrl = "https://game-algo-sdk.dictapis.cn",
    cloudBaseUrl = "https://gamegrowth.dirichlet.cn",
    gameKey = "ga_live_lua_cloud_test",
    userId = "maker_player_1",
    sessionId = "sess-cloud-1",
    experimentIntegrationVersion = 1,
    transport = transport,
    nowMs = function() return now end,
})

local function lastRequest()
    return requests[#requests]
end

local function assertEq(actual, expected, label)
    if actual ~= expected then
        error((label or "assertion failed") .. ": expected=" .. tostring(expected) .. " actual=" .. tostring(actual))
    end
end

do
    local handle, page
    nextResponse = {response={status=200,body='{"gameId":"demo","env":"prod","code":"ME"}'}}
    assert(GameAlgo.OpenSocial({cloudToken="session",name="Alice"},function(_,result) handle=result end))
    assertEq(lastRequest().url,"https://gamegrowth.dirichlet.cn/v1/cloud/social/profile")
    assertEq(lastRequest().headers["X-GameAlgo-Cloud-Token"],"session")
    assertEq(lastRequest().body.cloudToken,nil)
    local inbox = {response={status=200,body='{"target":"ME","messages":[{"sender":"FRIEND","channel":"direct","target":"ME","id":"m1","text":"hi"}]}'}}
    failSocialWrite = true
    nextResponse = inbox
    assert(handle:Sync({channel="direct"},function(_,result) page=result end))
    assertEq(page.persisted,false)
    assertEq(lastRequest().url,"https://gamegrowth.dirichlet.cn/v1/cloud/social/sync")
    failSocialWrite = false
    nextResponse = inbox
    assert(handle:Sync({channel="direct"},function(_,result) page=result end))
    assertEq(page.acknowledged,true)
    assertEq(lastRequest().url,"https://gamegrowth.dirichlet.cn/v1/cloud/social/ack")
    assertEq(lastRequest().body.ids[1],"m1")
    assertEq(#handle:History("direct","FRIEND"),1)
    handle:MarkRead("direct","FRIEND")
    assertEq(handle:History("direct","FRIEND")[1].unread,false)
    assert(handle:Invite("FRIEND","demo-room"))
    assertEq(lastRequest().body.kind,"invite")
    nextResponse = {response={status=200,body='{"target":"1","cursor":"123-0","messages":[]}' }}
    local stop = handle:Watch({channel="world"},function(_,result) page=result end)
    assertEq(page.cursor,"123-0")
    assertEq(lastRequest().body.channel,"world")
    local function after(ms, messages)
        local before = page
        now = now + ms - 1
        GameAlgo.Update()
        assertEq(page, before, "polled early")
        nextResponse = {response={status=200,body='{"target":"1","cursor":"123-1","messages":' .. messages .. '}' }}
        now = now + 1
        GameAlgo.Update()
        assert(page ~= before, "missing scheduled sync at " .. tostring(ms))
    end
    after(4000, "[]")
    after(8000, "[]")
    after(16000, "[]")
    after(30000, '[{"id":"m2","sender":"FRIEND","channel":"world","target":"1","text":"hi"}]')
    after(4000, "[]")
    stop()
    nextResponse = {response={status=200,body='{"gameId":"demo","env":"prod","code":"ME","friendsVersion":5,"contacts":[{"code":"FRIEND","status":"friend"}]}' }}
    handle:Friends()
    nextResponse = {response={status=200,body='{"friendsVersion":5,"online":["FRIEND"]}' }}
    local visible
    local hide = handle:WatchPresence({"FRIEND"}, function(e, online) assert(not e); visible = online end)
    assertEq(lastRequest().url,"https://gamegrowth.dirichlet.cn/v1/cloud/social/presence")
    assertEq(visible[1],"FRIEND")
    assertEq(handle.profile.contacts[1].online,true)
    hide()
    nextResponse = {response={status=200,body='{"friendsVersion":5,"messages":[],"cursor":"","target":"ME"}' }}
    handle:Sync({channel="direct"},function(_,result) page=result end)
    assertEq(lastRequest().url,"https://gamegrowth.dirichlet.cn/v1/cloud/social/sync")
    assertEq(page.friendsVersion,5)
    handle:Close()
    assert(not handle:Friends())
end

do
    local opts = { cloudToken = "test-session", timeoutMs = 321 }
    local first = #requests
    assert(GameAlgo.GetLiveOpsState({ platform = "maker", clientBuild = "1+test" }, function() end))
    assert(GameAlgo.SyncLiveOpsPlayer({ nickname = "Pilot" }, opts))
    assert(GameAlgo.ListLiveOpsMail(opts))
    assert(GameAlgo.ClaimLiveOpsMail("a/b", opts))
    assert(GameAlgo.RedeemLiveOpsCode("gift", opts))
    assert(GameAlgo.SubmitLiveOpsFeedback({ content = "QA" }, opts))
    assert(GameAlgo.RecordLiveOpsLedger({ currencyKey = "coins", delta = 3 }, opts))
    assert(GameAlgo.ReportLiveOpsCrash({ signature = "QA", build = "1" }, opts))
    for i, route in ipairs({ "state?platform=maker&clientBuild=1%2Btest", "players/sync", "mail", "mail/a%2Fb/claim",
        "redeem", "feedback", "ledger", "crashes" }) do
        local req = requests[first + i]
        assertEq(req.url, "https://game-algo-sdk.dictapis.cn/v1/liveops/" .. route, "Live Ops URL")
        assertEq(req.method, (i == 1 or i == 3) and "GET" or "POST", "Live Ops method")
        assertEq(req.headers["X-GameAlgo-Cloud-Token"], (i > 1 and i < 8) and "test-session" or nil, "Live Ops token")
        assert(not req.body or not req.body.cloudToken)
    end
    assertEq(requests[first + 5].body.code, "gift", "code payload")
    local status
    assert(not GameAlgo.ListLiveOpsMail(function(_, _, res) status = res.status end))
    assertEq(status, 401, "Live Ops requires session")
    assertEq(#requests, first + 8, "Missing token must not send")
end


-- 1. ListCloudSaves uses cloudBaseUrl override and X-GameAlgo-User-Id header
nextResponse = {
    err = nil,
    response = {
        status = 200,
        body = cjson.encode({
            env = "prod",
            userId = "maker_player_1",
            saves = { { slot = "main", scope = "public", revision = 1, rawBytes = 18 } },
        }),
        headers = {},
    },
}
local listErr, listRes
assert(GameAlgo.ListCloudSaves({ scope = "public" }, function(err, res)
    listErr, listRes = err, res
end))
assertEq(listErr, nil, "ListCloudSaves err")
assertEq(#listRes.saves, 1, "ListCloudSaves count")
assertEq(lastRequest().url, "https://gamegrowth.dirichlet.cn/v1/cloud/saves?scope=public", "ListCloudSaves url")
assertEq(lastRequest().headers["X-GameAlgo-User-Id"], "maker_player_1", "ListCloudSaves user header")
assertEq(lastRequest().headers["X-GameAlgo-Key"], "ga_live_lua_cloud_test", "ListCloudSaves key header")

-- 2. GetCloudSave caches weak ETag and transparently serves 304 Not Modified (cloned copy)
nextResponse = {
    err = nil,
    response = {
        status = 200,
        body = cjson.encode({
            scope = "public",
            slot = "main",
            exists = true,
            data = { hp = 100, items = { "potion" } },
            revision = 1,
            rawBytes = 32,
            encoding = "json",
            updatedAt = "2026-12-24T08:00:00.000Z",
        }),
        headers = { ETag = 'W/"cloud-save-m1-v1"' },
    },
}
local get1Err, get1Res
assert(GameAlgo.GetCloudSave("main", function(err, res)
    get1Err, get1Res = err, res
end))
assertEq(get1Err, nil, "GetCloudSave 1 err")
assertEq(get1Res.exists, true, "GetCloudSave 1 exists")
assertEq(get1Res.etag, 'W/"cloud-save-m1-v1"', "GetCloudSave 1 etag")
assertEq(get1Res.notModified, false, "GetCloudSave 1 notModified")
get1Res.data.items[2] = "mutated_locally"

nextResponse = {
    err = "HTTP 304",
    response = {
        status = 304,
        body = "",
        headers = { ETag = 'W/"cloud-save-m1-v1"' },
    },
}
local get2Err, get2Res
assert(GameAlgo.GetCloudSave("main", function(err, res)
    get2Err, get2Res = err, res
end))
assertEq(get2Err, nil, "GetCloudSave 304 err")
assertEq(get2Res.notModified, true, "GetCloudSave 304 notModified")
assertEq(#get2Res.data.items, 1, "GetCloudSave 304 cached clone isolated from mutation")
assertEq(lastRequest().headers["If-None-Match"], 'W/"cloud-save-m1-v1"', "GetCloudSave If-None-Match")

-- 3. PutCloudSave invalidates ETag cache and surfaces 409 current conflict payload cleanly
nextResponse = {
    err = "HTTP 409",
    response = {
        status = 409,
        body = cjson.encode({
            error = "revision_conflict",
            message = "Save revision conflict",
            current = { revision = 2, data = { hp = 120 }, updatedAt = "2026-12-24T08:01:00.000Z" },
        }),
        headers = {},
    },
}
local conflictErr, conflictRes, conflictHttp
assert(GameAlgo.PutCloudSave("main", { hp = 90 }, { expectedRevision = 1 }, function(err, res, httpRes)
    conflictErr, conflictRes, conflictHttp = err, res, httpRes
end))
assertEq(conflictErr, "Save revision conflict", "CAS conflict err message")
assertEq(conflictHttp.status, 409, "CAS conflict status")
assertEq(conflictRes.error, "revision_conflict", "CAS conflict code")
assertEq(conflictRes.current.revision, 2, "CAS conflict current revision")

nextResponse = {
    err = nil,
    response = {
        status = 200,
        body = cjson.encode({
            scope = "public", slot = "main", revision = 3, rawBytes = 12, encoding = "json", updatedAt = "2026-12-24T08:02:00.000Z",
        }),
        headers = {},
    },
}
local putErr, putRes
assert(GameAlgo.PutCloudSave("main", { hp = 130 }, { expectedRevision = 2, isDebug = true }, function(err, res)
    putErr, putRes = err, res
end))
assertEq(putErr, nil, "PutCloudSave err")
assertEq(putRes.revision, 3, "PutCloudSave revision")
assertEq(lastRequest().method, "PUT", "PutCloudSave method")
assertEq(lastRequest().body.expectedRevision, 2, "PutCloudSave expectedRevision")
assertEq(lastRequest().body.isDebug, true, "PutCloudSave isDebug")

-- 4. DeleteCloudSave sends DELETE with expectedRevision
nextResponse = {
    err = nil,
    response = {
        status = 200,
        body = cjson.encode({ deleted = true, scope = "public", slot = "main", revision = 4, deletedAt = "2026-12-24T08:03:00.000Z" }),
        headers = {},
    },
}
local delErr, delRes
assert(GameAlgo.DeleteCloudSave("main", { expectedRevision = 3 }, function(err, res)
    delErr, delRes = err, res
end))
assertEq(delErr, nil, "DeleteCloudSave err")
assertEq(delRes.deleted, true, "DeleteCloudSave deleted")
assertEq(lastRequest().method, "DELETE", "DeleteCloudSave method")
assertEq(lastRequest().url, "https://gamegrowth.dirichlet.cn/v1/cloud/saves/main?expectedRevision=3", "DeleteCloudSave url")

-- 5. Shared KV: GetCloudKv + 304, MgetCloudKv, QueryCloudKvByScore
nextResponse = {
    err = nil,
    response = {
        status = 200,
        body = cjson.encode({ namespace = "boss", key = "hp", data = 5000, revision = 1, score = 5000, updatedAt = "2026-12-24T08:00:00.000Z" }),
        headers = { etag = 'W/"cloud-kv-v1"' },
    },
}
local kvErr, kvRes
assert(GameAlgo.GetCloudKv("boss", "hp", function(err, res) kvErr, kvRes = err, res end))
assertEq(kvErr, nil, "GetCloudKv err")
assertEq(kvRes.data, 5000, "GetCloudKv data")

nextResponse = {
    err = "HTTP 304",
    response = { status = 304, body = "", headers = { etag = 'W/"cloud-kv-v1"' } },
}
local kv304Err, kv304Res
assert(GameAlgo.GetCloudKv("boss", "hp", function(err, res) kv304Err, kv304Res = err, res end))
assertEq(kv304Err, nil, "GetCloudKv 304 err")
assertEq(kv304Res.notModified, true, "GetCloudKv 304 notModified")
assertEq(kv304Res.data, 5000, "GetCloudKv 304 data")

nextResponse = {
    err = nil,
    response = { status = 200, body = cjson.encode({ namespace = "boss", items = { { key = "a", data = 1 } } }), headers = {} },
}
local mgetErr, mgetRes
assert(GameAlgo.MgetCloudKv("boss", { "a", "b" }, function(err, res) mgetErr, mgetRes = err, res end))
assertEq(mgetErr, nil, "MgetCloudKv err")
assertEq(#mgetRes.items, 1, "MgetCloudKv items")
assertEq(lastRequest().url, "https://gamegrowth.dirichlet.cn/v1/cloud/kv/boss?keys=a%2Cb", "MgetCloudKv url")

nextResponse = {
    err = nil,
    response = { status = 200, body = cjson.encode({ namespace = "boss", items = { { key = "p1", score = 99 } } }), headers = {} },
}
local qErr, qRes
assert(GameAlgo.QueryCloudKvByScore("boss", { minScore = 50, maxScore = 100, order = "desc", limit = 5 }, function(err, res) qErr, qRes = err, res end))
assertEq(qErr, nil, "QueryCloudKvByScore err")
assertEq(qRes.items[1].key, "p1", "QueryCloudKvByScore item")
assertEq(lastRequest().url, "https://gamegrowth.dirichlet.cn/v1/cloud/kv/boss?minScore=50&maxScore=100&order=desc&limit=5", "QueryCloudKvByScore url")

-- 6. Short-Code Shares: CreateCloudShare + public GetCloudShare (no userId header!) + 304
nextResponse = {
    err = nil,
    response = {
        status = 200,
        body = cjson.encode({ code = "8CNMN8GB", category = "deck", deduplicated = false, rawBytes = 20, createdAt = "2026-12-24T08:00:00.000Z" }),
        headers = {},
    },
}
local shCreateErr, shCreateRes
assert(GameAlgo.CreateCloudShare({ cards = { 1, 2, 3 } }, { category = "deck", ttlSeconds = 3600 }, function(err, res)
    shCreateErr, shCreateRes = err, res
end))
assertEq(shCreateErr, nil, "CreateCloudShare err")
assertEq(shCreateRes.code, "8CNMN8GB", "CreateCloudShare code")
assertEq(lastRequest().body.category, "deck", "CreateCloudShare category")

nextResponse = {
    err = nil,
    response = {
        status = 200,
        body = cjson.encode({ code = "8CNMN8GB", category = "deck", data = { cards = { 1, 2, 3 } }, rawBytes = 20 }),
        headers = { ETag = 'W/"cloud-share-8CNMN8GB"' },
    },
}
local shGetErr, shGetRes
assert(GameAlgo.GetCloudShare("8cnmn8gb", function(err, res) shGetErr, shGetRes = err, res end))
assertEq(shGetErr, nil, "GetCloudShare err")
assertEq(lastRequest().headers["X-GameAlgo-User-Id"], nil, "GetCloudShare does not send userId")
assertEq(shGetRes.code, "8CNMN8GB", "GetCloudShare code")

nextResponse = {
    err = "HTTP 304",
    response = { status = 304, body = "", headers = { ETag = 'W/"cloud-share-8CNMN8GB"' } },
}
local sh304Err, sh304Res
assert(GameAlgo.GetCloudShare("8CNMN8GB", function(err, res) sh304Err, sh304Res = err, res end))
assertEq(sh304Err, nil, "GetCloudShare 304 err")
assertEq(sh304Res.notModified, true, "GetCloudShare 304 notModified")

-- 7. InvokeCloudAction (L2 Rust QuickJS) with requestId / X-GameAlgo-Idempotency-Key
nextResponse = {
    err = nil,
    response = {
        status = 200,
        body = cjson.encode({ ok = true, action = "gachaDraw", bundleId = "b_1", replayed = false, data = { coins = 900 }, durationMs = 12 }),
        headers = {},
    },
}
local actErr, actRes
assert(GameAlgo.InvokeCloudAction("gachaDraw", { cost = 100 }, { requestId = "idem-lua-1", isDebug = true }, function(err, res)
    actErr, actRes = err, res
end))
assertEq(actErr, nil, "InvokeCloudAction err")
assertEq(actRes.data.coins, 900, "InvokeCloudAction data")
assertEq(lastRequest().method, "POST", "InvokeCloudAction method")
assertEq(lastRequest().url, "https://gamegrowth.dirichlet.cn/v1/cloud/actions/gachaDraw", "InvokeCloudAction url")
assertEq(lastRequest().headers["X-GameAlgo-Idempotency-Key"], "idem-lua-1", "InvokeCloudAction idempotency header")
assertEq(lastRequest().body.requestId, "idem-lua-1", "InvokeCloudAction body requestId")
assertEq(lastRequest().body.isDebug, true, "InvokeCloudAction body isDebug")

-- 8. Validation guards
local badErr = nil
assertEq(GameAlgo.MgetCloudKv("boss", {}, function(err) badErr = err end), false, "MgetCloudKv empty keys returns false")
assert(type(badErr) == "string" and badErr:find("at least one key", 1, true), "MgetCloudKv empty error")

-- 9. TapTap Maker accountUserId automatically attaches X-GameAlgo-Account-User-Id alongside legacy X-GameAlgo-User-Id
GameAlgo.Init({
    baseUrl = "https://game-algo-sdk.dictapis.cn",
    cloudBaseUrl = "https://gamegrowth.dirichlet.cn",
    gameKey = "ga_live_lua_cloud_test",
    userId = "maker_local_anon_1",
    accountUserId = "987654321",
    sessionId = "sess-cloud-2",
    experimentIntegrationVersion = 1,
    transport = transport,
    clock = function() return now end,
})

nextResponse = {
    err = nil,
    response = {
        status = 200,
        body = cjson.encode({ env = "prod", userId = "tap_maker:987654321", saves = {} }),
        headers = {},
    },
}
assert(GameAlgo.ListCloudSaves(function() end))
assertEq(lastRequest().headers["X-GameAlgo-User-Id"], "maker_local_anon_1", "ListCloudSaves retains legacy userId")
assertEq(lastRequest().headers["X-GameAlgo-Account-User-Id"], "987654321", "ListCloudSaves sends accountUserId")

nextResponse = {
    err = nil,
    response = {
        status = 200,
        body = cjson.encode({ scope = "public", slot = "main", revision = 1, rawBytes = 10, encoding = "json", updatedAt = "2026-12-28T00:00:00Z" }),
        headers = {},
    },
}
assert(GameAlgo.PutCloudSave("main", { lv = 9 }, function() end))
assertEq(lastRequest().headers["X-GameAlgo-User-Id"], "maker_local_anon_1", "PutCloudSave retains legacy userId")
assertEq(lastRequest().headers["X-GameAlgo-Account-User-Id"], "987654321", "PutCloudSave sends accountUserId")

-- Explicit userId override without accountUserId omits X-GameAlgo-Account-User-Id
nextResponse = {
    err = nil,
    response = {
        status = 200,
        body = cjson.encode({ scope = "public", slot = "main", exists = false, data = cjson.null, revision = 0 }),
        headers = {},
    },
}
assert(GameAlgo.GetCloudSave("main", { userId = "explicit_override" }, function() end))
assertEq(lastRequest().headers["X-GameAlgo-User-Id"], "explicit_override", "GetCloudSave explicit userId")
assertEq(lastRequest().headers["X-GameAlgo-Account-User-Id"], nil, "GetCloudSave explicit userId omits default accountUserId")

print("GameAlgoCloudTest PASSED")
