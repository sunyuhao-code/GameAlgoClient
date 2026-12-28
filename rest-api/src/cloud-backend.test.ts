import assert from "node:assert/strict";
import test from "node:test";
import { GameAlgoApiError, GameAlgoRestClient } from "./core-client.ts";
import type { GameAlgoHttpRequest, GameAlgoHttpResponse } from "./types.ts";

function makeResp(status: number, body: unknown, extraHeaders: Record<string, string> = {}): GameAlgoHttpResponse {
  const lowerHeaders = new Map<string, string>([["content-type", "application/json"]]);
  for (const [k, v] of Object.entries(extraHeaders)) lowerHeaders.set(k.toLowerCase(), v);
  const text = body === null ? "" : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => lowerHeaders.get(name.toLowerCase()) ?? null },
    text: async () => text,
    json: async () => {
      if (body === null) throw new SyntaxError("Empty body");
      return body;
    },
  };
}

function createHarness(options: { cloudBaseUrl?: string; isDebug?: boolean } = {}) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: Record<string, unknown> }> = [];
  const queue: GameAlgoHttpResponse[] = [];
  const client = new GameAlgoRestClient({
    baseUrl: "https://gamegrowth.dirichlet.cn",
    ...(options.cloudBaseUrl ? { cloudBaseUrl: options.cloudBaseUrl } : {}),
    gameKey: "ga_live_cloud_rest_test",
    userId: "player_1",
    isDebug: options.isDebug,
    experimentIntegrationVersion: 1,
    fetchImpl: async (url: string, init?: GameAlgoHttpRequest) => {
      if (url.includes("/v1/config")) {
        return makeResp(200, { configVersion: "cfg-1", contextId: "ctx-1", experiments: [], configFiles: [] });
      }
      calls.push({
        url,
        method: init?.method ?? "GET",
        headers: init?.headers ?? {},
        body: init?.body ? JSON.parse(init.body) : undefined,
      });
      const next = queue.shift();
      if (!next) throw new Error(`Unexpected fetch: ${init?.method ?? "GET"} ${url}`);
      return next;
    },
  });
  return { client, calls, queue };
}

