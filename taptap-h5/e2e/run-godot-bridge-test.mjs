import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

function findChrome() {
  const candidates = [
    process.env.GAMEALGO_CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate));
}

const chromePath = findChrome();
if (!chromePath) {
  console.log("Godot TapTap H5 browser E2E skipped: set GAMEALGO_CHROME_PATH to a Chrome/Chromium executable");
  process.exit(0);
}

const root = resolve(import.meta.dirname, "../..");
const bridgeBundlePath = resolve(root, "godot/addons/gamealgo/web/gamealgo_taptap_h5_bridge.js");
const bridgeBundle = await readFile(bridgeBundlePath, "utf8");

const capturedRequests = [];

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  if (url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <script>
    window.__tapHideCallbacks = [];
    window.__tapShowCallbacks = [];
    window.tap = {
      getDeviceInfo() { return { platform: "ios", system: "iOS 18.2" }; },
      onHide(cb) { window.__tapHideCallbacks.push(cb); },
      offHide(cb) { window.__tapHideCallbacks = window.__tapHideCallbacks.filter((x) => x !== cb); },
      onShow(cb) { window.__tapShowCallbacks.push(cb); },
      offShow(cb) { window.__tapShowCallbacks = window.__tapShowCallbacks.filter((x) => x !== cb); },
      createRewardedVideoAd({ adUnitId }) {
        let onCloseCb = null;
        let onErrorCb = null;
        return {
          adUnitId,
          onClose(cb) { onCloseCb = cb; },
          offClose() { onCloseCb = null; },
          onError(cb) { onErrorCb = cb; },
          offError() { onErrorCb = null; },
          load() { return Promise.resolve(); },
          show() {
            setTimeout(() => { onCloseCb && onCloseCb({ isEnded: true, trackId: "tap_track_1" }); }, 20);
            return Promise.resolve();
          },
        };
      },
    };
  </script>
  <script src="/gamealgo_taptap_h5_bridge.js"></script>
</head>
<body>Godot TapTap H5 Bridge E2E</body>
</html>`);
    return;
  }

  if (url.pathname === "/gamealgo_taptap_h5_bridge.js") {
    res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
    res.end(bridgeBundle);
    return;
  }

  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const rawBody = Buffer.concat(chunks).toString("utf8");
  const body = rawBody ? JSON.parse(rawBody) : null;
  capturedRequests.push({ path: url.pathname, method: req.method, body });

  if (url.pathname === "/v1/config") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      contextId: "ctx_browser_e2e_1",
      serverTime: "2026-12-16T12:00:00.000Z",
      configFiles: [],
      experiments: [{ key: "revive_cost", experimentId: "exp_revive", variant: "half_price", params: { gems: 10 } }],
    }));
    return;
  }

  if (url.pathname === "/v1/events/batch") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ accepted: body?.events?.length ?? 0 }));
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "not_found" }));
});

await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
const address = server.address();
const baseUrl = `http://127.0.0.1:${address.port}`;

let browser;
try {
  browser = await chromium.launch({ executablePath: chromePath, headless: true });
  const page = await browser.newPage();
  await page.goto(baseUrl, { waitUntil: "networkidle" });

  const result = await page.evaluate(async (apiBaseUrl) => {
    const bridge = window.__gameAlgoGodotBridge;
    if (!bridge) throw new Error("__gameAlgoGodotBridge missing on window");

    const events = [];
    const waiters = new Map();
    bridge.setReceiver((kind, id, payloadJson) => {
      const parsed = JSON.parse(payloadJson);
      if (kind === "response" && waiters.has(id)) {
        const resolve = waiters.get(id);
        waiters.delete(id);
        resolve(parsed);
        return;
      }
      events.push({ kind, id, payload: parsed });
    });

    const callAsync = (reqId, method, args = {}) => new Promise((resolve) => {
      waiters.set(reqId, resolve);
      bridge.callAsync(reqId, method, JSON.stringify(args));
    });

    const init = JSON.parse(bridge.callSync("init", JSON.stringify({
      game_key: "ga_live_godot_browser_e2e",
      base_url: apiBaseUrl,
      experiment_integration_version: 1,
      app_version: "1.0.0",
      godot_version: "4.7.2-stable",
      preload_config_files: "none",
    })));

    const ready = await callAsync("r1", "wait_for_ready", { timeout_ms: 5000 });
    const assignment = JSON.parse(bridge.callSync("assignment_for_key", JSON.stringify({ key: "revive_cost" })));

    bridge.callSync("set_page", JSON.stringify({ page_name: "主界面", phase: "lobby" }));
    bridge.callSync("track_level_start", JSON.stringify({ payload: { level: 1 } }));
    bridge.callSync("track_currency_gain", JSON.stringify({
      currency: "gold",
      amount: 100,
      source: "level_reward",
      balance_after: 100,
    }));
    const placementId = "gap_abcdef0123456789abcdef0123456789";
    bridge.callSync("track_ad_offer", JSON.stringify({ ad_placement_id: placementId, payload: { level: 1 } }));

    const adResult = await callAsync("r2", "show_reward_video_ad", {
      ad_placement_id: placementId,
      ad_unit_id: "taptap_unit_1",
      payload: { level: 1 },
    });

    // Simulate TapTap host hide -> auto session_end snapshot + keepalive flush
    for (const cb of window.__tapHideCallbacks) cb();
    const flushed = await callAsync("r3", "flush");

    return {
      version: bridge.version,
      init,
      ready,
      assignment,
      adResult,
      flushed,
      events,
    };
  }, baseUrl);

  assert.equal(result.init.ok, true);
  assert.equal(result.ready.ok, true);
  assert.equal(result.ready.data.ready, true);
  assert.equal(result.assignment.data.variant, "half_price");
  assert.equal(result.adResult.ok, true);
  assert.equal(result.adResult.data.closed, true);
  assert.equal(result.adResult.data.isEnded, true);
  assert.equal(result.flushed.ok, true);
  assert.ok(result.events.some((e) => e.id === "sdk_ready" && e.payload.ready === true));
  assert.ok(result.events.some((e) => e.id === "reward_ad_closed" && e.payload.isEnded === true));

  const configReq = capturedRequests.find((r) => r.path === "/v1/config");
  assert.ok(configReq, "expected /v1/config request");
  assert.equal(configReq.body.platform, "web");
  assert.equal(configReq.body.device.runtime, "godot");
  assert.equal(configReq.body.device.godotVersion, "4.7.2-stable");
  assert.equal(configReq.body.device.os, "ios");

  const sentEvents = capturedRequests
    .filter((r) => r.path === "/v1/events/batch")
    .flatMap((r) => r.body?.events ?? []);
  const types = sentEvents.map((e) => e.eventType);
  assert.ok(types.includes("level_start"), `missing level_start in ${JSON.stringify(types)}`);
  assert.ok(types.includes("ad_offer"), `missing ad_offer in ${JSON.stringify(types)}`);
  assert.ok(types.includes("ad_view"), `missing ad_view in ${JSON.stringify(types)}`);
  assert.ok(types.includes("currency_summary"), `missing currency_summary in ${JSON.stringify(types)}`);
  assert.ok(types.includes("session_end"), `missing session_end in ${JSON.stringify(types)}`);

  console.log(`Godot TapTap H5 browser E2E passed: bundle=${bridgeBundle.length}B, events=${types.join(",")}`);
} finally {
  if (browser) await browser.close();
  await new Promise((resolveClose) => server.close(resolveClose));
}
