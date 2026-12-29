import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";

const root = resolve(import.meta.dirname, "..");
const run = promisify(execFile);
const pkg = JSON.parse(await readFile(join(root, "cocos/package.json"), "utf8"));
const esmSource = await readFile(join(root, "cocos/dist/index.js"), "utf8");
const cjsSource = await readFile(join(root, "cocos/dist/commonjs/index.js"), "utf8");

for (const [label, source] of [["ESM", esmSource], ["CJS", cjsSource]]) {
  assert.doesNotMatch(
    source,
    /node:child_process|RustProcessScriptRuntime|quickjs-emscripten|new Worker\(|\b(?:eval|Function)\s*\(/,
    `The Cocos ${label} bundle must not load Node, Worker, or dynamic-eval runtimes`,
  );
  assert.doesNotMatch(
    source,
    /(?:^|[\n;])\s*import\b[^;\n]*\bfrom\s+["']cc["']|\brequire\(\s*["']cc["']\s*\)/,
    `The Cocos ${label} bundle must not have a hard compile-time import on Cocos virtual module "cc"`,
  );
}
assert.deepEqual(pkg.dependencies ?? {}, {}, "The standalone Cocos package has no runtime dependencies");
assert.ok(Buffer.byteLength(esmSource) < 512 * 1024, "The Cocos ESM bundle must remain compact (< 512 KiB)");

const requests = [];
const server = createServer(async (request, response) => {
  let raw = "";
  for await (const chunk of request) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  requests.push({ url: request.url, method: request.method, body, headers: request.headers });
  response.setHeader("content-type", "application/json");
  if (request.url?.endsWith("/v1/config")) {
    response.end(JSON.stringify({
      contextId: "ctx-cocos-pack",
      gameId: "cocos-pack-test",
      environment: "live",
      configVersion: "1",
      ttlSeconds: 60,
      configFiles: [],
      experiments: [{ key: "difficulty", experimentId: "exp-cocos", variant: "hard", config: { speed: 1.25 } }],
    }));
    return;
  }
  response.end(JSON.stringify({ ok: true, accepted: body.events?.length ?? 1, rejected: [] }));
});
await new Promise((resolveReady) => server.listen(0, "127.0.0.1", resolveReady));

const directory = await mkdtemp(join(tmpdir(), "gamealgo-cocos-pack-"));
try {
  const { stdout } = await run(
    "npm",
    ["pack", "./cocos", "--ignore-scripts", "--pack-destination", directory, "--json"],
    { cwd: root },
  );
  const result = JSON.parse(stdout);
  const [packed] = Array.isArray(result) ? result : Object.values(result);
  assert.ok(packed.files.some((file) => file.path === "native/android/com/gamepropel/cocos/GamePropelCocosBridge.java"));
  assert.ok(packed.files.some((file) => file.path === "native/ios/GamePropelCocosBridge.swift"));
  assert.ok(packed.files.some((file) => file.path === "native/ios/GamePropelCocosBridgeObjC.mm"));
  assert.ok(!packed.files.some((file) => /\.(?:wasm|node)$|rust-script-runtime|script-worker/.test(file.path)));

  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: { "@gamepropel/sdk-cocos": `file:${join(directory, packed.filename)}` },
    }),
  );
  await run("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=false"], { cwd: directory });

  const port = server.address().port;
  await writeFile(
    join(directory, "esm.mjs"),
    `import assert from "node:assert/strict";
import { GamePropelCocosClient, GAMEPROPEL_COCOS_SDK_VERSION, connectRoom, defineJsonRoomProtocol } from "@gamepropel/sdk-cocos";
assert.equal(GAMEPROPEL_COCOS_SDK_VERSION, ${JSON.stringify(pkg.version)});
assert.equal(typeof connectRoom, "function");
assert.equal(typeof defineJsonRoomProtocol, "function");
const sdk = GamePropelCocosClient.init({
  target: "web",
  baseUrl: "http://127.0.0.1:${port}",
  gameKey: "ga_live_cocos_pack",
  experimentIntegrationVersion: 1,
  eventFlushIntervalMs: 0,
  cocos: { version: "3.8.5" },
});
assert.equal(await sdk.waitForReady(3000), true);
assert.equal(sdk.executor("difficulty").number("speed"), 1.25);
sdk.tracker.trackLevelStart({ level_id: "lv1" });
await sdk.flush();
sdk.close();
`,
  );
  await writeFile(
    join(directory, "cjs.cjs"),
    `const sdk = require("@gamepropel/sdk-cocos");
if (typeof sdk.GamePropelCocosClient?.init !== "function" || typeof sdk.connectRoom !== "function") {
  throw new Error("Invalid CJS package exports");
}
`,
  );
  await writeFile(
    join(directory, "types.mts"),
    `import {
  GamePropelCocosClient,
  connectRoom,
  defineJsonRoomProtocol,
  type GamePropelCocosClientOptions,
} from "@gamepropel/sdk-cocos";
declare const options: GamePropelCocosClientOptions;
const sdk = GamePropelCocosClient.init(options);
void sdk.waitForReady();
sdk.executor("exp").number("value", 1);
sdk.trackCurrencyGain("gold", 10, "gameplay", 100);
void sdk.getCloudSave("main");
void sdk.submitScore("daily_high", 100);
const proto = defineJsonRoomProtocol({ id: "demo", version: 1 });
void sdk.multiplayer.listLobbies({ queueId: "casual_1v1", protocolHash: proto.hash });
void sdk.multiplayer.join({ queueId: "casual_1v1", protocolHash: proto.hash, region: "cn" });
void connectRoom("wss://example.com/room", "ticket", proto);
sdk.close();
`,
  );

  await run(process.execPath, [join(directory, "esm.mjs")]);
  await run(process.execPath, [join(directory, "cjs.cjs")]);
  await run(
    process.execPath,
    [
      join(root, "node_modules/typescript/bin/tsc"),
      "--noEmit",
      "--strict",
      "--skipLibCheck",
      "--lib",
      "ES2022,DOM",
      "--target",
      "ES2022",
      "--module",
      "NodeNext",
      join(directory, "types.mts"),
    ],
  );

  const configReq = requests.find((r) => r.url?.endsWith("/v1/config"));
  assert.ok(configReq, "expected real /v1/config request");
  assert.equal(configReq.body.device?.runtime, "cocos");
  assert.equal(configReq.body.device?.cocosVersion, "3.8.5");

  console.log(
    `Cocos package passed: version=${pkg.version}, ESM=${Buffer.byteLength(esmSource)} bytes (gzip=${gzipSync(esmSource).length}), CJS=${Buffer.byteLength(cjsSource)} bytes, native bridges bundled, ESM/CJS install & strict types OK`,
  );
} finally {
  server.closeAllConnections();
  await new Promise((resolveClosed) => server.close(resolveClosed));
  await rm(directory, { recursive: true, force: true });
}
