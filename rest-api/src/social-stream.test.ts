import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { SocialClient, type SocialProfile } from "./social.ts";

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
  const previous = globalThis.WebSocket;
  const sockets: Socket[] = [];
  let revision = 1,
    protocol = 2,
    durable = true,
    failNext = "";
  const calls: Array<{ action: string; body: any }> = [];
  const commands: Array<{ op: string; id: string; cursor?: string; ticket?: string }> = [];
  const disk = new Map<string, string>();
  const profile: SocialProfile = {
    code: "me",
    gameId: "game",
    env: "prod",
    name: "player",
    muteUntil: 0,
    friendsVersion: revision,
    contacts: [],
    policy: {
      enabled: true,
      direct: true,
      room: true,
      world: true,
      lineSize: 500,
      maxFriends: 100,
      perMinute: 30,
    },
  };
  class Socket {
    readyState = 0;
    onopen?: () => void;
    onclose?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor() {
      sockets.push(this);
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
    }
    send(frame: string) {
      commands.push(JSON.parse(frame));
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
    reply(frame: object) {
      this.onmessage?.({ data: JSON.stringify(frame) });
    }
    page(id: string, page: object = {}) {
      this.reply({
        id,
        op: "page",
        page: { messages: [], target: "me", friendsVersion: revision, cursor: "", ...page },
      });
    }
  }
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const client = new SocialClient(
    profile,
    async <T>(action: string, body: Record<string, unknown>) => {
      calls.push({ action, body });
      if (failNext === action) {
        failNext = "";
        throw Object.assign(new Error("throttled"), { status: 429 });
      }
      if (action === "watch") return { protocol, ticket: "ticket-" + calls.length, target: body.target || "me" } as T;
      if (action === "friends") return { ...profile, friendsVersion: revision } as T;
      if (action === "sync")
        return { messages: [], target: body.target || "me", cursor: body.cursor, friendsVersion: revision } as T;
      return { ok: true } as T;
    },
    "https://cloud.test/v1/cloud/social/stream",
    {
      getItem: (k) => disk.get(k),
      setItem: () => {},
      getItemDurably: (k) => disk.get(k),
      setItemDurably(k, value) {
        if (!durable) throw Error("disk full");
        disk.set(k, value);
      },
    },
    () => {},
  );
  t.after(() => {
    client.close();
    globalThis.WebSocket = previous;
  });
  return {
    client,
    calls,
    sockets,
    commands,
    change: () => revision++,
    throttle: (action: string) => {
      failNext = action;
    },
    legacy: () => {
      protocol = 1;
    },
    quota: (fail: boolean) => {
      durable = !fail;
    },
  };
}

test("one idle hour renews in place, collapses duplicate watchers and skips unchanged rosters", async (t) => {
  const { client, sockets, commands, calls, change } = fixture(t);
  let seen = 0;
  const first = client.watch("direct", undefined, () => seen++);
  const last = client.watch("direct", undefined, () => seen++);
  const ws = sockets[0];
  ws.open();
  await settle();
  assert.equal(commands.length, 1);
  const id = commands[0].id;
  ws.reply({ id, op: "ready" });
  ws.page(id);
  await settle();
  assert.equal(seen, 2);
  first();
  let processed = 1;
  for (let step = 1; step < 360; step++) {
    t.mock.timers.tick(10000);
    await settle();
    for (const cmd of commands.slice(processed)) {
      if (cmd.op === "sub") ws.reply({ id, op: "ready" });
      if (cmd.op === "sync") ws.page(id);
      processed++;
    }
    await settle();
  }
  assert.equal(sockets.length, 1);
  assert.equal(calls.filter((c) => c.action === "watch").length, 12);
  assert.equal(commands.filter((c) => c.op === "sync").length, 59);
  assert.ok(calls.every((c) => c.action === "watch"));
  change();
  ws.page(id);
  ws.page(id);
  await settle();
  assert.equal(calls.filter((c) => c.action === "friends").length, 1);
  assert.equal(client.profile.friendsVersion, 2);
  last();
  assert.equal(ws.readyState, 3);
  t.mock.timers.tick(600000);
  assert.equal(sockets.length, 1);
});

test("pushed DM only ACKs on durable save; leaving a room cancels just its subscription", async (t) => {
  const { client, sockets, commands, calls, quota } = fixture(t);
  const stop = client.watch("direct", undefined, () => {});
  let room = 0;
  client.watch("room", "party", () => room++);
  const ws = sockets[0];
  ws.open();
  await settle();
  const [direct, party] = commands;
  ws.reply({ op: "ready", id: direct.id });
  ws.reply({ op: "ready", id: party.id });
  const messages = [{ id: "one", channel: "direct", sender: "them", target: "me", text: "hey" }];
  quota(true);
  ws.page(direct.id, { messages });
  await settle();
  assert.ok(!calls.some((c) => c.action === "ack"));
  quota(false);
  ws.page(direct.id, { messages });
  await settle();
  assert.deepEqual(calls.at(-1)?.body.ids, ["one"]);
  assert.equal((await client.history("direct")).length, 1);
  client.leaveRoom("party");
  assert.deepEqual(commands.at(-1), { op: "unsub", id: party.id });
  ws.page(party.id, { messages, target: "party" });
  await settle();
  assert.equal(room, 0);
  assert.equal(ws.readyState, 1);
  stop();
});

