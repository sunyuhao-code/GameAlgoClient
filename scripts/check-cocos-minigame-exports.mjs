import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";

const root = resolve(import.meta.dirname, "..");

// --- Minimal zero-dependency RFC 6455 WebSocket server for real WS frame tests ---
function encodeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function attachWsUpgrade(server, onConnection) {
  const sockets = new Set();
  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n"
      + "Upgrade: websocket\r\n"
      + "Connection: Upgrade\r\n"
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    let buffer = Buffer.alloc(0);
    const conn = {
      url: req.url ?? "/",
      sendText(text) {
        if (!socket.destroyed) socket.write(encodeWsFrame(0x1, Buffer.from(text, "utf8")));
      },
      sendBinary(bytes) {
        if (!socket.destroyed) socket.write(encodeWsFrame(0x2, Buffer.from(bytes)));
      },
      close(code = 1000) {
        if (!socket.destroyed) {
          const buf = Buffer.alloc(2);
          buf.writeUInt16BE(code, 0);
          socket.write(encodeWsFrame(0x8, buf));
          socket.end();
        }
      },
      onMessage: null,
    };
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 0x0f;
        const masked = (buffer[1] & 0x80) !== 0;
        let payloadLen = buffer[1] & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          payloadLen = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buffer.length < offset + maskLen + payloadLen) return;
        const mask = masked ? buffer.subarray(offset, offset + 4) : null;
        const payload = Buffer.from(buffer.subarray(offset + maskLen, offset + maskLen + payloadLen));
        if (mask) {
          for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
        }
        buffer = buffer.subarray(offset + maskLen + payloadLen);
        if (opcode === 0x8) {
          conn.close(1000);
          return;
        }
        if (opcode === 0x9) {
          socket.write(encodeWsFrame(0xa, payload));
          continue;
        }
        if (opcode === 0x1) conn.onMessage?.(payload.toString("utf8"), false);
        else if (opcode === 0x2) conn.onMessage?.(new Uint8Array(payload), true);
      }
    });
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));
    onConnection(conn);
  });
  return () => {
    for (const s of sockets) s.destroy();
  };
}

