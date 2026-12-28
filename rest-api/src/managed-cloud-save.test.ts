import assert from "node:assert/strict";
import test from "node:test";
import { GameAlgoRestClient } from "./client.ts";
import type {
  GameAlgoFetch,
  GameAlgoStorage,
  ManagedCloudSavePayloadWarning,
} from "./types.ts";

class FakeStorage implements GameAlgoStorage {
  readonly map = new Map<string, string>();
  failSyncWrite = false;

  async getItem(key: string): Promise<string | undefined> {
    return this.map.get(key);
  }
  async setItem(key: string, value: string): Promise<void> {
    if (this.failSyncWrite) throw new Error("QuotaExceededError");
    this.map.set(key, value);
  }
  async removeItem(key: string): Promise<void> {
    this.map.delete(key);
  }
  getSyncItem(key: string): string | undefined {
    return this.map.get(key);
  }
  setSyncItem(key: string, value: string): boolean {
    if (this.failSyncWrite) return false;
    this.map.set(key, value);
    return true;
  }
}

type CapturedCall = {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
};

type FakeCloudServerState = {
  exists: boolean;
  revision: number;
  data: unknown;
  updatedAt: string | null;
  etag?: string;
  failNextGet?: { status: number; code: string; message: string };
  failNextPut?: { status: number; code: string; message: string; details?: Record<string, unknown> };
};

function createHarness(options: {
  storage?: FakeStorage;
  server?: FakeCloudServerState;
  now?: () => number;
  logs?: string[];
} = {}) {
  const storage = options.storage ?? new FakeStorage();
  const calls: CapturedCall[] = [];
  const server: FakeCloudServerState = options.server ?? {
    exists: false,
    revision: 0,
    data: null,
    updatedAt: null,
  };
  let nowMs = 1_766_900_000_000;
  const nowFn = options.now ?? (() => nowMs);
  const logs = options.logs ?? [];

  const fetchImpl: GameAlgoFetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : String(input);
    const method = (init.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    if (init.headers) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
    }
    let body: unknown = undefined;
    if (typeof init.body === "string") {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }

    if (url.includes("/v1/config")) {
      return makeJsonResp(200, { version: "cfg-1", experiments: [], configFiles: [] });
    }
    if (url.includes("/v1/events/batch")) {
      return makeJsonResp(200, { ok: true, accepted: 0, rejected: [] });
    }

    calls.push({ method, url, headers, body });

    if (url.includes("/v1/cloud/saves/")) {
      if (method === "GET") {
        if (server.failNextGet) {
          const fail = server.failNextGet;
          server.failNextGet = undefined;
          return makeJsonResp(fail.status, { error: fail.code, message: fail.message });
        }
        if (server.exists && server.etag && headers["if-none-match"] === server.etag) {
          return makeJsonResp(304, null, { etag: server.etag });
        }
        if (!server.exists) {
          return makeJsonResp(200, {
            scope: "public",
            slot: "main",
            exists: false,
            data: null,
            revision: server.revision,
            deletedAt: null,
            updatedAt: server.updatedAt,
          });
        }
        const raw = JSON.stringify(server.data);
        return makeJsonResp(200, {
          scope: "public",
          slot: "main",
          exists: true,
          data: JSON.parse(raw),
          revision: server.revision,
          rawBytes: Buffer.byteLength(raw, "utf8"),
          encoding: "json",
          deletedAt: null,
          updatedAt: server.updatedAt ?? new Date(nowFn()).toISOString(),
        }, server.etag ? { etag: server.etag } : {});
      }

      if (method === "PUT") {
        if (server.failNextPut) {
          const fail = server.failNextPut;
          server.failNextPut = undefined;
          return makeJsonResp(fail.status, {
            error: fail.code,
            message: fail.message,
            ...(fail.details ?? {}),
          });
        }
        const reqBody = body as { data: unknown; expectedRevision?: number };
        if (reqBody.expectedRevision !== undefined && reqBody.expectedRevision !== server.revision) {
          return makeJsonResp(409, {
            error: "revision_conflict",
            message: "Cloud save revision conflict",
            current: {
              revision: server.revision,
              data: server.exists ? JSON.parse(JSON.stringify(server.data)) : null,
              deletedAt: null,
              updatedAt: server.updatedAt,
            },
          });
        }
        server.exists = true;
        server.revision += 1;
        server.data = JSON.parse(JSON.stringify(reqBody.data));
        server.updatedAt = new Date(nowFn()).toISOString();
        server.etag = `W/"cloud-save-test-v${server.revision}"`;
        const raw = JSON.stringify(server.data);
        return makeJsonResp(200, {
          scope: "public",
          slot: "main",
          revision: server.revision,
          rawBytes: Buffer.byteLength(raw, "utf8"),
          encoding: "json",
          updatedAt: server.updatedAt,
        }, { etag: server.etag });
      }
    }

    throw new Error(`Unexpected request: ${method} ${url}`);
  };

  const client = new GameAlgoRestClient({
    baseUrl: "https://gamegrowth.dirichlet.cn",
    gameKey: "gk_managed_save_test",
    userId: "player_managed_1",
    experimentIntegrationVersion: 1,
    fetchImpl,
    storage,
    now: nowFn,
    logger: (msg) => logs.push(msg),
    autoStart: false,
  } as any);

  return {
    client,
    storage,
    server,
    calls,
    logs,
    advanceMs: (ms: number) => { nowMs += ms; },
  };
}

