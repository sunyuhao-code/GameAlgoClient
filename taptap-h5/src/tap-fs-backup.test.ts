import assert from "node:assert/strict";
import test from "node:test";
import { GameAlgoWebClient } from "./index.ts";
import { TapTapIdentityBackupStorage, TapTapNativeFileBackup, type TapFsHostLike } from "./tap-fs-backup.ts";
import { GameAlgoBrowserStorage } from "./browser-storage.ts";

function createFakeTapHost() {
  const files = new Map<string, string>();
  const hideCallbacks: Array<() => void> = [];
  let failWritePath: string | null = null;
  let corruptWritePath: string | null = null;

  const fs = {
    readFile({ filePath, success, fail }: any) {
      if (files.has(filePath)) {
        success?.({ data: files.get(filePath) });
      } else {
        fail?.({ errMsg: `ENOENT: ${filePath}` });
      }
    },
    writeFile({ filePath, data, success, fail }: any) {
      if (failWritePath && filePath.includes(failWritePath)) {
        fail?.({ errMsg: "ENOSPC" });
        return;
      }
      if (corruptWritePath && filePath.includes(corruptWritePath)) {
        files.set(filePath, data.slice(0, Math.floor(data.length / 2)));
        success?.();
        return;
      }
      files.set(filePath, data);
      success?.();
    },
    readFileSync(filePath: string) {
      if (!files.has(filePath)) throw new Error(`ENOENT: ${filePath}`);
      return files.get(filePath)!;
    },
    writeFileSync(filePath: string, data: string) {
      if (failWritePath && filePath.includes(failWritePath)) throw new Error("ENOSPC");
      files.set(filePath, data);
    },
  };

  const host: TapFsHostLike & { onHide: (cb: () => void) => void; offHide: (cb: () => void) => void } = {
    env: { USER_DATA_PATH: "tapfile://usr" },
    getFileSystemManager: () => fs,
    onHide: (cb) => hideCallbacks.push(cb),
    offHide: (cb) => {
      const idx = hideCallbacks.indexOf(cb);
      if (idx >= 0) hideCallbacks.splice(idx, 1);
    },
  };

  return {
    host,
    files,
    triggerHide: () => { for (const cb of [...hideCallbacks]) cb(); },
    setFailWritePath: (p: string | null) => { failWritePath = p; },
    setCorruptWritePath: (p: string | null) => { corruptWritePath = p; },
  };
}

function createFakeLocalStorage() {
  const map = new Map<string, string>();
  return {
    map,
    storage: {
      get length() { return map.size; },
      clear: () => map.clear(),
      key: (i: number) => Array.from(map.keys())[i] ?? null,
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, v); },
      removeItem: (k: string) => { map.delete(k); },
    } as Storage,
  };
}

test("TapTapNativeFileBackup rotates A/B files, verifies writes, and survives single-file corruption", async () => {
  const fakeTap = createFakeTapHost();
  const backup = new TapTapNativeFileBackup({
    namespace: "ns_test",
    slot: "main",
    host: () => fakeTap.host,
  });

  assert.equal(backup.isAvailable(), true);
  assert.equal((await backup.write('{"seq":1}')).ok, true);
  assert.equal((await backup.write('{"seq":2}')).ok, true);

  const keys = Array.from(fakeTap.files.keys()).sort();
  assert.equal(keys.length, 2);
  assert.match(keys[0], /_a\.json$/);
  assert.match(keys[1], /_b\.json$/);
  assert.equal(fakeTap.files.get(keys[0]), '{"seq":1}');
  assert.equal(fakeTap.files.get(keys[1]), '{"seq":2}');

  // Simulate mid-write corruption on next write to _a.json -> verifyAfterWrite detects mismatch
  // and does NOT advance slot past _a, while _b.json stays intact!
  fakeTap.setCorruptWritePath("_a.json");
  const bad = await backup.write('{"seq":3,"payload":"abcdef"}');
  assert.equal(bad.ok, false);
  assert.equal(bad.error, "native_fs_verify_mismatch");
  assert.equal(fakeTap.files.get(keys[1]), '{"seq":2}');

  const all = await backup.readAll();
  assert.ok(all.includes('{"seq":2}'));
});

test("TapTapIdentityBackupStorage recovers anonymous userId when WebView wipes localStorage and IndexedDB", async () => {
  const fakeTap = createFakeTapHost();
  const ls1 = createFakeLocalStorage();
  const store1 = new TapTapIdentityBackupStorage(
    new GameAlgoBrowserStorage({ indexedDB: null, localStorage: ls1.storage }),
    { namespace: "game_ns_1", host: () => fakeTap.host },
  );

  const userIdKey = "gamealgo:v1:identity:https://gamegrowth.dirichlet.cn:abc123:user-id";
  await store1.setItem(userIdKey, "anon_user_persistent_42");
  assert.equal(await store1.getItem(userIdKey), "anon_user_persistent_42");

  // Simulate TapTap full restart wiping WebView localStorage + IndexedDB completely
  const ls2 = createFakeLocalStorage();
  const store2 = new TapTapIdentityBackupStorage(
    new GameAlgoBrowserStorage({ indexedDB: null, localStorage: ls2.storage }),
    { namespace: "game_ns_1", host: () => fakeTap.host },
  );

  const recovered = await store2.getItem(userIdKey);
  assert.equal(recovered, "anon_user_persistent_42");
});