// --- Real local mock server (HTTP + real WebSocket Match Controller + Relay) ---
async function startExportTestServer() {
  const requests = [];
  const saves = new Map();
  const scores = new Map();
  let port = 0;

  const server = createServer(async (req, res) => {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-headers", "*");
    res.setHeader("access-control-allow-methods", "GET,POST,PUT,DELETE,OPTIONS");
    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }

    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body = {};
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = { raw };
      }
    }
    const url = req.url ?? "/";
    requests.push({ method: req.method, url, headers: req.headers, body });
    res.setHeader("content-type", "application/json");

    if (url.endsWith("/v1/config")) {
      res.end(JSON.stringify({
        contextId: "ctx-export-test",
        gameId: "game-cocos-export",
        environment: "live",
        configVersion: "3",
        ttlSeconds: 60,
        configFiles: [],
        experiments: [
          { key: "difficulty", experimentId: "exp-export", variant: "fast", config: { speed: 1.75 } },
        ],
      }));
      return;
    }

    if (url.includes("/v1/cloud/auth/taptap-session")) {
      res.end(JSON.stringify({
        configured: true,
        cloudToken: "tap-cloud-jwt-test",
        accountUserId: "tap_union_export_01",
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      }));
      return;
    }

    if (url.includes("/v1/cloud/saves/")) {
      const slot = decodeURIComponent(url.split("/v1/cloud/saves/")[1].split("?")[0]);
      const key = `${req.headers["x-gamealgo-key"]}:${slot}`;
      if (req.method === "PUT") {
        const rev = (saves.get(key)?.revision ?? 0) + 1;
        saves.set(key, { revision: rev, data: body.data });
        res.end(JSON.stringify({
          ok: true,
          slot,
          revision: rev,
          updatedAt: new Date().toISOString(),
          sizeBytes: JSON.stringify(body.data ?? null).length,
        }));
        return;
      }
      if (req.method === "DELETE") {
        const rev = (saves.get(key)?.revision ?? 0) + 1;
        saves.delete(key);
        res.end(JSON.stringify({ ok: true, deleted: true, revision: rev, deletedAt: new Date().toISOString() }));
        return;
      }
      if (req.method === "GET") {
        const existing = saves.get(key);
        if (!existing) {
          res.end(JSON.stringify({ exists: false, revision: 0, data: null, deletedAt: null, updatedAt: null }));
          return;
        }
        res.end(JSON.stringify({
          exists: true,
          slot,
          revision: existing.revision,
          data: existing.data,
          deletedAt: null,
          updatedAt: new Date().toISOString(),
        }));
        return;
      }
    }

    if (url.includes("/v1/leaderboards/")) {
      const rest = url.split("/v1/leaderboards/")[1];
      const boardKey = decodeURIComponent(rest.split("/")[0].split("?")[0]);
      if (rest.includes("/submit") && req.method === "POST") {
        const score = Number(body.score ?? 0);
        scores.set(boardKey, score);
        res.end(JSON.stringify({
          ok: true,
          boardKey,
          periods: [{ period: "all_time", periodKey: "all_time", updated: true, score, rank: 1 }],
        }));
        return;
      }
      res.end(JSON.stringify({
        boardKey,
        period: "all_time",
        periodKey: "all_time",
        sortOrder: "desc",
        total: scores.has(boardKey) ? 1 : 0,
        entries: scores.has(boardKey)
          ? [{ rank: 1, userId: "u-export", score: scores.get(boardKey), updatedAt: new Date().toISOString() }]
          : [],
      }));
      return;
    }

    if (url.endsWith("/v1/multiplayer/access-token")) {
      res.end(JSON.stringify({
        accessToken: "mp-export-token",
        controllerUrl: `ws://127.0.0.1:${port}/match`,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      }));
      return;
    }

    if (url.includes("/match/lobbies")) {
      res.end(JSON.stringify({
        items: [{
          lobbyId: "lob-export-1",
          queueId: "casual_1v1",
          protocolHash: "h",
          memberCount: 1,
          maxPlayers: 2,
          visibility: "public",
          metadata: { title: "Cocos房间" },
          createdAt: new Date().toISOString(),
        }],
      }));
      return;
    }

    res.end(JSON.stringify({ ok: true, accepted: Array.isArray(body.events) ? body.events.length : 1, rejected: [] }));
  });

  const closeWs = attachWsUpgrade(server, (conn) => {
    conn.onMessage = (msg, isBinary) => {
      if (conn.url.startsWith("/match") && !isBinary) {
        const data = JSON.parse(msg);
        if (data.type === "join") {
          conn.sendText(JSON.stringify({
            type: "matched",
            roomId: "room-cocos-export-1",
            seat: 0,
            hostSeat: 0,
            relayId: "test-relay",
            relayUrl: `ws://127.0.0.1:${port}/room`,
            ticket: "ticket-export-1",
            protocolHash: data.protocolHash,
          }));
        }
        return;
      }
      if (conn.url.startsWith("/room")) {
        if (!isBinary) {
          const data = JSON.parse(msg);
          if (data.type === "join") {
            conn.sendText(JSON.stringify({
              type: "welcome",
              roomId: "room-cocos-export-1",
              seat: 0,
              hostSeat: 0,
              hostEpoch: 1,
              phase: "active",
              sessionToken: "sess-export-1",
              roster: [{ seat: 0, userId: "u-0", connected: true, canHost: true }],
            }));
          } else if (data.type === "heartbeat") {
            conn.sendText(JSON.stringify({ type: "heartbeat_ack", sentAt: data.sentAt }));
          }
          return;
        }
        // Echo binary GA1 frame back so client decodes sharedState with pure-JS UTF-8!
        conn.sendBinary(msg);
      }
    };
  });

  await new Promise((resolveReady) => server.listen(0, "127.0.0.1", resolveReady));
  port = server.address().port;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      closeWs();
      server.closeAllConnections();
      await new Promise((resolveClosed) => server.close(resolveClosed));
    },
  };
}