function makeJsonResp(status: number, body: unknown, headers: Record<string, string> = {}) {
  const lower = new Map<string, string>();
  for (const [k, v] of Object.entries(headers)) lower.set(k.toLowerCase(), v);
  const textBody = body === null ? "" : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => lower.get(name.toLowerCase()) ?? null },
    json: async () => (body === null ? null : JSON.parse(textBody)),
    text: async () => textBody,
  };
}

test("createCloudSave: coalesces rapid writes, uses direct PUT (0 extra GETs), skips unchanged, and hits 304 on cold restart", async () => {
  const storage = new FakeStorage();
  const server: FakeCloudServerState = { exists: false, revision: 0, data: null, updatedAt: null };
  const fx1 = createHarness({ storage, server });
  try {
    type SaveData = { level: number; coins: number; localReplay?: number[] };
    const save = fx1.client.createCloudSave<SaveData>("main", {
      defaultData: () => ({ level: 1, coins: 0 }),
      pickCloudData: ({ localReplay: _drop, ...cloud }) => cloud,
      minSyncIntervalMs: 60_000,
    });

    const loaded = await save.load();
    assert.equal(loaded.source, "empty");
    assert.equal(loaded.cloudStatus, "not_found");
    assert.equal(loaded.canAutoSyncCloud, true);
    assert.equal(fx1.calls.length, 1); // 1 initial GET

    // 50 rapid saves (like a 2.3s drive loop): 0 cloud calls until flush!
    for (let i = 1; i <= 50; i += 1) {
      const r = save.set({ level: 2, coins: i * 10, localReplay: [i, i + 1, i + 2] });
      assert.equal(r.ok, true);
      assert.equal(r.localWriteOk, true);
    }
    assert.equal(fx1.calls.length, 1, "rapid set() calls must not trigger immediate cloud requests");

    // Flush once: direct PUT with expectedRevision=0, 0 extra GETs, and localReplay stripped!
    const flush1 = await save.flush({ force: true });
    assert.equal(flush1.ok, true);
    assert.equal(flush1.revision, 1);
    assert.equal(fx1.calls.length, 2);
    assert.equal(fx1.calls[1].method, "PUT");
    assert.deepEqual((fx1.calls[1].body as any).data, { level: 2, coins: 500 });
    assert.equal((fx1.calls[1].body as any).expectedRevision, 0);

    // Changing only localReplay (stripped by pickCloudData) must skip cloud sync completely!
    const noopRes = save.set({ level: 2, coins: 500, localReplay: [999, 1000] });
    assert.equal(noopRes.skippedUnchanged, true);
    assert.equal(noopRes.cloudScheduled, false);
    const noopFlush = await save.flush({ force: true });
    assert.equal(noopFlush.skipped, true);
    assert.equal(noopFlush.reason, "unchanged");
    assert.equal(fx1.calls.length, 2); // still 2!

    // Second real change -> direct PUT with expectedRevision=1 (0 GETs!)
    save.set({ level: 3, coins: 800 });
    const flush2 = await save.flush({ force: true });
    assert.equal(flush2.ok, true);
    assert.equal(flush2.revision, 2);
    assert.equal(fx1.calls.length, 3);
    assert.equal(fx1.calls[2].method, "PUT");
    assert.equal((fx1.calls[2].body as any).expectedRevision, 1);

    const diag = save.getDiagnostics();
    assert.equal(diag.cloudFlushCount, 2);
    assert.equal(diag.cloudSkippedUnchangedCount, 2);
    assert.equal(diag.hasEtag, true);
    save.dispose();
  } finally {
    await fx1.client.tracker.close();
  }

  // Cold restart with a brand-new client sharing the same localStorage:
  // load() seeds persisted ETag and gets HTTP 304 Not Modified (0 bytes downloaded!)
  const fx2 = createHarness({ storage, server });
  try {
    const save2 = fx2.client.createCloudSave<{ level: number; coins: number }>("main", {
      defaultData: () => ({ level: 1, coins: 0 }),
    });
    const loaded2 = await save2.load();
    assert.equal(loaded2.cloudStatus, "not_modified");
    assert.equal(loaded2.source, "local");
    assert.deepEqual(loaded2.data, { level: 3, coins: 800 });
    assert.equal(loaded2.revision, 2);
    assert.equal(fx2.calls[0].method, "GET");
    assert.equal(fx2.calls[0].headers["if-none-match"], 'W/"cloud-save-test-v2"');
    assert.equal(save2.getDiagnostics().cloud304Hits, 1);
    save2.dispose();
  } finally {
    await fx2.client.tracker.close();
  }
});