test("Cloud Storage L1: saves list/get/ETag-304/put/CAS-update/delete and cache invalidation", async () => {
  const { client, calls, queue } = createHarness();
  try {
    // 1. listCloudSaves
    queue.push(makeResp(200, {
      env: "prod",
      userId: "player_1",
      saves: [
        {
          gameId: "g1", env: "prod", userId: "player_1", scope: "public", slot: "main",
          revision: 1, encoding: "json", rawBytes: 24, deletedAt: null, updatedAt: "2026-12-24T08:00:00.000Z",
        },
      ],
    }));
    const listed = await client.listCloudSaves({ scope: "public" });
    assert.equal(listed.saves.length, 1);
    assert.equal(calls[0].url, "https://gamegrowth.dirichlet.cn/v1/cloud/saves?scope=public");
    assert.equal(calls[0].headers["X-GameAlgo-User-Id"], "player_1");

    // 2. getCloudSave stores weak ETag & returns notModified=false
    queue.push(makeResp(200, {
      scope: "public",
      slot: "main",
      exists: true,
      data: { coins: 100, bag: ["sword"] },
      revision: 1,
      rawBytes: 30,
      encoding: "json",
      deletedAt: null,
      updatedAt: "2026-12-24T08:00:00.000Z",
    }, { ETag: 'W/"cloud-save-abc-v1"' }));
    const read1 = await client.getCloudSave<{ coins: number; bag: string[] }>("main");
    assert.equal(read1.exists, true);
    assert.equal(read1.etag, 'W/"cloud-save-abc-v1"');
    assert.equal(read1.notModified, false);
    assert.equal(read1.data.coins, 100);
    // Mutating returned object must NOT corrupt cached ETag copy.
    read1.data.bag.push("poisoned");

    // 3. Second getCloudSave sends If-None-Match and transparently returns cloned cached copy on 304
    queue.push(makeResp(304, null, { ETag: 'W/"cloud-save-abc-v1"' }));
    const read2 = await client.getCloudSave<{ coins: number; bag: string[] }>("main");
    assert.equal(calls[2].headers["If-None-Match"], 'W/"cloud-save-abc-v1"');
    assert.equal(read2.exists, true);
    assert.equal(read2.notModified, true);
    assert.deepEqual(read2.data.bag, ["sword"]);

    // 4. putCloudSave invalidates ETag cache and sends expectedRevision
    queue.push(makeResp(200, {
      scope: "public", slot: "main", revision: 2, rawBytes: 32, encoding: "json", updatedAt: "2026-12-24T08:01:00.000Z",
    }));
    const written = await client.putCloudSave("main", { coins: 150 }, { expectedRevision: 1 });
    assert.equal(written.revision, 2);
    assert.equal(calls[3].method, "PUT");
    assert.deepEqual(calls[3].body, { data: { coins: 150 }, userId: "player_1", expectedRevision: 1 });

    // Next getCloudSave must NOT send stale If-None-Match
    queue.push(makeResp(200, {
      scope: "public", slot: "main", exists: true, data: { coins: 150 }, revision: 2,
      rawBytes: 15, encoding: "json", deletedAt: null, updatedAt: "2026-12-24T08:01:00.000Z",
    }, { ETag: 'W/"cloud-save-abc-v2"' }));
    await client.getCloudSave("main");
    assert.equal(calls[4].headers["If-None-Match"], undefined);

    // 5. updateCloudSave uses cached revision/data optimistically (0 extra GETs!) and resolves 409 using error.details.current
    queue.push(makeResp(409, {
      error: "revision_conflict",
      message: "Save revision conflict",
      current: { revision: 3, data: { coins: 200 }, deletedAt: null, updatedAt: "2026-12-24T08:01:30.000Z" },
    }));
    queue.push(makeResp(200, {
      scope: "public", slot: "main", revision: 4, rawBytes: 15, encoding: "json", updatedAt: "2026-12-24T08:02:00.000Z",
    }, { ETag: 'W/"cloud-save-abc-v4"' }));
    const seenRevs: number[] = [];
    const updated = await client.updateCloudSave<{ coins: number }>("main", (cur, meta) => {
      seenRevs.push(meta.revision);
      return { coins: (cur?.coins ?? 0) + 50 };
    });
    assert.deepEqual(seenRevs, [2, 3]);
    assert.equal(updated.revision, 4);
    assert.equal(updated.etag, 'W/"cloud-save-abc-v4"');
    assert.equal(calls[5].method, "PUT");
    assert.deepEqual(calls[5].body, { data: { coins: 200 }, userId: "player_1", expectedRevision: 2 });
    assert.equal(calls[6].method, "PUT");
    assert.deepEqual(calls[6].body, { data: { coins: 250 }, userId: "player_1", expectedRevision: 3 });

    // PUT with ETag populates cache so immediate GET sends If-None-Match and hits 304!
    queue.push(makeResp(304, null, { ETag: 'W/"cloud-save-abc-v4"' }));
    const readAfterPut = await client.getCloudSave<{ coins: number }>("main");
    assert.equal(readAfterPut.exists, true);
    assert.equal(readAfterPut.notModified, true);
    assert.deepEqual(readAfterPut.data, { coins: 250 });
    assert.equal(calls[7].headers["If-None-Match"], 'W/"cloud-save-abc-v4"');

    // 6. deleteCloudSave sends DELETE with expectedRevision
    queue.push(makeResp(200, {
      deleted: true, scope: "public", slot: "main", revision: 5, deletedAt: "2026-12-24T08:03:00.000Z",
    }));
    const deleted = await client.deleteCloudSave("main", { expectedRevision: 4 });
    assert.equal(deleted.deleted, true);
    assert.equal(deleted.revision, 5);
    assert.equal(calls[8].method, "DELETE");
    assert.equal(calls[8].url, "https://gamegrowth.dirichlet.cn/v1/cloud/saves/main?expectedRevision=4");
  } finally {
    await client.tracker.close();
  }
});

