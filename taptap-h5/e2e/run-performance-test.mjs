import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const root = resolve(import.meta.dirname, "../..");
const chromePath = [process.env.GAMEALGO_CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome",
  "/usr/bin/chromium", "/usr/bin/chromium-browser"].filter(Boolean).find(path => existsSync(path));
assert.ok(chromePath, "Performance browser tests require Chrome/Chromium; set GAMEALGO_CHROME_PATH");
const bundle = await build({ absWorkingDir: root, entryPoints: ["@gamepropel/sdk-taptap-h5/performance"], bundle: true,
  format: "iife", globalName: "GamePerformance", platform: "browser", target: "es2022", write: false });
const browser = await chromium.launch({ executablePath: chromePath, headless: true });
try {
  const page = await browser.newPage();
  const externalRequests = [];
  const errors = [];
  page.on("request", request => { if (/^https?:/.test(request.url())) externalRequests.push(request.url()); });
  page.on("pageerror", error => errors.push(error.message));
  await page.setContent("<!doctype html><html><body><canvas id='game'></canvas></body></html>");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const result = await page.evaluate(async () => {
    // Throw if the module even tries to read browser-wide locks or persistence.
    for (const name of ["localStorage", "indexedDB"]) Object.defineProperty(window, name, { configurable: true, get() { throw new Error(`Forbidden ${name}`); } });
    Object.defineProperty(navigator, "locks", { configurable: true, get() { throw new Error("Forbidden Web Locks"); } });
    const { createPerformanceMonitor } = window.GamePerformance;
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const events = [];
    const monitor = createPerformanceMonitor({
      enabled: true, sampleRate: 1, maxWindows: 20, emitPartialWindows: true, sessionId: "browser-session", buildId: "browser-test", monitoringId: "browser-monitor",
      firstWindowMs: 80, windowMs: 80, sink: event => { events.push(event); return "accepted"; },
    });
    await sleep(180);
    // A real blocking task, independently scheduled so PerformanceObserver can report it.
    await new Promise(resolve => setTimeout(() => {
      const until = performance.now() + 90;
      while (performance.now() < until) { /* controlled test stall */ }
      resolve();
    }, 0));
    await sleep(180);
    await monitor.dispose();

    const manualEvents = [];
    const canvas = document.querySelector("canvas");
    const manual = createPerformanceMonitor({ enabled: true, sampleRate: 1, maxWindows: 20, emitPartialWindows: true,
      sessionId: "manual-session", monitoringId: "manual-monitor", buildId: "browser-test", frameSource: "engine", canvas,
      sink: event => { manualEvents.push(event); return "accepted"; },
    });
    manual.frame(100); manual.frame(120); manual.setScene("battle");
    manual.frame(200); manual.frame(230);
    manual.pause("ad");
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    manual.resume("ad"); manual.frame(9999);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    manual.frame(20_000); manual.frame(20_040);
    window.dispatchEvent(new ErrorEvent("error", { error: new Error("example ga_live_private https://game.test/b.js?private=1") }));
    const lost = new Event("webglcontextlost", { cancelable: true });
    canvas.dispatchEvent(lost);
    canvas.dispatchEvent(new Event("webglcontextrestored"));
    manual.markRendererReady();
    await manual.dispose();
    delete document.visibilityState;
    const oldCount = manualEvents.length;
    canvas.dispatchEvent(new Event("webglcontextlost"));
    await sleep(20);
    const disabled = createPerformanceMonitor({ sessionId: "disabled", buildId: "browser-test" });
    await disabled.dispose();
    return {
      userAgent: navigator.userAgent,
      raf: { events, status: monitor.status() },
      manual: { events: manualEvents, defaultPrevented: lost.defaultPrevented, listenersRemoved: manualEvents.length === oldCount },
      disabled: disabled.status(),
    };
  });
  const windows = result.raf.events.filter(event => event.type === "_sdk_perf_window");
  assert.ok(windows.length >= 2, "real rAF should produce multiple windows");
  assert.ok(windows.some(event => event.payload.over_50ms_count >= 1), "real blocking task should appear as a long frame");
  if (result.raf.status.longTasksAvailable) {
    assert.ok(windows.some(event => event.payload.long_task_count > 0 || event.payload.unattributed_long_task_count > 0), "real PerformanceObserver must report the controlled blocking task");
  }
  for (const window of windows) {
    const bins = Object.entries(window.payload).filter(([key]) => /^hist_\d+$/.test(key));
    assert.equal(bins.reduce((sum, [, value]) => sum + value, 0), window.payload.interval_count);
  }
  const manualWindows = result.manual.events.filter(event => event.type === "_sdk_perf_window");
  assert.deepEqual(manualWindows.map(event => event.payload.interval_sum_ms), [20, 30, 40]);
  assert.equal(result.manual.defaultPrevented, false);
  assert.equal(result.manual.listenersRemoved, true);
  assert.equal(result.disabled.sampled, false);
  assert.equal(result.disabled.pendingEvents, 0);
  assert.doesNotMatch(JSON.stringify(result.manual.events), /ga_live_private|private=1/);
  assert.deepEqual(externalRequests, [], "monitor must not issue its own network requests");
  assert.deepEqual(errors, []);
  await mkdir(resolve(root, ".build/performance"), { recursive: true });
  await writeFile(resolve(root, ".build/performance/browser-result.json"), JSON.stringify(result, null, 2) + "\n");
  console.log(`Performance browser E2E passed: actual rAF, blocking task, scene/background boundaries, sanitized errors, WebGL and disposal; longTasks=${result.raf.status.longTasksAvailable}`);
} finally {
  await browser.close();
}
