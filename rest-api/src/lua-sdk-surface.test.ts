import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";

const luaRootUrl = new URL("../../lua/", import.meta.url);
const gameAlgoUrl = new URL("GameAlgo.lua", luaRootUrl);
const readmeUrl = new URL("README.md", luaRootUrl);

test("Maker SDK does not expose multiplayer", async () => {
  const [gameAlgo, readme, files] = await Promise.all([
    readFile(gameAlgoUrl, "utf8"),
    readFile(readmeUrl, "utf8"),
    readdir(luaRootUrl),
  ]);

  const versionMatch = gameAlgo.match(/local SDK_VERSION = "(\d+\.\d+\.\d+-lua)"/);
  assert.ok(versionMatch, "GameAlgo.lua must declare a semver SDK_VERSION ending in -lua");
  assert.ok(
    readme.includes(`当前仓库源码版本：\`${versionMatch[1]}\``),
    `lua/README.md must match GameAlgo.lua SDK_VERSION (${versionMatch[1]})`,
  );
  assert.match(gameAlgo, /DEFAULT_BASE_URL = "https:\/\/game-algo-sdk\.dictapis\.cn"/);
  assert.doesNotMatch(gameAlgo, /Multiplayer|multiplayer|Matchmaking|ConnectRoom/);
  assert.doesNotMatch(readme, /GameAlgo\.(?:Matchmaking|ConnectRoom|DefineMultiplayerProtocol)/);
  assert.match(readme, /Maker \/ Lua SDK 不提供匹配、Lobby、房间连接或实时状态同步/);
  assert.equal(files.includes("Multiplayer.lua"), false);
  assert.equal(files.includes("MultiplayerProtocol.lua"), false);
  assert.equal(files.includes("MultiplayerWire.lua"), false);
});