// --- Real WebSocket-backed wx.connectSocket / tt.connectSocket bridge for Node VM ---
function createMiniGameHostBridge(nativeFetch, nativeWebSocket, kind) {
  const storage = new Map();
  const hide = new Set();
  const show = new Set();
  const adCloseListeners = new Set();

  const host = {
    request(options) {
      const controller = new AbortController();
      const bodyStr = options.method === "POST" || options.method === "PUT"
        ? (typeof options.data === "string" ? options.data : JSON.stringify(options.data ?? {}))
        : undefined;
      void nativeFetch(options.url, {
        method: options.method ?? "GET",
        headers: options.header,
        body: bodyStr,
        signal: controller.signal,
      })
        .then(async (result) => {
          options.success?.({
            statusCode: result.status,
            data: await result.text(),
            header: Object.fromEntries(result.headers),
          });
        })
        .catch((error) => options.fail?.(error));
      return { abort: () => controller.abort() };
    },
    getStorageSync: (key) => storage.get(key) ?? "",
    setStorageSync: (key, value) => { storage.set(key, value); },
    removeStorageSync: (key) => { storage.delete(key); },
    onHide: (cb) => { hide.add(cb); },
    offHide: (cb) => { hide.delete(cb); },
    onShow: (cb) => { show.add(cb); },
    offShow: (cb) => { show.delete(cb); },
    onNetworkStatusChange: () => undefined,
    offNetworkStatusChange: () => undefined,
    createRewardedVideoAd: () => ({
      load: () => Promise.resolve(),
      show: () => {
        queueMicrotask(() => {
          for (const cb of [...adCloseListeners]) cb({ isEnded: true });
        });
        return Promise.resolve();
      },
      onLoad: () => undefined,
      offLoad: () => undefined,
      onError: () => undefined,
      offError: () => undefined,
      onClose: (cb) => { adCloseListeners.add(cb); },
      offClose: (cb) => { adCloseListeners.delete(cb); },
      destroy: () => undefined,
    }),
    connectSocket({ url }) {
      const ws = new nativeWebSocket(url);
      ws.binaryType = "arraybuffer";
      const handlers = { open: [], message: [], error: [], close: [] };
      ws.addEventListener("open", (e) => handlers.open.forEach((fn) => fn(e)));
      ws.addEventListener("message", (e) => handlers.message.forEach((fn) => fn({ data: e.data })));
      ws.addEventListener("error", (e) => handlers.error.forEach((fn) => fn(e)));
      ws.addEventListener("close", (e) => handlers.close.forEach((fn) => fn({ code: e.code, reason: e.reason })));
      return {
        send({ data }) { ws.send(data); },
        close({ code, reason } = {}) { ws.close(code ?? 1000, reason ?? ""); },
        onOpen(fn) { handlers.open.push(fn); },
        onMessage(fn) { handlers.message.push(fn); },
        onError(fn) { handlers.error.push(fn); },
        onClose(fn) { handlers.close.push(fn); },
      };
    },
    ...(kind === "wechat"
      ? {
        login: ({ success }) => success?.({ code: "wx-code-export-1" }),
        getDeviceInfo: () => ({ platform: "ios", system: "iOS 17.5", model: "iPhone 15" }),
      }
      : {
        getSystemInfoSync: () => ({ platform: "android", system: "Android 14", model: "Pixel 8" }),
      }),
  };
  return { host, hide, show, storage };
}