test("createCloudSave: anti-empty-overwrite guard blocks cloud PUT when local is empty and cloud load fails", async () => {
  const server: FakeCloudServerState = {
    exists: true,
    revision: 7,
    data: { level: 42, coins: 99999 },
    updatedAt: "2026-12-28T00:00:00.000Z",
    etag: 'W/"cloud-save-test-v7"',
    failNextGet: { status: 503, code: "service_unavailable", message: "Temporary outage" },
  };
  const fx = createHarness({ server });
  try {
    const save = fx.client.createCloudSave<{ level: number; coins: number }>("main", {
      defaultData: () => ({ level: 1, coins: 0 }),
    });

    const loaded = await save.load();
    assert.equal(loaded.source, "empty");
    assert.equal(loaded.cloudStatus, "error");
    assert.equal(loaded.canAutoSyncCloud, false);
    assert.equal(loaded.cloudWriteBlockedReason, "unverified_cloud_state");

    // Game plays locally and tries to save/flush — MUST NOT overwrite cloud save!
    const setRes = save.set({ level: 1, coins: 50 }, { immediate: true });
    assert.equal(setRes.cloudScheduled, false);
    const flushRes = await save.flush({ force: true });
    assert.equal(flushRes.ok, false);
    assert.equal(flushRes.skipped, true);
    assert.equal(flushRes.reason, "unverified_cloud_state");

    // Only the initial failed GET occurred — 0 PUTs! Server progress is untouched!
    assert.equal(fx.calls.length, 1);
    assert.equal(server.revision, 7);
    assert.deepEqual(server.data, { level: 42, coins: 99999 });

    // Once network recovers, calling load() detects the diverged offline local edit vs cloud rev 7
    // and safely raises a conflict instead of silently discarding either side; choosing "remote" restores cloud!
    const reloaded = await save.load();
    assert.equal(reloaded.source, "conflict");
    assert.equal(reloaded.canAutoSyncCloud, false);
    assert.deepEqual(reloaded.conflict?.local, { level: 1, coins: 50 });
    assert.deepEqual(reloaded.conflict?.remote, { level: 42, coins: 99999 });
    const resolved = await save.resolveConflict("remote");
    assert.equal(resolved.ok, true);
    assert.deepEqual(save.get(), { level: 42, coins: 99999 });
    assert.equal(save.getDiagnostics().canAutoSyncCloud, true);
    save.dispose();
  } finally {
    await fx.client.tracker.close();
  }
});

