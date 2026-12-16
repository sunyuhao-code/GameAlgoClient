import assert from "node:assert/strict";
import test from "node:test";
import { createPerformanceMonitor as wechat } from "../wechat/src/performance.ts";
import { createPerformanceMonitor as douyin } from "../douyin/src/performance.ts";
import { createManualPerformanceMonitor } from "./src/manual.ts";
import type { MiniappPerformanceHost } from "./src/miniapp.ts";

test("overflowing pause reasons stays safely paused with bounded state", () => {
  const p = createManualPerformanceMonitor({ enabled: true, sampleRate: 1, emitPartialWindows: true, maxWindows: 20, sessionId: "test", monitoringId: "test", buildId: "test",
    frameSource: "engine", now: () => 0, wallNow: () => 0 });
  p.frame(0); p.frame(16);
  for (let i = 0; i < 1000; i++) p.pause(`reason-${i}`);
  for (let i = 0; i < 1000; i++) p.resume(`reason-${i}`);
  assert.equal(p.status().pauseLimitReached, true);
  assert.equal(p.status().collecting, false);
  p.frame(10000); p.frame(10016); p.dispose();
  assert.equal(p.pendingEvents().filter(e => e.type === "_sdk_perf_window").length, 1);
});

for (const [name, create] of [["wechat", wechat], ["douyin", douyin]] as const) {
  test(`${name} optional monitor isolates host/user pauses and detaches all callbacks`, () => {
    let now = 100;
    const handlers = new Map<string, (value?: unknown) => void>();
    const host: MiniappPerformanceHost = {};
    for (const type of ["Show", "Hide", "Error", "UnhandledRejection"] as const) {
      host[`on${type}`] = callback => { handlers.set(type, callback); };
      host[`off${type}`] = callback => { assert.equal(handlers.get(type), callback); handlers.delete(type); };
    }
    const p = create({ enabled: true, sampleRate: 1, emitPartialWindows: true, maxWindows: 20, sessionId: "test", monitoringId: "test", buildId: "test", host,
      now: () => now, wallNow: () => 1_800_000_000_000 + now });
    p.frame(100); p.frame(120); handlers.get("Hide")!(); p.pause("ad");
    now = 10000; handlers.get("Show")!(); p.frame(10000);
    assert.equal(p.status().collecting, false);
    p.resume("ad"); p.frame(20000); p.frame(20030);
    handlers.get("UnhandledRejection")!({ reason: new Error("failure") });
    p.dispose(); p.dispose();
    assert.equal(handlers.size, 0);
    assert.deepEqual(p.pendingEvents().filter(e => e.type === "_sdk_perf_window").map(e => e.payload.interval_sum_ms), [20, 30]);
    assert.equal(p.pendingEvents().find(e => e.type === "_sdk_perf_environment")!.payload.platform, name);
  });

  test(`${name} defaults off and does not register a host callback without an off method`, () => {
    let calls = 0;
    const options = { sessionId: "test", monitoringId: "test", buildId: "test", now: () => 0, wallNow: () => 0,
      host: { onHide() { calls++; }, onError() { calls++; } } };
    create(options).dispose();
    create({ ...options, enabled: true, sampleRate: 1 }).dispose();
    assert.equal(calls, 0);
  });

  test(`${name} keeps fault hooks after frame exhaustion and releases them on disposal`, async () => {
    const callbacks = new Set();
    const p = create({ enabled: true, sampleRate: 1, emitPartialWindows: true, sessionId: "test", monitoringId: "test", buildId: "test",
      now: () => 0, wallNow: () => 0, firstWindowMs: 1, maxWindows: 1,
      host: { onHide: cb => { callbacks.add(cb); }, offHide: cb => { callbacks.delete(cb); } } });
    assert.equal(callbacks.size, 1);
    p.frame(0); p.frame(20);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(p.status().budgetExhausted, true);
    assert.equal(callbacks.size, 1);
    p.dispose();
    assert.equal(callbacks.size, 0);
  });
}

test("manual/headless adapter bounds nonsettling sink calls and never invents frame metrics", async () => {
  let now = 0, calls = 0;
  let accept: ((value: "accepted") => void) | undefined;
  const p = createManualPerformanceMonitor({ enabled: true, sampleRate: 1, emitPartialWindows: true, maxWindows: 20, sessionId: "rest", monitoringId: "rest", buildId: "test",
    frameSource: "none", now: () => now, wallNow: () => 0,
    sink: () => { calls++; return new Promise(resolve => { accept = resolve; }); } });
  p.startLoading("request"); now = 100; p.endLoading("request"); p.frame(0); p.frame(100);
  for (let i = 0; i < 1000; i++) p.flush();
  assert.equal(calls, 1);
  assert.equal(p.status().windows, 0);
  p.dispose();
  accept!("accepted");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2, "the next record waits for the first admission");
  accept!("accepted");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.pendingEvents().length, 0);
});