async function runStrictMiniGameSandboxTest(server, cjsSource, kind) {
  const { host, hide, show } = createMiniGameHostBridge(globalThis.fetch, globalThis.WebSocket, kind);
  const exportsObj = {};
  const ccPlatform = kind === "wechat" ? "WECHAT_GAME" : "BYTEDANCE_MINI_GAME";

  // Strict zero-browser / zero-Node mini-game sandbox!
  runInNewContext(
    cjsSource,
    {
      module: { exports: exportsObj },
      exports: exportsObj,
      [kind === "wechat" ? "wx" : "tt"]: host,
      cc: { sys: { platform: ccPlatform, osVersion: "17.5" }, ENGINE_VERSION: "3.8.5" },
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      queueMicrotask,
      // Explicitly strip ALL browser & Node globals that mini-games lack:
      fetch: undefined,
      URL: undefined,
      URLSearchParams: undefined,
      Headers: undefined,
      Response: undefined,
      Request: undefined,
      TextEncoder: undefined,
      TextDecoder: undefined,
      crypto: undefined,
      WebSocket: undefined,
      window: undefined,
      document: undefined,
      localStorage: undefined,
      indexedDB: undefined,
      navigator: undefined,
      process: undefined,
      Buffer: undefined,
      require: undefined,
      Worker: undefined,
      WebAssembly: undefined,
    },
    { filename: `cocos-${kind}-export.js`, timeout: 10_000 },
  );

  const { GamePropelCocosClient, connectRoom, defineJsonRoomProtocol } = exportsObj;
  assert.equal(typeof GamePropelCocosClient?.init, "function", `${kind}: CJS exports GamePropelCocosClient.init`);

  const sdk = GamePropelCocosClient.init({
    baseUrl: server.baseUrl,
    gameKey: `ga_live_cocos_${kind}_export`,
    experimentIntegrationVersion: 1,
    eventFlushIntervalMs: 0,
  });

  try {
    assert.equal(sdk.target, kind, `${kind}: auto-detected target from cc.sys.platform`);
    assert.equal(await sdk.waitForReady(5_000), true, `${kind}: waitForReady succeeded`);
    assert.equal(sdk.executor("difficulty").number("speed"), 1.75, `${kind}: experiment value read`);

    // Telemetry + Unicode + hide/show lifecycle
    sdk.tracker.trackLevelStart({ level_id: `关卡🎮_${kind}` });
    sdk.trackCurrencyGain("gold", 88, "gameplay", 188);
    for (const cb of hide) cb();
    await sdk.flush();
    for (const cb of show) cb();

    // Rewarded Video Ad
    let rewarded = false;
    const adSpace = sdk.createAdSpace({ adUnitId: `adunit-${kind}-1` });
    await adSpace.show("revive_btn", {
      onClose: (result) => { rewarded = result?.isEnded === true; },
    });
    assert.equal(rewarded, true, `${kind}: rewarded video ad completed`);

    // L1 Cloud Save (PUT + GET + DELETE)
    const putRes = await sdk.putCloudSave("main", { hero: "勇者⚔️", gold: 188 });
    assert.equal(putRes.revision, 1, `${kind}: cloud save PUT revision`);
    const getRes = await sdk.getCloudSave("main");
    assert.equal(getRes.exists, true, `${kind}: cloud save GET exists`);
    assert.deepEqual(JSON.parse(JSON.stringify(getRes.data)), { hero: "勇者⚔️", gold: 188 }, `${kind}: cloud save Unicode round-trip`);
    const delRes = await sdk.deleteCloudSave("main");
    assert.equal(delRes.deleted, true, `${kind}: cloud save DELETE succeeded`);

    // Leaderboards
    await sdk.submitScore(`board_${kind}`, 2026);
    const board = await sdk.getLeaderboard(`board_${kind}`);
    assert.equal(board.entries[0]?.score, 2026, `${kind}: leaderboard round-trip`);

    // Multiplayer (listLobbies + join + connectRoom over wx.connectSocket / tt.connectSocket with NO global WebSocket/URL/TextEncoder/TextDecoder!)
    const protocol = defineJsonRoomProtocol({ id: "cocos_export_v1", version: 1 });
    const lobbies = await sdk.multiplayer.listLobbies({ queueId: "casual_1v1", protocolHash: protocol.hash });
    assert.equal(lobbies.items.length, 1, `${kind}: listLobbies via mini-game transport`);
    assert.equal(lobbies.items[0].metadata.title, "Cocos房间");

    const match = await sdk.multiplayer.join({ queueId: "casual_1v1", protocolHash: protocol.hash, region: "cn" }).waitForMatched();
    assert.equal(match.roomId, "room-cocos-export-1", `${kind}: matchmake over mini-game SocketTask`);

    const room = await connectRoom(match.relayUrl, match.ticket, protocol);
    try {
      const receivedState = await new Promise((resolveState, rejectState) => {
        const timer = setTimeout(() => rejectState(new Error(`${kind}: room state echo timeout`)), 3_000);
        room.onState(({ sharedState }) => {
          clearTimeout(timer);
          resolveState(sharedState);
        });
        room.publishState({ sharedState: { player: "玩家A🔥", score: 42 } });
      });
      assert.deepEqual(JSON.parse(JSON.stringify(receivedState)), { player: "玩家A🔥", score: 42 }, `${kind}: binary GA1 UTF-8 room state round-trip without TextEncoder/TextDecoder`);
    } finally {
      room.disconnect({ reconnect: false, skipLeaveMessage: true });
    }

    const cfgReq = server.requests.find((r) => r.url.endsWith("/v1/config") && r.headers["x-gamealgo-key"] === `ga_live_cocos_${kind}_export`);
    assert.equal(cfgReq?.body.platform, kind);
    assert.equal(cfgReq?.body.device?.engine, "cocos");
    assert.equal(cfgReq?.body.device?.cocosVersion, "3.8.5");
    console.log(`✔ Cocos ${kind.toUpperCase()} mini-game export passed (strict zero-browser VM: config, experiments, events, hide/show, ads, cloud save PUT/GET/DELETE, leaderboard, multiplayer WS)`);
  } finally {
    sdk.close();
  }
}