test("Cloud Storage L1: Shared KV (get/304, mget, queryByScore) & Short-Code Shares", async () => {
  const { client, calls, queue } = createHarness({ cloudBaseUrl: "https://cloud.example.test/algo_sdk" });
  try {
    queue.push(makeResp(200, {
      namespace: "market", key: "item_1", data: { price: 50 }, revision: 1,
      score: 50, expiresAt: null, updatedAt: "2026-12-24T08:00:00.000Z",
    }, { ETag: 'W/"cloud-kv-v1-2026-12-24T08:00:00.000Z"' }));
    const kv1 = await client.getCloudKv<{ price: number }>("market", "item_1", { isDebug: true });
    assert.equal(kv1.data.price, 50);
    assert.equal(calls[0].url, "https://cloud.example.test/algo_sdk/v1/cloud/kv/market/item_1?isDebug=true");

    queue.push(makeResp(304, null, { ETag: 'W/"cloud-kv-v1-2026-12-24T08:00:00.000Z"' }));
    const kv2 = await client.getCloudKv<{ price: number }>("market", "item_1", { isDebug: true });
    assert.equal(kv2.notModified, true);
    assert.equal(kv2.data.price, 50);

    queue.push(makeResp(200, { namespace: "market", items: [{ namespace: "market", key: "a", data: 1, revision: 1, score: null, expiresAt: null, updatedAt: "2026-12-24T08:00:00.000Z" }] }));
    const batch = await client.mgetCloudKv("market", ["a", "b"]);
    assert.equal(batch.items.length, 1);
    assert.equal(calls[2].url, "https://cloud.example.test/algo_sdk/v1/cloud/kv/market?keys=a%2Cb");

    queue.push(makeResp(200, { namespace: "market", items: [{ key: "k2", data: { n: 2 }, score: 200, revision: 1, expiresAt: null, updatedAt: "2026-12-24T08:00:00.000Z" }] }));
    const queried = await client.queryCloudKvByScore("market", { minScore: 100, maxScore: 300, order: "desc", limit: 10 });
    assert.equal(queried.items[0].key, "k2");
    assert.equal(calls[3].url, "https://cloud.example.test/algo_sdk/v1/cloud/kv/market?minScore=100&maxScore=300&order=desc&limit=10");

    queue.push(makeResp(200, {
      code: "8CNMN8GB", category: "blueprint", deduplicated: false, rawBytes: 42,
      expiresAt: "2027-01-23T08:00:00.000Z", createdAt: "2026-12-24T08:00:00.000Z",
    }));
    const created = await client.createCloudShare({ blocks: [1, 2, 3] }, { category: "blueprint", ttlSeconds: 86400 });
    assert.equal(created.code, "8CNMN8GB");
    assert.deepEqual(calls[4].body, { data: { blocks: [1, 2, 3] }, userId: "player_1", category: "blueprint", ttlSeconds: 86400 });

    queue.push(makeResp(200, {
      code: "8CNMN8GB", category: "blueprint", data: { blocks: [1, 2, 3] }, rawBytes: 42,
      expiresAt: "2027-01-23T08:00:00.000Z", createdAt: "2026-12-24T08:00:00.000Z",
    }, { ETag: 'W/"cloud-share-8CNMN8GB"' }));
    const shared1 = await client.getCloudShare<{ blocks: number[] }>("8cnmn8gb");
    assert.equal(shared1.data.blocks.length, 3);
    assert.equal(calls[5].headers["X-GameAlgo-User-Id"], undefined);

    queue.push(makeResp(304, null, { ETag: 'W/"cloud-share-8CNMN8GB"' }));
    const shared2 = await client.getCloudShare<{ blocks: number[] }>("8CNMN8GB");
    assert.equal(shared2.notModified, true);
    assert.equal(calls[6].headers["If-None-Match"], 'W/"cloud-share-8CNMN8GB"');
  } finally {
    await client.tracker.close();
  }
});

test("Cloud Actions L2: invoke, idempotency 409 action_in_progress retry, business errors, and 429 retryAfterMs", async () => {
  const { client, calls, queue } = createHarness();
  try {
    // 1. Concurrent 409 action_in_progress automatically retries and returns replayed result
    queue.push(makeResp(409, { error: "action_in_progress", message: "Request is currently executing" }));
    queue.push(makeResp(200, {
      ok: true, action: "gachaDraw", bundleId: "b_1", replayed: true, data: { coins: 900, prize: "SSR" }, durationMs: 4,
    }));
    const res = await client.invokeCloudAction<{ coins: number; prize: string }>(
      "gachaDraw",
      { cost: 100 },
      { requestId: "req-123", isDebug: true },
    );
    assert.equal(res.replayed, true);
    assert.equal(res.data.prize, "SSR");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].headers["X-GameAlgo-Idempotency-Key"], "req-123");
    assert.deepEqual(calls[0].body, { userId: "player_1", input: { cost: 100 }, requestId: "req-123", isDebug: true });

    // 2. Custom business error preserves status, code, and details
    queue.push(makeResp(409, { error: "SOLD_OUT", message: "Out of stock" }));
    await assert.rejects(
      () => client.invokeCloudAction("flashSaleBuy", { item: "sword" }),
      (err: unknown) => err instanceof GameAlgoApiError && err.status === 409 && err.code === "SOLD_OUT" && err.message === "Out of stock",
    );

    // 3. Rate-limit 429 extracts retryAfterMs from JSON details when Retry-After header is absent
    queue.push(makeResp(429, {
      error: "rate_limited",
      message: "Game-level cloud action rate limit exceeded",
      details: { scope: "game", limit: 6000, windowMs: 60000, retryAfterMs: 12345 },
    }));
    await assert.rejects(
      () => client.invokeCloudAction("ping"),
      (err: unknown) => err instanceof GameAlgoApiError && err.status === 429 && err.code === "rate_limited" && err.retryAfterMs === 12345,
    );

    // 4. Client-side validation guards
    await assert.rejects(() => client.mgetCloudKv("ns", []), /at least one key/);
    await assert.rejects(() => client.mgetCloudKv("ns", Array.from({ length: 21 }, (_, i) => `k${i}`)), /at most 20/);
  } finally {
    await client.tracker.close();
  }
});

test("Cloud Backend methods reject cleanly after client.tracker.close()", async () => {
  const { client } = createHarness();
  await client.tracker.close();
  await assert.rejects(
    () => client.getCloudSave("main"),
    (err: unknown) => err instanceof GameAlgoApiError && err.code === "client_closed",
  );
  await assert.rejects(
    () => client.invokeCloudAction("ping"),
    (err: unknown) => err instanceof GameAlgoApiError && err.code === "client_closed",
  );
});