test("GameAlgoWebClient end-to-end: survives localStorage wipe + single A/B corruption via TapTap FS and hits cloud 304", async () => {
  const fakeTap = createFakeTapHost();
  const prevTap = (globalThis as any).tap;
  (globalThis as any).tap = fakeTap.host;

  let serverRev = 0;
  let serverData: unknown = null;
  let serverEtag: string | undefined;
  let get304Count = 0;
  let putCount = 0;
  const seenUserIds = new Set<string>();

  const fetchImpl = async (input: any, init: any = {}) => {
    const url = typeof input === "string" ? input : String(input);
    const method = (init.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    if (init.headers) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
    }
    if (url.includes("/v1/config")) {
      return new Response(JSON.stringify({ version: "cfg-1", experiments: [], configFiles: [] }), { status: 200 });
    }
    if (url.includes("/v1/events/batch")) {
      return new Response(JSON.stringify({ ok: true, accepted: 0, rejected: [] }), { status: 200 });
    }
    if (url.includes("/v1/cloud/saves/")) {
      if (headers["x-gamealgo-user-id"]) seenUserIds.add(headers["x-gamealgo-user-id"]);
      if (method === "GET") {
        if (serverRev > 0 && serverEtag && headers["if-none-match"] === serverEtag) {
          get304Count += 1;
          return new Response(null, { status: 304, headers: { etag: serverEtag } });
        }
        if (serverRev === 0) {
          return new Response(JSON.stringify({
            scope: "public", slot: "main", exists: false, data: null, revision: 0, deletedAt: null, updatedAt: null,
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          scope: "public", slot: "main", exists: true, data: serverData, revision: serverRev,
          rawBytes: JSON.stringify(serverData).length, encoding: "json", deletedAt: null,
          updatedAt: "2026-12-28T05:00:00.000Z",
        }), { status: 200, headers: serverEtag ? { etag: serverEtag } : {} });
      }
      if (method === "PUT") {
        putCount += 1;
        const body = JSON.parse(init.body);
        serverRev += 1;
        serverData = body.data;
        serverEtag = `W/"cloud-save-h5-v${serverRev}"`;
        return new Response(JSON.stringify({
          scope: "public", slot: "main", revision: serverRev,
          rawBytes: JSON.stringify(serverData).length, encoding: "json",
          updatedAt: "2026-12-28T05:00:00.000Z",
        }), { status: 200, headers: { etag: serverEtag } });
      }
    }
    return new Response("{}", { status: 200 });
  };

  try {
    // Session 1: anonymous user saves progress, flushes to cloud + TapTap A/B native FS
    const ls1 = createFakeLocalStorage();
    const client1 = new GameAlgoWebClient({
      baseUrl: "https://gamegrowth.dirichlet.cn",
      gameKey: "gk_taptap_h5_save_test",
      experimentIntegrationVersion: 1,
      fetchImpl: fetchImpl as any,
      browserStorage: { indexedDB: null, localStorage: ls1.storage },
      autoLifecycle: true,
    });
    const save1 = client1.createCloudSave<{ stage: number; gold: number }>("main", {
      defaultData: () => ({ stage: 1, gold: 0 }),
      nativeBackupIntervalMs: 0,
    });
    await save1.load();
    save1.set({ stage: 5, gold: 1200 });
    await save1.flush({ force: true });
    assert.equal(putCount, 1);

    // Trigger second save & flush via tap.onHide -> rotates to second A/B native file!
    save1.set({ stage: 6, gold: 1500 });
    fakeTap.triggerHide();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(putCount, 2);
    client1.close();

    // Corrupt the older of the two A/B native files AND wipe localStorage completely!
    const saveFileKeys = Array.from(fakeTap.files.keys()).filter(k => k.includes("ga_save_")).sort();
    assert.equal(saveFileKeys.length, 2);
    const parsedA = JSON.parse(fakeTap.files.get(saveFileKeys[0])!);
    const parsedB = JSON.parse(fakeTap.files.get(saveFileKeys[1])!);
    const aIsOlder = parsedA.seq !== parsedB.seq
      ? parsedA.seq < parsedB.seq
      : parsedA.lastSyncedRevision < parsedB.lastSyncedRevision;
    const olderKey = aIsOlder ? saveFileKeys[0] : saveFileKeys[1];
    fakeTap.files.set(olderKey, "{truncated-corrupt-json");

    // Session 2: brand-new empty localStorage (simulating WebView wipe after killing TapTap!)
    const ls2 = createFakeLocalStorage();
    const client2 = new GameAlgoWebClient({
      baseUrl: "https://gamegrowth.dirichlet.cn",
      gameKey: "gk_taptap_h5_save_test",
      experimentIntegrationVersion: 1,
      fetchImpl: fetchImpl as any,
      browserStorage: { indexedDB: null, localStorage: ls2.storage },
      autoLifecycle: false,
    });
    const save2 = client2.createCloudSave<{ stage: number; gold: number }>("main", {
      defaultData: () => ({ stage: 1, gold: 0 }),
    });
    const loaded2 = await save2.load();

    // Recovered exact same anonymous userId + exact latest save from TapTap native FS + hit 304 on cloud!
    assert.equal(seenUserIds.size, 1, "anonymous userId must be recovered from TapTap native FS");
    assert.equal(loaded2.source, "native_fs");
    assert.equal(loaded2.cloudStatus, "not_modified");
    assert.deepEqual(loaded2.data, { stage: 6, gold: 1500 });
    assert.equal(get304Count, 1, "cold start after localStorage wipe must still hit 304 via native FS ETag");
    client2.close();
  } finally {
    if (prevTap === undefined) delete (globalThis as any).tap;
    else (globalThis as any).tap = prevTap;
  }
});