async function runTapTapH5BrowserExportTest(server) {
  let chromium;
  try {
    ({ chromium } = await import("playwright-core"));
  } catch {
    console.log("⚠ Skipping Chromium TapTap H5 export test (playwright-core not installed)");
    return;
  }

  // Launch headless Chromium (reuses Chrome/Playwright installed on macOS)
  let browser;
  try {
    browser = await chromium.launch({ headless: true, channel: "chrome" });
  } catch {
    browser = await chromium.launch({ headless: true });
  }

  const tmpDir = await mkdtemp(join(tmpdir(), "cocos-taptap-h5-export-"));
  const esmBundle = await readFile(join(root, "cocos/dist/index.js"), "utf8");
  const staticServer = createServer(async (req, res) => {
    if (req.url === "/sdk.js") {
      res.setHeader("content-type", "application/javascript; charset=utf-8");
      res.end(esmBundle);
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<!doctype html><html><body><script type="module">
      const fsStore = new Map();
      const hideCbs = new Set();
      const adCloseCbs = new Set();
      window.cc = { sys: { isBrowser: true, platform: "MOBILE_BROWSER", osVersion: "17.5" }, ENGINE_VERSION: "3.8.5" };
      window.tap = {
        env: { USER_DATA_PATH: "tap://usr" },
        login: ({ success }) => success?.({ code: "tap-login-code-1" }),
        onHide: (cb) => hideCbs.add(cb),
        offHide: (cb) => hideCbs.delete(cb),
        onShow: () => {},
        offShow: () => {},
        getFileSystemManager: () => ({
          accessSync: (p) => { if (!fsStore.has(p)) throw new Error("ENOENT"); },
          mkdirSync: () => {},
          readFileSync: (p) => { if (!fsStore.has(p)) throw new Error("ENOENT"); return fsStore.get(p); },
          writeFileSync: (p, data) => { fsStore.set(p, String(data)); },
          unlinkSync: (p) => { fsStore.delete(p); },
        }),
        createRewardedVideoAd: () => ({
          load: () => Promise.resolve(),
          show: () => { setTimeout(() => { for (const cb of adCloseCbs) cb({ isEnded: true }); }, 10); return Promise.resolve(); },
          onLoad: () => {}, offLoad: () => {}, onError: () => {}, offError: () => {},
          onClose: (cb) => adCloseCbs.add(cb), offClose: (cb) => adCloseCbs.delete(cb),
          destroy: () => {},
        }),
      };

      import { GamePropelCocosClient, connectRoom, defineJsonRoomProtocol } from "/sdk.js";
      window.__runCocosTapTapExport = async (apiBaseUrl) => {
        const sdk = GamePropelCocosClient.init({
          baseUrl: apiBaseUrl,
          gameKey: "ga_live_cocos_taptap_h5",
          experimentIntegrationVersion: 1,
          eventFlushIntervalMs: 0,
        });
        const ready = await sdk.waitForReady(5000);
        const speed = sdk.executor("difficulty").number("speed");

        sdk.tracker.trackLevelStart({ level_id: "h5_stage_1" });
        sdk.trackCurrencyGain("coin", 50, "gameplay", 50);

        let adRewarded = false;
        const ad = window.tap.createRewardedVideoAd({ adUnitId: "tap-ad-1" });
        await new Promise((resolveAd) => {
          ad.onClose((r) => {
            sdk.trackRewardAdClose("revive_h5", r);
            adRewarded = r?.isEnded === true;
            resolveAd();
          });
          void ad.show();
        });

        // Managed Cloud Save with TapTap native FS backup + remote PUT
        const managed = sdk.createCloudSave("main", { schemaVersion: 1, defaultData: () => ({ lv: 1 }) });
        await managed.load();
        managed.set({ lv: 5, name: "Tap玩家🚀" });
        await managed.flush();
        const remote = await sdk.getCloudSave("main");

        // Leaderboard
        await sdk.submitScore("h5_board", 3333);
        const board = await sdk.getLeaderboard("h5_board");

        // Multiplayer over real browser WebSocket
        const proto = defineJsonRoomProtocol({ id: "h5_room_v1", version: 1 });
        const match = await sdk.multiplayer.join({ queueId: "casual_1v1", protocolHash: proto.hash, region: "cn" }).waitForMatched();
        const room = await connectRoom(match.relayUrl, match.ticket, proto);
        const echoedState = await new Promise((resolveState, rejectState) => {
          const timer = setTimeout(() => rejectState(new Error("h5 room state echo timeout")), 3000);
          room.onState(({ sharedState }) => { clearTimeout(timer); resolveState(sharedState); });
          room.publishState({ sharedState: { hp: 99, tag: "H5联机✅" } });
        });
        room.disconnect({ reconnect: false, skipLeaveMessage: true });

        for (const cb of hideCbs) cb();
        await sdk.flush();
        const fsFiles = [...fsStore.keys()];
        sdk.close();
        return {
          target: sdk.target,
          ready,
          speed,
          adRewarded,
          remoteExists: remote.exists,
          remoteData: remote.data,
          leaderboardScore: board.entries[0]?.score,
          echoedState,
          fsBackupCount: fsFiles.length,
        };
      };
    </script></body></html>`);
  });

  await new Promise((resolveReady) => staticServer.listen(0, "127.0.0.1", resolveReady));
  try {
    const page = await browser.newPage();
    const pageErrors = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    await page.goto(`http://127.0.0.1:${staticServer.address().port}/`, { waitUntil: "networkidle" });
    const result = await page.evaluate((apiUrl) => window.__runCocosTapTapExport(apiUrl), server.baseUrl);
    assert.deepEqual(pageErrors, [], `TapTap H5 browser pageErrors: ${pageErrors.join("; ")}`);
    assert.equal(result.target, "taptap-h5");
    assert.equal(result.ready, true);
    assert.equal(result.speed, 1.75);
    assert.equal(result.adRewarded, true);
    assert.equal(result.remoteExists, true);
    assert.deepEqual(result.remoteData, { lv: 5, name: "Tap玩家🚀" });
    assert.equal(result.leaderboardScore, 3333);
    assert.deepEqual(result.echoedState, { hp: 99, tag: "H5联机✅" });
    assert.ok(result.fsBackupCount >= 1, "TapTap native FS backup file should be written by ManagedCloudSave");

    const cfgReq = server.requests.find((r) => r.url.endsWith("/v1/config") && r.headers["x-gamealgo-key"] === "ga_live_cocos_taptap_h5");
    assert.equal(cfgReq?.body.platform, "web");
    assert.equal(cfgReq?.body.device?.runtime, "cocos");
    assert.equal(cfgReq?.body.device?.cocosVersion, "3.8.5");
    console.log("✔ Cocos TAPTAP-H5 mini-game export passed (real Chromium + window.tap: config, experiments, ads, ManagedCloudSave+FS backup, leaderboard, real WS multiplayer)");
  } finally {
    await browser.close();
    staticServer.closeAllConnections();
    await new Promise((resolveClosed) => staticServer.close(resolveClosed));
    await rm(tmpDir, { recursive: true, force: true });
  }
}

const vmOnly = process.argv.includes("--vm-only");
const server = await startExportTestServer();
try {
  const cjsSource = await readFile(join(root, "cocos/dist/commonjs/index.js"), "utf8");
  await runStrictMiniGameSandboxTest(server, cjsSource, "wechat");
  await runStrictMiniGameSandboxTest(server, cjsSource, "douyin");
  if (!vmOnly) {
    await runTapTapH5BrowserExportTest(server);
  }
} finally {
  await server.close();
}
