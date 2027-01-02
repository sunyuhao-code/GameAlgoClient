import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import "./check-web-package.mjs";

const run = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const directory = await mkdtemp(join(tmpdir(), "gamealgo-h5-packages-"));
try {
  const dependencies = {};
  for (const name of ["taptap-h5", "web"]) {
    const { stdout } = await run("npm", ["pack", `./${name}`, "--ignore-scripts", "--json", "--pack-destination", directory], { cwd: root });
    const result = JSON.parse(stdout);
    // npm 12 keys JSON results by package name; npm 11 returns an array.
    const [packed] = Array.isArray(result) ? result : Object.values(result);
    dependencies[packed.name] = `file:${join(directory, packed.filename)}`;
    if (name === "taptap-h5") {
      assert.ok(packed.files.every(({ path }) => !/\.(?:wasm|node)$|quickjs|script-worker|script-runtime|rust-script-runtime/.test(path)),
        "The TapTap H5 package must not contain WASM or QuickJS worker runtime files");
    }
    if (name === "web") {
      assert.ok(packed.unpackedSize < 16 * 1024, "The compatibility package must not contain a second SDK runtime");
      assert.ok(packed.files.every(({ path }) => !path.startsWith("dist/")));
    }
  }
  await writeFile(join(directory, "package.json"), JSON.stringify({ private: true, type: "module", dependencies }));
  // npm ci can cache dependency tarballs without caching the registry metadata
  // needed to resolve this isolated package's semver dependencies on a new runner.
  await run("npm", ["install", "--prefer-offline", "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=false"], { cwd: directory });
  await writeFile(join(directory, "smoke.mjs"), `
import assert from "node:assert/strict";
import * as current from "@gamepropel/sdk-taptap-h5";
import * as legacy from "@gamealgo/web";
import { createPerformanceMonitor } from "@gamepropel/sdk-taptap-h5/performance";
const optional = createPerformanceMonitor({ sessionId: "package-test", buildId: "package-test" });
assert.equal(optional.status().enabled, false);
assert.equal(optional.pendingEvents().length, 0);
await optional.dispose();
assert.deepEqual(Object.keys(current), Object.keys(legacy));
for (const key of Object.keys(current)) assert.equal(current[key], legacy[key], key);
assert.equal(current.GameAlgoTapTapH5Client, legacy.GameAlgoWebClient);
assert.equal(current.GamePropelTapTapH5Client, legacy.GameAlgoWebClient);
assert.equal("createAdSpace" in current.GamePropelTapTapH5Client.prototype, false);
assert.equal("showRewardVideoAd" in current.GamePropelTapTapH5Client.prototype, false);
const storageValues = new Map();
const requests = [];
let offline = true;
const options = {
  baseUrl: "https://gamealgo.test",
  gameKey: "ga_live_package_test",
  experimentIntegrationVersion: 1,
  autoLifecycle: false,
  eventFlushIntervalMs: 0,
  storage: {
    getItem: key => storageValues.get(key),
    setItem: (key, value) => { storageValues.set(key, value); },
    removeItem: key => { storageValues.delete(key); },
  },
  fetchImpl: async (input, init) => {
    if (String(input).endsWith("/v1/cloud/ranked/match?matchId=room-1")) {
      assert.equal(init.method, "GET");
      assert.equal(init.headers["X-GameAlgo-Cloud-Token"], "player-token");
      return Response.json({ matchId: "room-1", status: "settled", roster: [{ partyIndex: 0 }, { partyIndex: null }] });
    }
    const body = JSON.parse(String(init?.body));
    requests.push({ url: String(input), body });
    if (String(input).endsWith("/v1/cloud/social/profile")) {
      assert.equal(init.headers["X-GameAlgo-Cloud-Token"], "player-token");
      return Response.json({ code: "player", gameId: "package-test", env: "test", contacts: [] });
    }
    if (offline && String(input).endsWith("/v1/events/batch")) return new Response("offline", { status: 503 });
    return Response.json(String(input).endsWith("/v1/config")
      ? { contextId: "ctx-package-test", gameId: "package-test", environment: "live", configVersion: "1", ttlSeconds: 60, experiments: [], configFiles: [] }
      : { ok: true, accepted: body.events?.length ?? 1 });
  },
};
let first;
let second;
try {
  first = legacy.GameAlgoWebClient.init(options);
  assert.equal(await first.waitForReady(), true);
  const identity = await first.userIdentity();
  assert.equal(first.tracker.trackLevelStart({ levelId: "pending-before-package-migration" }), true);
  await first.flush().catch(() => undefined);
  const social = await first.openSocial({ cloudToken: "player-token" });
  assert.equal(social.profile.code, "player");
  const record = await first.ranked.getMatch("room-1", { cloudToken: "player-token" });
  assert.deepEqual(record.roster.map(player => player.partyIndex), [0, null]);
  first.close();
  await assert.rejects(social.friends(), /Social session closed/);
  offline = false;
  requests.length = 0;
  second = current.GamePropelTapTapH5Client.init(options);
  assert.equal(await second.waitForReady(), true);
  assert.equal((await second.userIdentity()).userId, identity.userId, "Changing packages preserves stored identity");
  assert.equal(second.tracker.trackLevelStart({ levelId: "level-package-test" }), true);
  await second.flush();
  assert.ok(requests.some(request => request.body.events?.some(event => event.eventType === "level_start")));
  assert.ok(requests.some(request => request.body.events?.some(event => event.payload?.levelId === "pending-before-package-migration")), "Changing packages restores pending events");
  assert.ok(requests.filter(request => request.url.endsWith("/v1/config")).every(request => request.body.platform === "web"));
} finally {
  first?.close();
  second?.close();
}
`);
  await run(process.execPath, [join(directory, "smoke.mjs")], { cwd: directory });
  await writeFile(join(directory, "types.mts"), `
import { GamePropelTapTapH5Client, type GamePropelTapTapH5ClientOptions } from "@gamepropel/sdk-taptap-h5";
import { GameAlgoWebClient, type GameAlgoWebClientOptions } from "@gamealgo/web";
import { createPerformanceMonitor, type PerformanceSink } from "@gamepropel/sdk-taptap-h5/performance";
const sink: PerformanceSink = event => event.type === "_sdk_perf_window" ? "accepted" : "drop";
createPerformanceMonitor({ sessionId: "types", buildId: "types", sink }).dispose();
declare const options: GamePropelTapTapH5ClientOptions;
const oldOptions: GameAlgoWebClientOptions = options;
const current: GamePropelTapTapH5Client = GameAlgoWebClient.init(oldOptions);
const legacy: GameAlgoWebClient = GamePropelTapTapH5Client.init(options);
current.trackAdOffer("gap_0123456789abcdef0123456789abcdef");
current.trackRewardAdClose("gap_0123456789abcdef0123456789abcdef", { isEnded: true, trackId: "type-check-only" });
current.trackAdFail("gap_0123456789abcdef0123456789abcdef", { errCode: 1004, errMsg: "no ad" });
legacy.getForegroundTimeMs();
const partyOptions = { protocolHash: "p1", useCloudToken: true, profile: { role: "support" } };
const solo = current.matchmaking.join({ queueId: "mixed", ...partyOptions });
const leader = legacy.matchmaking.createLobby({ queueId: "mixed", ...partyOptions });
const member = current.matchmaking.joinLobby({ roomCode: "AB123", ...partyOptions });
const match: import("@gamepropel/sdk-taptap-h5").RankedMatch = await legacy.ranked.getMatch("room-1");
const groups: Array<number | null | undefined> = match.roster?.map(p => p.partyIndex) ?? [];
const page = await current.ranked.listMyMatches({ mode: "ranked", ladderId: "arena", seasonId: "s1" });
const historyGroups = page.items.map(record => record.roster?.map(p => p.partyIndex));
const social: import("@gamepropel/sdk-taptap-h5").SocialClient = await legacy.openSocial({ cloudToken: "player" });
const stop = social.watch("world", undefined, page => { page.messages.map(message => message.text); });
stop();
social.close();
`);
  // Compile the walkthrough against the tarball that developers install.
  const guide = await readFile(join(root, "examples/ranked.md"), "utf8");
  const example = guide.match(/^```ts\r?\n([\s\S]*?)^```/m);
  assert.ok(example, "Missing TapTap H5 ranked walkthrough code");
  await writeFile(join(directory, "ranked.mts"), example[1]);
  await run(process.execPath, [
    join(root, "node_modules/typescript/bin/tsc"),
    "--noEmit", "--strict", "--skipLibCheck", "--target", "ES2022", "--module", "NodeNext",
    join(directory, "types.mts"), join(directory, "ranked.mts"),
  ], { cwd: directory });
  const canonical = JSON.parse(await readFile(join(directory, "node_modules/@gamepropel/sdk-taptap-h5/package.json"), "utf8"));
  console.log(`TapTap H5 tarball compatibility passed: version=${canonical.version}, both package entries, identity, pending-event recovery, wire platform, and TypeScript exports`);
} finally {
  await rm(directory, { recursive: true, force: true });
}
