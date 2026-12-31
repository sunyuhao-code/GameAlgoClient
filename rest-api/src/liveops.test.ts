import assert from "node:assert/strict";
import test from "node:test";
import { GameAlgoRestClient } from "./core-client.ts";
import type { GameAlgoHttpRequest } from "./types.ts";

function setup() {
  const calls: Array<{ url: string; headers: Record<string, string>; body?: string; method?: string }> = [];
  const responses: Response[] = [];
  const sessions: Array<[string, string]> = [];
  class Client extends GameAlgoRestClient {
    override async resolveCloudAuthContext() {
      const [cacheIdentity, token] = sessions.shift() ?? ["", ""];
      const headers: Record<string, string> = {};
      if (token) headers["X-GameAlgo-Cloud-Token"] = token;
      return { cacheIdentity, headers };
    }
  }
  const client = new Client({
    baseUrl: "https://game.test/prefix", cloudBaseUrl: "https://cloud.test",
    gameKey: "ga_live_test", userId: "not-a-credential", experimentIntegrationVersion: 1,
    appVersion: "1.0+test", logger: false,
    fetchImpl: async (url: string, init: GameAlgoHttpRequest = {}) => {
      if (url.endsWith("/v1/config")) return Response.json({ configVersion: "1", experiments: [], configFiles: [] });
      calls.push({ url, method: init.method, headers: init.headers ?? {}, body: init.body });
      return responses.shift() ?? Response.json({ ok: true });
    },
  });
  return { client, calls, responses, sessions };
}

test("Live Ops routes: token only in player headers, encoded path, base URL and error handling", async (t) => {
  const { client, calls, responses } = setup();
  t.after(() => client.tracker.close());
  const auth = { cloudToken: "test-session" };
  await client.getLiveOpsState({ platform: "A & B", publicOnly: true, ...auth });
  await client.getLiveOpsState(auth);
  await client.syncLiveOpsPlayer({ nickname: "QA", metadata: { level: 2 } }, auth);
  await client.listLiveOpsMail(auth);
  await client.claimLiveOpsMail("a/b ?#", auth);
  await client.redeemLiveOpsCode("gift", auth);
  await client.submitLiveOpsFeedback({ content: "good" }, auth);
  await client.recordLiveOpsLedger({ currencyKey: "coins", delta: -1 }, auth);
  await client.reportLiveOpsCrash({ signature: "qa", build: "2" });
  assert.deepEqual(calls.map((x) => x.url), [
    "state?platform=A%20%26%20B&clientBuild=1.0%2Btest", "state?platform=maker&clientBuild=1.0%2Btest",
    "players/sync", "mail", "mail/a%2Fb%20%3F%23/claim", "redeem", "feedback", "ledger", "crashes",
  ].map((x) => "https://game.test/prefix/v1/liveops/" + x));
  for (const [i, call] of calls.entries()) {
    assert.equal(call.headers["X-GameAlgo-Key"], "ga_live_test");
    assert.equal(call.headers["X-GameAlgo-Cloud-Token"], i === 0 || i === 8 ? undefined : auth.cloudToken);
    assert.equal(call.headers["X-GameAlgo-Server-Key"], undefined);
    assert.equal(call.method, [0, 1, 3].includes(i) ? "GET" : "POST");
    assert.doesNotMatch(call.url + (call.body ?? ""), /test-session|not-a-credential/);
  }
  assert.equal(calls[4].body, "{}");
  assert.deepEqual(JSON.parse(calls[5].body!), { code: "gift" });
  await assert.rejects(client.listLiveOpsMail(), { status: 401 });
  await assert.rejects(client.claimLiveOpsMail("..", auth), /mailId/);
  await assert.rejects(client.recordLiveOpsLedger({ currencyKey: "x", delta: Infinity }, auth), /finite/);
  await assert.rejects(client.getLiveOpsState({ signal: AbortSignal.abort() }), { code: "request_aborted" });
  assert.equal(calls.length, 9);
  for (const status of [401, 403, 409, 429, 500]) {
    responses.push(Response.json({ error: "unauthorized" }, { status }));
    await assert.rejects(client.redeemLiveOpsCode("a", auth), { status });
  }
  assert.equal(calls.length, 14, "never retry a caller-supplied token or ambiguous write");
  client.tracker.close();
  await assert.rejects(client.getLiveOpsState(), { code: "client_closed" });
});

test("only refresh a rejected platform session once, and never replay across players", async (t) => {
  const { client, calls, responses, sessions } = setup();
  t.after(() => client.tracker.close());
  const expired = () => Response.json({ error: "unauthorized" }, { status: 401 });
  sessions.push(["A", "old"], ["A", "new"]);
  await assert.rejects(client.redeemLiveOpsCode("gift", { cloudToken: " " }), { status: 401 });
  assert.equal(calls.length, 0);
  assert.equal(sessions.length, 2);
  responses.push(expired());
  await client.listLiveOpsMail();
  assert.deepEqual(calls.map((c) => c.headers["X-GameAlgo-Cloud-Token"]), ["old", "new"]);
  sessions.push(["A", "old"], ["B", "other"]);
  responses.push(expired());
  await assert.rejects(client.redeemLiveOpsCode("gift"), { status: 401 });
  assert.equal(calls.length, 3);
  sessions.push(["A", "old"], ["A", "new"]);
  responses.push(expired(), expired());
  await assert.rejects(client.claimLiveOpsMail("test"), { status: 401 });
  assert.equal(calls.length, 5);
});