test("a reconnect restores the last processed cursor, ignores stale frames and cancels retries", async (t) => {
  const { client, sockets, calls, commands } = fixture(t);
  const stop = client.watch("world", undefined, () => {});
  const ws = sockets[0];
  ws.open();
  await settle();
  const id = commands[0].id;
  ws.reply({ op: "ready", id });
  ws.page(id, { target: "3", cursor: "123-456" });
  await settle();
  ws.close();
  ws.page(id, { target: "7", cursor: "stale" });
  await settle();
  assert.equal(calls.at(-1)?.body.cursor, "123-456");
  t.mock.timers.tick(7500);
  sockets[1].open();
  await settle();
  assert.equal(commands.at(-1)?.cursor, "123-456");
  assert.equal(calls.at(-1)?.body.target, "3");
  stop();
  t.mock.timers.tick(600000);
  assert.equal(sockets.length, 2);
});

test("throttling a second ticket leaves existing subscriptions on the same socket", async (t) => {
  const { client, sockets, commands, calls, throttle } = fixture(t);
  client.watch("direct", undefined, () => {});
  const ws = sockets[0];
  ws.open();
  await settle();
  const id = commands[0].id;
  ws.reply({ op: "ready", id });
  ws.page(id);
  await settle();
  throttle("watch");
  const errors: unknown[] = [];
  client.watch(
    "room",
    "party",
    () => {},
    (e) => errors.push(e),
  );
  await settle();
  assert.equal(errors.length, 1);
  assert.equal(ws.readyState, 1);
  t.mock.timers.tick(15000);
  await settle();
  assert.equal(calls.at(-1)?.action, "sync");
  assert.equal(calls.at(-1)?.body.target, "party");
  t.mock.timers.tick(45000);
  await settle();
  assert.equal(sockets.length, 1);
  assert.equal(commands.filter((c) => c.op === "sub").length, 2);
  assert.equal(calls.filter((c) => c.action === "watch" && c.body.channel === "direct").length, 1);
});

test("a throttled roster refresh never swallows an acknowledged DM and retries next sync", async (t) => {
  const { client, sockets, commands, calls, throttle, change } = fixture(t);
  const seen: string[] = [];
  client.watch("direct", undefined, (page) => seen.push(...page.messages.map((m) => m.id)));
  const ws = sockets[0];
  ws.open();
  await settle();
  const id = commands[0].id;
  ws.reply({ op: "ready", id });
  throttle("friends");
  change();
  ws.page(id, { messages: [{ id: "one", channel: "direct", sender: "them", target: "me", text: "hey" }] });
  await settle();
  assert.deepEqual(seen, ["one"]);
  assert.equal(client.profile.friendsVersion, 1);
  assert.equal(calls.filter((c) => c.action === "ack").length, 1);
  ws.page(id);
  await settle();
  assert.equal(client.profile.friendsVersion, 2);
});

test("an expired ticket retries only its own feed once, never a login failure", async (t) => {
  const { client, sockets, commands, calls } = fixture(t);
  const errors: unknown[] = [];
  client.watch(
    "direct",
    undefined,
    () => {},
    (e) => errors.push(e),
  );
  client.watch(
    "room",
    "party",
    () => {},
    (e) => errors.push(e),
  );
  const ws = sockets[0];
  ws.open();
  await settle();
  const [dm, party] = commands;
  ws.reply({ id: dm.id, op: "ready" });
  ws.page(dm.id);
  const stale = { id: party.id, op: "error", status: 401, reason: "ticket" };
  ws.reply(stale);
  await settle();
  assert.equal(errors.length, 0);
  assert.equal(commands.length, 3);
  assert.equal(commands[2].id, party.id);
  assert.equal(calls.at(-1)?.body.target, "party");
  ws.reply(stale);
  await settle();
  assert.equal(errors.length, 1);
  assert.equal(calls.length, 3);
  assert.equal(ws.readyState, 1);
  ws.reply({ op: "error", id: dm.id, status: 401 });
  await settle();
  assert.equal(errors.length, 2);
  assert.equal(calls.length, 3);
  assert.equal(ws.readyState, 3);
});

test("slow recovery does not disconnect at 15s or restart the presence timeout on its 30s tick", async (t) => {
  const { client, sockets, commands } = fixture(t);
  client.watchPresence(["friend"], () => {});
  client.watch("direct", undefined, () => {});
  const ws = sockets[0];
  ws.open();
  await settle();
  const [presence, dm] = commands;
  for (const cmd of commands) ws.reply({ op: "ready", id: cmd.id });
  t.mock.timers.tick(24000);
  assert.equal(ws.readyState, 1);
  ws.page(dm.id);
  t.mock.timers.tick(7000);
  assert.equal(commands.filter((c) => c.id === presence.id && c.op === "sync").length, 0);
  assert.equal(ws.readyState, 1);
  t.mock.timers.tick(4001);
  assert.equal(ws.readyState, 3, "a truly silent socket still times out");
});