test("createCloudSave: 409 conflict auto-merges with merge() or pauses safely for manual resolveConflict()", async () => {
  // Part A: with merge() -> resolves 409 using error.details.current with 0 extra GETs
  const serverA: FakeCloudServerState = {
    exists: true,
    revision: 2,
    data: { level: 5, coins: 100 },
    updatedAt: "2026-12-28T00:00:00.000Z",
    etag: 'W/"cloud-save-test-v2"',
  };
  const fxA = createHarness({ server: serverA });
  try {
    const saveA = fxA.client.createCloudSave<{ level: number; coins: number }>("main", {
      defaultData: () => ({ level: 1, coins: 0 }),
      merge: ({ local, remote }) => ({
        action: "use_merged",
        data: {
          level: Math.max(local.level, remote.level),
          coins: Math.max(local.coins, remote.coins),
        },
      }),
    });
    await saveA.load();

    // Another device advances server to rev 3 behind our back
    serverA.revision = 3;
    serverA.data = { level: 8, coins: 120 };
    serverA.etag = 'W/"cloud-save-test-v3"';

    saveA.set({ level: 6, coins: 300 });
    const flushed = await saveA.flush({ force: true });
    assert.equal(flushed.ok, true);
    assert.equal(flushed.revision, 4);
    assert.deepEqual(serverA.data, { level: 8, coins: 300 });
    assert.deepEqual(saveA.get(), { level: 8, coins: 300 });
    // Calls: [GET(load), PUT(rev 2 -> 409), PUT(rev 3 -> 200)] — zero extra GET!
    assert.deepEqual(fxA.calls.map(c => c.method), ["GET", "PUT", "PUT"]);
    saveA.dispose();
  } finally {
    await fxA.client.tracker.close();
  }

  // Part B: without merge() -> pauses in conflict state, then resolveConflict("local") resumes safely
  const serverB: FakeCloudServerState = {
    exists: true,
    revision: 2,
    data: { level: 5, coins: 100 },
    updatedAt: "2026-12-28T00:00:00.000Z",
    etag: 'W/"cloud-save-test-v2"',
  };
  const fxB = createHarness({ server: serverB });
  try {
    let notifiedConflict = false;
    const saveB = fxB.client.createCloudSave<{ level: number; coins: number }>("main", {
      defaultData: () => ({ level: 1, coins: 0 }),
      onConflict: () => { notifiedConflict = true; },
    });
    await saveB.load();

    serverB.revision = 3;
    serverB.data = { level: 9, coins: 500 };

    saveB.set({ level: 7, coins: 200 });
    const conflicted = await saveB.flush({ force: true });
    assert.equal(conflicted.ok, false);
    assert.equal(conflicted.reason, "conflict");
    assert.equal(notifiedConflict, true);
    assert.equal(saveB.getDiagnostics().syncState, "conflict");
    assert.equal(saveB.getDiagnostics().canAutoSyncCloud, false);

    // Subsequent flush is blocked until user resolves conflict
    const blocked = await saveB.flush({ force: true });
    assert.equal(blocked.skipped, true);
    assert.equal(blocked.reason, "conflict_pending");

    // User chooses remote -> adopts remote cleanly without overwriting it
    const resolved = await saveB.resolveConflict("remote");
    assert.equal(resolved.ok, true);
    assert.deepEqual(saveB.get(), { level: 9, coins: 500 });
    assert.equal(saveB.getDiagnostics().canAutoSyncCloud, true);
    saveB.dispose();
  } finally {
    await fxB.client.tracker.close();
  }
});

test("createCloudSave: emits large-payload warning naming top/nested fields and migrates older schema versions", async () => {
  const storage = new FakeStorage();
  const warnings: ManagedCloudSavePayloadWarning[] = [];
  const fx1 = createHarness({ storage });
  try {
    const saveV1 = fx1.client.createCloudSave<{ level: number; hugeReplay?: string; active?: { g: { pos: number }; log: { recent: string[] } } }>("main", {
      defaultData: () => ({ level: 1, hugeReplay: "" }),
      schemaVersion: 1,
      payloadWarnBytes: 1024,
      onPayloadWarning: (w) => warnings.push(w),
    });
    await saveV1.load();
    saveV1.set({ level: 10, hugeReplay: "x".repeat(4000) });
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].largestFields[0].field, "hugeReplay");
    assert.ok(warnings[0].payloadBytes > 4000);
    assert.ok(fx1.logs.some(l => l.includes("hugeReplay")));

    // Nested dominant field (e.g. active.log inside active) reports the 2-level path cleanly
    saveV1.set({ level: 10, active: { g: { pos: 12 }, log: { recent: Array.from({ length: 40 }, () => "f".repeat(120)) } } });
    assert.equal(warnings.length, 2);
    assert.equal(warnings[1].largestFields[0].field, "active.log");
    assert.ok(fx1.logs.some(l => l.includes("active.log")));
    saveV1.dispose();
  } finally {
    await fx1.client.tracker.close();
  }

  // Reload with schemaVersion=2 and migrate() -> preserves pre-migration backup key
  const fx2 = createHarness({ storage });
  try {
    const saveV2 = fx2.client.createCloudSave<{ level: number; migrated: boolean }>("main", {
      defaultData: () => ({ level: 1, migrated: true }),
      schemaVersion: 2,
      migrate: (old: any) => ({ level: old.level, migrated: true }),
    });
    const loaded = await saveV2.load();
    assert.deepEqual(loaded.data, { level: 10, migrated: true });
    const backupKey = Array.from(storage.map.keys()).find(k => k.includes(":pre-migration-v1"));
    assert.ok(backupKey, "pre-migration backup must be retained in local storage");
    saveV2.dispose();
  } finally {
    await fx2.client.tracker.close();
  }
});
