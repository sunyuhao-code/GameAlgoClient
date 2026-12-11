import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const root = resolve(import.meta.dirname, "../..");
const directory = resolve(root, ".build/performance");
const chromePath = [process.env.GAMEALGO_CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/chromium"].filter(Boolean).find(existsSync);
assert.ok(chromePath, "Chrome/Chromium is required; no skipped stress result is accepted");
const soakMs = Number(process.env.PERFORMANCE_SOAK_MS ?? 120000);
assert.ok(Number.isFinite(soakMs) && soakMs >= 1000);
const bundle = await build({ absWorkingDir: root, entryPoints: ["@gamepropel/sdk-taptap-h5/performance"],
  bundle: true, write: false, format: "iife", globalName: "GamePerformance", platform: "browser", target: "es2022" });
const browser = await chromium.launch({ executablePath: chromePath, headless: true });
const report = { createdAt: new Date().toISOString(), runtime: "desktop Chrome", benchmarks: [], heapAfterGc: [], failures: [] };
try {
  const page = await browser.newPage();
  await page.setContent("<!doctype html><canvas id='game'></canvas>");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const cdp = await page.context().newCDPSession(page);
  report.browser = await browser.version();
  for (const throttle of [1, 4]) {
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: throttle });
    const result = await page.evaluate(() => {
      const { FrameAccumulator, PerformanceCollector } = window.GamePerformance;
      const frames = new FrameAccumulator();
      let timestamp = 0;
      const batchUs = [];
      const count = 5_000_000;
      for (let batch = 0; batch < count / 1000; batch++) {
        const before = performance.now();
        for (let i = 0; i < 1000; i++) frames.record(timestamp += 16);
        batchUs.push((performance.now() - before)); // ms per 1000 = µs per callback
      }
      batchUs.sort((a, b) => a - b);
      const snapshot = frames.snapshot();
      const storm = unique => {
        const c = new PerformanceCollector({ enabled: true, sampleRate: 1, sessionId: "storm", monitoringId: unique ? "unique" : "repeat", emitPartialWindows: true,
          buildId: "stress", frameSource: "engine", now: () => performance.now(), wallNow: () => Date.now() });
        const error = { name: "Error", message: "same error", stack: "at https://game.invalid/main.js?secret=omit:1" };
        const start = performance.now();
        for (let i = 0; i < 100_000; i++) c.error("error", unique ? { ...error, message: `error-${i}` } : error);
        const elapsed = performance.now() - start;
        c.dispose();
        const records = c.pending();
        return { elapsedMs: elapsed, count: records.find(e => e.type === "_sdk_perf_window").payload.runtime_error_count,
          detailEvents: records.filter(e => e.type === "_sdk_perf_fault").length,
          bytes: new TextEncoder().encode(JSON.stringify(records)).length, records: records.length };
      };
      return { frameCount: count, intervalCount: snapshot.interval_count, intervalSumMs: snapshot.interval_sum_ms,
        meanUs: batchUs.reduce((a, b) => a + b, 0) / batchUs.length,
        batchMeanP95Us: batchUs[Math.floor(batchUs.length * .95)], repeated: storm(false), unique: storm(true) };
    });
    report.benchmarks.push({ cpuThrottle: throttle, ...result });
    assert.equal(result.intervalCount, result.frameCount - 1);
    assert.equal(result.intervalSumMs, (result.frameCount - 1) * 16);
    assert.ok(result.batchMeanP95Us < 100, "batched frame-path cost must stay below 100µs per call");
    for (const storm of [result.repeated, result.unique]) {
      assert.equal(storm.count, 100_000);
      assert.ok(storm.detailEvents <= 4 && storm.records <= 32 && storm.bytes <= 128 * 1024);
    }
    console.log(`Frame/error stress passed at ${throttle}x CPU throttle: 5M intervals, 200k errors, p95 batch mean=${result.batchMeanP95Us.toFixed(3)}µs`);
  }
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  await page.evaluate(() => {
    const { createPerformanceMonitor } = window.GamePerformance;
    const targets = [window, document, document.querySelector("canvas")];
    const installed = new Map();
    for (const target of targets) {
      const add = target.addEventListener.bind(target), remove = target.removeEventListener.bind(target);
      target.addEventListener = (type, listener, ...rest) => { installed.set(listener, type); add(type, listener, ...rest); };
      target.removeEventListener = (type, listener, ...rest) => { installed.delete(listener); remove(type, listener, ...rest); };
    }
    window.__churn = async count => {
      for (let i = 0; i < count; i++) {
        const p = createPerformanceMonitor({ enabled: true, sampleRate: 1, sessionId: `churn-${i}`,
          buildId: "stress", canvas: targets[2] });
        p.setScene("battle"); p.pause("ad"); p.resume("ad"); await p.dispose();
      }
      return installed.size;
    };
  });
  await page.evaluate(() => window.__churn(500)); // warm caches/JIT before the heap baseline
  for (let round = 0; round <= 10; round++) {
    if (round > 0) assert.equal(await page.evaluate(() => window.__churn(500)), 0, "disposed monitor leaked listeners");
    await cdp.send("HeapProfiler.collectGarbage");
    const usage = await cdp.send("Runtime.getHeapUsage");
    report.heapAfterGc.push({ instances: round * 500, bytes: usage.usedSize });
  }
  const heapGrowth = report.heapAfterGc.at(-1).bytes - report.heapAfterGc[0].bytes;
  assert.ok(heapGrowth < 2 * 1024 * 1024, `5000 disposed monitors retained ${heapGrowth} bytes`);
  console.log(`Lifecycle stress passed: 5000 instances, zero retained listeners, post-GC heap delta=${heapGrowth} bytes`);

  report.blockedSink = await page.evaluate(async () => {
    const { createPerformanceMonitor } = window.GamePerformance;
    let calls = 0;
    let active = 0;
    let maxActive = 0;
    const finish = [];
    const p = createPerformanceMonitor({ enabled: true, sampleRate: 1, sessionId: "blocked", buildId: "stress", frameSource: "engine",
      sinkTimeoutMs: 10, flushIntervalMs: 60_000,
      sink: () => { calls++; maxActive = Math.max(maxActive, ++active);
        return new Promise(resolve => finish.push(() => { active--; resolve("accepted"); })); },
    });
    p.frame(0); p.frame(20);
    for (let i = 0; i < 20; i++) await p.flush();
    const pending = p.pendingEvents().length;
    for (const resolve of finish) resolve();
    await Promise.resolve();
    await p.dispose();
    return { calls, maxActive, pending, state: p.status() };
  });
  if (report.blockedSink.maxActive > 1) report.failures.push(`Ignored AbortSignal allowed ${report.blockedSink.maxActive} concurrent sink calls`);
  console.log(`Blocked-sink stress: max underlying concurrency=${report.blockedSink.maxActive}`);

  // Use the real callback clock. Default windows and budgets remain in effect.
  await page.evaluate(() => {
    let windows = 0, frameIntervals = 0, callbackMs = 0;
    const original = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = callback => original(time => {
      const start = performance.now(); callback(time); callbackMs += performance.now() - start;
    });
    window.__soakMonitor = window.GamePerformance.createPerformanceMonitor({ enabled: true, sampleRate: 1,
      sessionId: "soak", buildId: "stress", sink: event => {
        if (event.type === "_sdk_perf_window") { windows++; frameIntervals += event.payload.interval_count; }
        return "accepted";
      } });
    window.__soakStats = () => ({ windows, frameIntervals, callbackMs });
  });
  const started = Date.now();
  while (Date.now() - started < soakMs) {
    await new Promise(resolve => setTimeout(resolve, Math.min(10_000, soakMs - (Date.now() - started))));
    console.log(`Real-rAF soak: ${Math.round((Date.now() - started) / 1000)}s / ${soakMs / 1000}s`);
  }
  report.soak = await page.evaluate(async () => {
    await window.__soakMonitor.dispose();
    return { ...window.__soakStats(), status: window.__soakMonitor.status() };
  });
  report.soak.elapsedMs = Date.now() - started;
  assert.ok(report.soak.callbackMs > 0 && report.soak.status.pendingEvents === 0);
  assert.ok(report.soak.windows <= 1);
  if (soakMs < 300000) assert.equal(report.soak.windows, 0, "short sessions must not emit partial samples");
  await mkdir(directory, { recursive: true });
  await writeFile(resolve(directory, "stress-result.json"), JSON.stringify(report, null, 2) + "\n");
  assert.deepEqual(report.failures, []);
  console.log("Performance stress passed; desktop synthetic slowdown is not a mobile-device measurement");
} catch (error) {
  report.failures.push(error instanceof Error ? error.message : String(error));
  throw error;
} finally {
  await mkdir(directory, { recursive: true });
  await writeFile(resolve(directory, "stress-result.json"), JSON.stringify(report, null, 2) + "\n");
  await browser.close();
}