function fourFeeds(client: SocialClient) {
  const ignore = () => {};
  client.watch("direct", undefined, ignore);
  client.watchPresence(["friend"], ignore);
  client.watch("room", "party", ignore);
  client.watch("world", "1", ignore);
}

test("a retained renewal keeps receiving pages and retries its ticket just once before reissuing", async (t) => {
  const { client, sockets, commands, calls } = fixture(t);
  const seen: string[] = [];
  client.watch("world", "1", page => seen.push(page.cursor));
  const ws = sockets[0];
  ws.open();
  await settle();
  const { id } = commands[0];
  ws.reply({ op: "ready", id });
  ws.page(id, { target: "1", cursor: "1-0" });
  await settle();
  t.mock.timers.tick(300000);
  await settle();
  const renewal = commands.at(-1)!;
  assert.equal(renewal.op, "sub");
  const transient = { op: "error", id, status: 503, retained: true, retryAfter: 10 };
  ws.reply(transient);
  ws.page(id, { target: "1", cursor: "2-0" });
  await settle();
  assert.deepEqual(seen, ["1-0", "2-0"]);
  t.mock.timers.tick(9999);
  await settle();
  assert.equal(commands.at(-1), renewal);
  t.mock.timers.tick(1002);
  await settle();
  assert.deepEqual(commands.at(-1), { ...renewal, cursor: "2-0" });
  assert.equal(calls.filter(c => c.action === "watch").length, 2);
  ws.reply(transient);
  t.mock.timers.tick(11001);
  await settle();
  assert.equal(calls.filter(c => c.action === "watch").length, 3);
  assert.notEqual(commands.at(-1)?.ticket, renewal.ticket);
  ws.reply({ op: "ready", id });
  assert.equal(ws.readyState, 1);
  assert.equal(sockets.length, 1);
  assert.ok(commands.every(c => c.op !== "unsub"));
});

test("four 503s retain independent retryAfter deadlines across a shared reconnect", async (t) => {
  const { client, sockets, commands, calls } = fixture(t);
  fourFeeds(client);
  const first = sockets[0];
  first.open();
  await settle();
  const ids = commands.map((c) => c.id);
  for (const id of ids) first.reply({ op: "ready", id });
  for (const [i, id] of ids.entries()) first.reply({ op: "error", id, status: 503, retryAfter: 20 + i * 5 });
  assert.equal(first.readyState, 3);
  t.mock.timers.tick(19999);
  await settle();
  assert.equal(sockets.length, 1);
  assert.equal(calls.length, 4, "no early tickets, fallback pulls or roster refreshes");
  t.mock.timers.tick(1002);
  const second = sockets[1];
  second.open();
  await settle();
  const watches = () => calls.filter((c) => c.action === "watch");
  for (const [i, id] of ids.entries()) {
    if (i) {
      t.mock.timers.tick(5000);
      await settle();
    }
    assert.equal(watches().length, 5 + i);
    assert.equal(commands.at(-1)?.id, id);
    second.reply({ id, op: "ready" });
    second.page(id);
    await settle();
  }
  assert.equal(sockets.length, 2);
});

test("repeated four-feed reconnects never attempt more than 12 tickets in a minute", async (t) => {
  const { client, sockets, commands, calls } = fixture(t);
  fourFeeds(client);
  const watches = () => calls.filter((c) => c.action === "watch").length;
  for (let i = 0; i < 3; i++) {
    const ws = sockets[i];
    ws.open();
    await settle();
    assert.equal(watches(), 4 * (i + 1));
    for (const { id } of commands.slice(-4)) {
      ws.reply({ id, op: "ready" });
      ws.page(id);
    }
    await settle();
    ws.close();
    t.mock.timers.tick(8000);
    await settle();
  }
  t.mock.timers.tick(36000);
  assert.equal(sockets.length, 3, "do not open an idle socket while out of tickets");
  assert.equal(watches(), 12);
  t.mock.timers.tick(1001);
  sockets[3].open();
  await settle();
  assert.equal(watches(), 16);
  client.close();
  t.mock.timers.tick(100000);
  assert.equal(watches(), 16);
});

test("older HTTP servers fall back without retrying an unsupported socket protocol", async (t) => {
  const { client, sockets, calls, legacy } = fixture(t);
  legacy();
  const stop = client.watch("direct", undefined, () => {});
  sockets[0].open();
  await settle();
  t.mock.timers.tick(15000);
  await settle();
  assert.equal(calls.filter((c) => c.action === "sync").length, 2);
  assert.equal(sockets.length, 1);
  stop();
});
