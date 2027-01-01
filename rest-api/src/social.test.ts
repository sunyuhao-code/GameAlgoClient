import assert from "node:assert/strict";
import test from "node:test";
import { GameAlgoRestClient } from "./client.ts";
import type { GameAlgoHttpRequest } from "./types.ts";

function fixture() {
  const calls: Array<{ action: string; body: any }> = [];
  const local = new Map<string, string>();
  let fail = false;
  const storage = {
    getItem: (key: string) => local.get(key),
    setItem: (key: string, value: string) => {
      local.set(key, value);
    },
    getItemDurably: (key: string) => local.get(key),
    setItemDurably: (key: string, value: string) => {
      if (fail && key.startsWith("gamealgo:social:")) throw new Error("quota");
      local.set(key, value);
    },
  };
  const client = new GameAlgoRestClient({
    baseUrl: "https://api.test",
    cloudBaseUrl: "https://cloud.test/prefix",
    gameKey: "sdk",
    userId: "guest",
    isDebug: true,
    storage,
    experimentIntegrationVersion: 1,
    logger: false,
    fetchImpl: async (url: string, init: GameAlgoHttpRequest = {}) => {
      if (url.endsWith("/v1/config"))
        return Response.json({ configVersion: "1", experiments: [], configFiles: [] });
      assert.match(url, /^https:\/\/cloud\.test\/prefix\/v1\/cloud\/social\/\w+\?isDebug=1$/);
      const action = new URL(url).pathname.split("/").pop()!;
      const body = JSON.parse(init.body!);
      const code = init.headers?.["X-GameAlgo-Cloud-Token"];
      assert.ok(code);
      assert.equal(body.cloudToken, undefined);
      if (action !== "profile") assert.equal(body.self, code);
      calls.push({ action, body });
      if (action === "profile") return Response.json({ code, gameId: "game", env: "test", contacts: [] });
      const message = {
        id: body.channel,
        sender: "sender",
        target: body.target || code,
        channel: body.channel,
        name: "a",
        text: "hello",
        receipt: "receipt",
        sentAt: 5,
        kind: "text",
      };
      if (action === "sync") return Response.json({ messages: [message], target: message.target, cursor: "1-0" });
      if (action === "send")
        return Response.json({
          message: { ...message, id: body.nonce, sender: code, text: body.text, kind: body.kind },
        });
      return Response.json({ ok: true });
    },
  });
  return {
    client,
    calls,
    local,
    quota: (v: boolean) => {
      fail = v;
    },
  };
}

test("Cloud Social only acknowledges durable inbox writes, deduplicates, scopes accounts and forgets rooms", async (t) => {
  const { client, calls, local, quota } = fixture();
  t.after(() => client.tracker.close());
  await assert.rejects(client.openSocial({ cloudToken: "" }));
  const a = await client.openSocial({ cloudToken: "A", name: "Alice" });
  quota(true);
  assert.equal((await a.sync("direct")).persisted, false);
  assert.equal(calls.at(-1)?.action, "sync");
  assert.equal((await a.history("direct", "sender")).length, 1);
  quota(false);
  assert.ok((await a.sync("direct")).persisted);
  assert.deepEqual(calls.at(-1), { action: "ack", body: { ids: ["direct"], self: "A" } });
  assert.equal((await a.history("direct", "sender")).length, 1);
  await a.markRead("direct", "sender");
  assert.equal((await a.history("direct", "sender"))[0].unread, false);
  await a.invite("sender", "ROOM-22");
  assert.equal(calls.at(-1)?.body.kind, "invite");
  await a.sync("room", "r1");
  assert.equal((await a.history("room", "r1")).length, 1);
  a.leaveRoom("r1");
  assert.equal((await a.history("room", "r1")).length, 0);
  assert.ok(!local.get("gamealgo:social:v1:game:test:A")!.includes('"room"'));
  const b = await client.openSocial({ cloudToken: "B" });
  assert.equal((await b.history("direct")).length, 0);
  const again = await client.openSocial({ cloudToken: "A" });
  assert.equal((await again.history("direct")).length, 2);
  a.close();
  await assert.rejects(a.sync("direct"));
  client.tracker.close();
  await assert.rejects(again.friends(), /Social session closed/);
  await assert.rejects(b.friends(), /Social session closed/);
  await assert.rejects(client.openSocial({ cloudToken: "B" }), /client is closed/);
});
