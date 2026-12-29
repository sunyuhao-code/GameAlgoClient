import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";

const root = resolve(import.meta.dirname, "..");
const run = promisify(execFile);
const pkg = JSON.parse(await readFile(join(root, "douyin/package.json"), "utf8"));
const source = await readFile(join(root, "douyin/dist/commonjs/index.js"), "utf8");
assert.doesNotMatch(source, /node:child_process|RustProcessScriptRuntime|quickjs-emscripten|new Worker\(|\b(?:eval|Function|require)\s*\(|\bimport\s*\(/,
  "The Douyin bundle must not load browser, dynamic-code or Node runtimes");
assert.deepEqual(pkg.dependencies ?? {}, {}, "The standalone Douyin package has no runtime dependencies");
assert.ok(Buffer.byteLength(source) < 260 * 1024, "The standalone adapter must remain below 260 KiB without a script runtime");

const requests = [];
const server = createServer(async (request, response) => {
  let raw = "";
  for await (const chunk of request) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  requests.push({ url: request.url, body, headers: request.headers });
  response.setHeader("content-type", "application/json");
  if (request.url.endsWith("/v1/config")) {
    response.end(JSON.stringify({ contextId: "ctx-douyin-pack", gameId: "pack-test", environment: "live", configVersion: "1", ttlSeconds: 60, configFiles: [], experiments: [
      { key: "difficulty", experimentId: "exp-pack", variant: "a", config: { difficulty: 3 } },
    ] }));
  } else if (request.url.includes("/v1/cloud/saves/main")) {
    if (request.method === "PUT") {
      response.end(JSON.stringify({ ok: true, slot: "main", revision: 1, updatedAt: "2026-12-29T00:00:00Z", sizeBytes: 18 }));
    } else if (request.method === "DELETE") {
      response.end(JSON.stringify({ ok: true, deleted: true, slot: "main" }));
    } else {
      response.end(JSON.stringify({ ok: true, exists: true, slot: "main", revision: 1, data: { level: 9 }, updatedAt: "2026-12-29T00:00:00Z" }));
    }
  } else if (request.url.includes("/v1/cloud/actions/daily_bonus")) {
    response.end(JSON.stringify({ ok: true, action: "daily_bonus", result: { gold: 50 }, durationMs: 3 }));
  } else if (request.url.includes("/v1/leaderboards/high_score/submit")) {
    response.end(JSON.stringify({ ok: true, boardKey: "high_score", sortOrder: "desc", env: "live", playerId: "dy-player", primaryPeriod: { periodType: "all_time", periodKey: "all_time", rank: 1, score: 1200, isNewBest: true }, periods: [] }));
  } else if (request.url.includes("/v1/multiplayer/credentials")) {
    response.end(JSON.stringify({ ok: true, accessToken: "mp-dy-token", controllerUrl: `http://127.0.0.1:${server.address().port}/algo_sdk`, expiresAt: Date.now() + 60_000 }));
  } else {
    response.end(JSON.stringify({ ok: true, accepted: body.events?.length ?? 1, rejected: [] }));
  }
});
await new Promise(resolveReady => server.listen(0, "127.0.0.1", resolveReady));
const values = new Map();
const hide = new Set(), show = new Set();
const nativeFetch = globalThis.fetch;
const tt = {
  request(options) {
    const controller = new AbortController();
    void nativeFetch(options.url, { method: options.method, headers: options.header, body: (options.method === "POST" || options.method === "PUT") ? JSON.stringify(options.data) : undefined, signal: controller.signal })
      .then(async result => options.success({ statusCode: result.status, data: await result.text(), header: Object.fromEntries(result.headers) }))
      .catch(error => options.fail(error));
    return { abort() { controller.abort(); } };
  },
  getStorageSync: key => values.get(key) ?? "",
  setStorageSync: (key, value) => { values.set(key, value); },
  removeStorageSync: key => { values.delete(key); },
  onHide: callback => { hide.add(callback); }, offHide: callback => { hide.delete(callback); },
  onShow: callback => { show.add(callback); }, offShow: callback => { show.delete(callback); },
  connectSocket(options) {
    socketUrls.push(options.url);
    const task = {
      send() {},
      close() { task._close?.({ code: 1000, reason: "" }); },
      onOpen(cb) { task._open = cb; queueMicrotask(() => cb({})); },
      onMessage(cb) { task._message = cb; },
      onError(cb) { task._error = cb; },
      onClose(cb) { task._close = cb; },
    };
    return task;
  },
};
const socketUrls = [];
const exports = {};
runInNewContext(source, {
  module: { exports }, exports, tt, console, setTimeout, clearTimeout, setInterval, clearInterval,
  fetch: undefined, URL: undefined, Headers: undefined, Response: undefined,
  TextEncoder: undefined, TextDecoder: undefined, WebSocket: undefined, Blob: undefined,
  crypto: undefined, Worker: undefined, WebAssembly: undefined,
  process: undefined, Buffer: undefined, require: undefined, window: undefined, document: undefined,
}, { filename: "gamepropel-douyin.js", timeout: 5000 });
let client;
const directory = await mkdtemp(join(tmpdir(), "gamealgo-douyin-pack-"));
try {
  assert.equal(exports.GAMEPROPEL_DOUYIN_SDK_VERSION, pkg.version);
  assert.equal(exports.GAMEPROPEL_DOUYIN_CAPABILITIES.multiplayer, true);
  assert.equal(exports.GAMEPROPEL_DOUYIN_CAPABILITIES.cloudBackend, true);
  assert.equal(exports.GAMEPROPEL_DOUYIN_CAPABILITIES.leaderboards, true);
  assert.equal(typeof exports.initGamePropelDouyin, "function");
  client = exports.GamePropelDouyinClient.init({ baseUrl: `http://127.0.0.1:${server.address().port}/algo_sdk`, gameKey: "ga_live_pack_test", experimentIntegrationVersion: 1, eventFlushIntervalMs: 0 });
  assert.equal(await client.waitForReady(), true);
  assert.equal(client.executor("difficulty").number("difficulty"), 3);
  client.tracker.trackLevelStart({ level_id: "关卡🙂" });
  for (const callback of hide) callback();
  await client.flush();
  const session = client.tracker.currentSessionId();
  for (const callback of show) callback();
  assert.equal(client.tracker.currentSessionId(), session);
  assert.equal(requests[0].body.platform, "douyin");
  assert.equal(requests[0].headers["x-gamealgo-key"], "ga_live_pack_test");
  assert.ok(requests.flatMap(request => request.body.events ?? []).some(event => event.payload?.level_id === "关卡🙂"));
  assert.ok(requests.flatMap(request => request.body.events ?? []).some(event => event.eventType === "session_end"));

  const saved = await client.putCloudSave("main", { level: 9 });
  assert.equal(saved.revision, 1);
  const loaded = await client.getCloudSave("main");
  assert.equal(loaded.data.level, 9);
  const deleted = await client.deleteCloudSave("main");
  assert.equal(deleted.deleted, true);
  const action = await client.invokeCloudAction("daily_bonus", { day: 1 });
  assert.equal(action.result.gold, 50);
  const score = await client.submitScore("high_score", 1200);
  assert.equal(score.primaryPeriod.rank, 1);
  const socket = exports.createMiniGameSocketFactory(tt)("wss://relay.example/ws");
  await new Promise(resolveOpen => socket.addEventListener("open", resolveOpen));
  assert.equal(socketUrls[0], "wss://relay.example/ws");
  assert.equal(typeof client.matchmaking.join, "function");
  assert.equal(typeof client.connectRoom, "function");
  assert.equal(typeof exports.connectRoom, "function");
  assert.equal(typeof exports.defineJsonRoomProtocol, "function");

  const { stdout } = await run("npm", ["pack", "./douyin", "--ignore-scripts", "--pack-destination", directory, "--json"], { cwd: root });
  const result = JSON.parse(stdout);
  const [packed] = Array.isArray(result) ? result : Object.values(result);
  assert.ok(!packed.files.some(file => /\.(?:wasm|node)$|rust-script-runtime|script-worker/.test(file.path)));
  await writeFile(join(directory, "package.json"), JSON.stringify({ private: true, type: "module", dependencies: { "@gamepropel/sdk-douyin": `file:${join(directory, packed.filename)}` } }));
  await run("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=false"], { cwd: directory });
  await writeFile(join(directory, "esm.mjs"), `import { GamePropelDouyinClient, GAMEPROPEL_DOUYIN_SDK_VERSION } from "@gamepropel/sdk-douyin"; if (typeof GamePropelDouyinClient.init !== "function" || GAMEPROPEL_DOUYIN_SDK_VERSION !== ${JSON.stringify(pkg.version)}) throw new Error("Invalid ESM package");`);
  await writeFile(join(directory, "cjs.cjs"), `const sdk = require("@gamepropel/sdk-douyin"); if (typeof sdk.GamePropelDouyinClient.init !== "function") throw new Error("Invalid CJS package");`);
  await run(process.execPath, [join(directory, "esm.mjs")]);
  await run(process.execPath, [join(directory, "cjs.cjs")]);
  await writeFile(join(directory, "types.mts"), `import { GamePropelDouyinClient, connectRoom, defineJsonRoomProtocol, type GamePropelDouyinClientOptions } from "@gamepropel/sdk-douyin"; declare const options: GamePropelDouyinClientOptions; const sdk = GamePropelDouyinClient.init(options); sdk.getForegroundTimeMs(); sdk.flush(); sdk.createAdSpace({adUnitId:"type-only"}).show("type-only"); void sdk.putCloudSave("main", { level: 1 }); void sdk.invokeCloudAction("bonus", {}); void sdk.submitScore("board", 10); const proto = defineJsonRoomProtocol({ id: "t", version: 1 }); void sdk.matchmaking.listLobbies({ queueId: "casual", protocolHash: proto.hash }); void sdk.connectRoom("wss://r", "t", proto); void connectRoom("wss://r", "t", proto);`);
  await run(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "--noEmit", "--strict", "--skipLibCheck", "--lib", "ES2022", "--target", "ES2022", "--module", "NodeNext", join(directory, "types.mts")]);
  console.log(`Douyin package passed: version=${pkg.version}, standalone CJS=${Buffer.byteLength(source)} bytes (gzip=${gzipSync(source).length}), restricted JS host, real HTTP, ESM/CJS install, and types`);
} finally {
  client?.close();
  server.closeAllConnections();
  await new Promise(resolveClosed => server.close(resolveClosed));
  await rm(directory, { recursive: true, force: true });
}
