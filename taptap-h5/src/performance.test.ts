import assert from "node:assert/strict";
import test from "node:test";
import { createPerformanceMonitor } from "./performance.ts";
import type { H5PerformanceOptions, H5PerformanceRuntime, PerformanceEvent, PerformanceSinkResult } from "./performance.ts";
import { GameAlgoWebClient } from "./index.ts";

class Target extends EventTarget {
  visibilityState = "visible";
  listeners = 0;
  override addEventListener(...args: Parameters<EventTarget["addEventListener"]>): void { this.listeners++; super.addEventListener(...args); }
  override removeEventListener(...args: Parameters<EventTarget["removeEventListener"]>): void { this.listeners--; super.removeEventListener(...args); }
}

function host() {
  let time = 100;
  let seq = 0;
  let observers = 0;
  let longTask: ((start: number, duration: number) => void) | undefined;
  const window = new Target();
  const document = new Target();
  const frames = new Map<number, (time: number) => void>();
  const deferred: Array<() => void> = [];
  const timers = new Map<number, { callback: () => void; ms: number }>();
  const runtime: H5PerformanceRuntime = {
    now: () => time, wallNow: () => 1_800_000_000_000 + time,
    window, document,
    requestFrame(callback) { const id = ++seq; frames.set(id, callback); return id; },
    cancelFrame(id) { frames.delete(id); },
    defer(callback) { deferred.push(callback); },
    setTimeout(callback, ms) { const id = ++seq; timers.set(id, { callback, ms }); return id; },
    clearTimeout(id) { timers.delete(id as number); },
    observeLongTasks(callback) { observers++; longTask = callback; return () => { observers--; longTask = undefined; }; },
  };
  return {
    runtime, window, document, frames, timers, deferred,
    get observers() { return observers; },
    time(value: number) { time = value; },
    tick(value: number) { time = value; const callbacks = [...frames.values()]; frames.clear(); for (const callback of callbacks) callback(value); },
    drain() { for (const callback of deferred.splice(0)) callback(); },
    longTask(start: number, duration: number) { longTask?.(start, duration); },
    fireTimeout(ms: number) { for (const [id, timer] of [...timers]) if (timer.ms === ms) { timers.delete(id); timer.callback(); } },
    create(options: Partial<H5PerformanceOptions> = {}) {
      return createPerformanceMonitor({ enabled: true, sampleRate: 1, sessionId: "session", monitoringId: "monitor", buildId: "build", firstWindowMs: 30000, windowMs: 60000, maxWindows: 20, emitPartialWindows: true, runtime, ...options });
    },
  };
}

test("disabled and unsampled H5 monitors install no hooks, observers, frames or timers", async () => {
  for (const options of [{ enabled: undefined }, { sampleRate: 0, faultSampleRate: 0 }]) {
    const h = host();
    const monitor = h.create({ ...options, sink: () => { throw new Error("must not run"); } });
    monitor.frame(); monitor.markReady(); await monitor.flush(); await monitor.dispose();
    assert.equal(h.frames.size + h.timers.size + h.observers + h.window.listeners + h.document.listeners, 0);
    assert.equal(monitor.pendingEvents().length, 0);
  }
});

test("RAF aggregates outside the hot callback and does not accept manual frames", async () => {
  const h = host();
  const monitor = h.create({ firstWindowMs: 20 });
  h.tick(100); monitor.frame(1000); h.tick(120);
  assert.equal(monitor.pendingEvents().filter(event => event.type === "_sdk_perf_window").length, 0);
  assert.equal(h.deferred.length, 1);
  h.drain();
  const window = monitor.pendingEvents().find(event => event.type === "_sdk_perf_window")!;
  assert.equal(window.payload.interval_sum_ms, 20);
  assert.equal(window.payload.interval_count, 1);
  await monitor.dispose();
  assert.equal(h.frames.size + h.observers + h.window.listeners + h.document.listeners, 0);
});

test("a scheduled boundary cannot close the next scene's new window", async () => {
  const h = host();
  const monitor = h.create({ frameSource: "engine", firstWindowMs: 20 });
  monitor.frame(100); monitor.frame(120);
  monitor.setScene("battle");
  monitor.frame(200); monitor.frame(210);
  h.drain();
  assert.equal(monitor.status().windows, 1);
  await monitor.dispose();
  assert.equal(monitor.pendingEvents().at(-1)!.payload.interval_sum_ms, 10);
});

test("hidden/pagehide/freeze/game pauses compose and BFCache resume excludes hidden time", async () => {
  const h = host();
  const monitor = h.create();
  h.tick(100); h.tick(120);
  h.document.visibilityState = "hidden";
  h.document.dispatchEvent(new Event("visibilitychange"));
  h.window.dispatchEvent(new Event("pagehide"));
  h.document.dispatchEvent(new Event("freeze"));
  monitor.pause("ad");
  assert.equal(h.frames.size, 0);
  h.document.visibilityState = "visible";
  h.document.dispatchEvent(new Event("visibilitychange"));
  h.window.dispatchEvent(new Event("pageshow"));
  h.document.dispatchEvent(new Event("resume"));
  assert.equal(h.frames.size, 0);
  monitor.resume("ad");
  assert.equal(h.frames.size, 1);
  h.tick(20_000); h.tick(20_030);
  await monitor.dispose();
  const windows = monitor.pendingEvents().filter(event => event.type === "_sdk_perf_window");
  assert.deepEqual(windows.map(event => event.payload.interval_sum_ms), [20, 30]);
});

test("hidden construction and exhausted budgets stop frame and observer work", async () => {
  const h = host();
  h.document.visibilityState = "hidden";
  const monitor = h.create({ firstWindowMs: 10, maxWindows: 1 });
  assert.equal(h.frames.size, 0);
  h.document.visibilityState = "visible";
  h.document.dispatchEvent(new Event("visibilitychange"));
  h.tick(100); h.tick(110); h.drain();
  assert.equal(monitor.status().budgetExhausted, true);
  assert.equal(h.frames.size + h.observers, 0);
  assert.ok(h.window.listeners > 0, "fault observation survives frame exhaustion");
  await monitor.dispose();
});

test("Long Task observer failure degrades independently of frame collection", async () => {
  const h = host();
  h.runtime.observeLongTasks = () => { throw new Error("unsupported"); };
  const monitor = h.create();
  h.tick(100); h.tick(120);
  await monitor.dispose();
  assert.equal(monitor.status().longTasksAvailable, false);
  assert.equal(monitor.pendingEvents().at(-1)!.payload.interval_count, 1);
  assert.equal(monitor.pendingEvents().at(-1)!.payload.long_tasks_available, false);
});

test("a second WebGL loss is observable even without an engine ready hook", async () => {
  const h = host();
  const canvas = new Target();
  const monitor = h.create({ canvas });
  canvas.dispatchEvent(new Event("webglcontextlost"));
  canvas.dispatchEvent(new Event("webglcontextrestored"));
  canvas.dispatchEvent(new Event("webglcontextlost"));
  const details = monitor.pendingEvents().filter(event => event.type === "_sdk_perf_fault");
  assert.deepEqual(details.map(event => event.payload.fault_kind), ["webgl_context_lost", "webgl_context_restored", "webgl_context_lost"]);
  await monitor.dispose();
});

test("WebGL observation does not prevent default and distinguishes context and rendering recovery", async () => {
  const h = host();
  const canvas = new Target();
  const monitor = h.create({ canvas });
  const lost = new Event("webglcontextlost", { cancelable: true });
  canvas.dispatchEvent(lost);
  assert.equal(lost.defaultPrevented, false);
  h.time(200); canvas.dispatchEvent(new Event("webglcontextrestored"));
  h.time(250); monitor.markRendererReady(); monitor.markRendererReady();
  const details = monitor.pendingEvents().filter(event => event.type === "_sdk_perf_fault");
  assert.deepEqual(details.map(event => [event.payload.fault_kind, event.payload.duration_ms]), [
    ["webgl_context_lost", null], ["webgl_context_restored", 100], ["renderer_ready", 150],
  ]);
  await monitor.dispose();
  assert.equal(canvas.listeners, 0);
});

test("sink rejection and retry keep the same event and use explicit admission results", async () => {
  const h = host();
  const seen: PerformanceEvent[] = [];
  let result: PerformanceSinkResult = "retry";
  const monitor = h.create({ sink: event => { seen.push(event); return result; } });
  await monitor.flush();
  const pending = monitor.pendingEvents()[0];
  result = "accepted";
  await monitor.flush();
  assert.equal(seen.length, 2);
  assert.equal(seen[0], pending);
  assert.equal(seen[1], pending);
  assert.equal(monitor.status().acceptedBySink, 1);
  assert.equal(monitor.status().sinkFailures, 1);
  await monitor.dispose();
});

test("concurrent flushes serialize and disposal transfers a window sealed during an in-flight batch", async () => {
  const h = host();
  const seen: string[] = [];
  let accept: ((value: PerformanceSinkResult) => void) | undefined;
  const monitor = h.create({ frameSource: "engine", sink: event => {
    seen.push(event.type);
    if (seen.length === 1) return new Promise<PerformanceSinkResult>(resolve => { accept = resolve; });
    return "accepted";
  } });
  const first = monitor.flush();
  await Promise.resolve();
  monitor.frame(100); monitor.frame(120);
  const second = monitor.flush();
  const disposed = monitor.dispose();
  accept!("accepted");
  await Promise.all([first, second, disposed]);
  assert.deepEqual(seen, ["_sdk_perf_environment", "_sdk_perf_window"]);
  assert.equal(monitor.pendingEvents().length, 0);
  assert.equal(h.timers.size, 0);
});

test("a hanging sink is aborted at the deadline without losing its event", async () => {
  const h = host();
  let signal: AbortSignal | undefined;
  let hang = true;
  const monitor = h.create({ sinkTimeoutMs: 10, sink: (_event, requestSignal) => {
    signal = requestSignal;
    return hang ? new Promise(() => {}) : "accepted";
  } });
  const pending = monitor.flush();
  await Promise.resolve();
  h.fireTimeout(10);
  await pending;
  assert.equal(signal?.aborted, true);
  assert.equal(monitor.pendingEvents().length, 1);
  hang = false;
  await monitor.dispose();
  assert.equal(h.timers.size, 0);
});

test("expired records are dropped before sink transfer", async () => {
  const h = host();
  const monitor = h.create({ sink: () => { throw new Error("expired record must not be sent"); } });
  h.time(86_400_101);
  await monitor.flush();
  assert.equal(monitor.status().droppedEvents, 1);
  assert.equal(monitor.status().sinkFailures, 0);
  await monitor.dispose();
});

test("ignored cancellation never overlaps sink calls, and late acknowledgement is honored", async () => {
  const h = host();
  let calls = 0;
  let finish: ((value: PerformanceSinkResult) => void) | undefined;
  const monitor = h.create({ sinkTimeoutMs: 10, sink: () => {
    calls++;
    return new Promise<PerformanceSinkResult>(resolve => { finish = resolve; });
  } });
  const first = monitor.flush();
  await Promise.resolve();
  h.fireTimeout(10);
  await first;
  for (let i = 0; i < 20; i++) await monitor.flush();
  assert.equal(calls, 1);
  assert.equal(monitor.status().sinkUnresponsive, true);
  finish!("accepted");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(monitor.status().sinkUnresponsive, false);
  assert.equal(monitor.status().acceptedBySink, 1);
  assert.equal(monitor.pendingEvents().length, 0);
  await monitor.dispose();
});

test("optional public-API sink works with the existing client without patching its methods", async () => {
  const batches: Array<{ events: Array<{ eventType: string; payload: Record<string, unknown>; sessionId: string }> }> = [];
  const client = new GameAlgoWebClient({
    baseUrl: "https://test.invalid", gameKey: "ga_live_test", userId: "performance-test", experimentIntegrationVersion: 1,
    autoLifecycle: false, eventFlushIntervalMs: 0, preloadConfigFiles: false,
    fetchImpl: async (input, init) => {
      if (String(input).endsWith("/v1/config")) return Response.json({ contextId: "perf-context", configVersion: "1", ttlSeconds: 60, experiments: [], configFiles: [] });
      const body = JSON.parse(String(init?.body));
      batches.push(body);
      return Response.json({ ok: true, accepted: body.events?.length ?? 0 });
    },
  });
  let monitor: ReturnType<typeof createPerformanceMonitor> | undefined;
  try {
    assert.equal(await client.waitForReady(), true);
    const track = client.tracker.trackEvent;
    const h = host();
    monitor = h.create({ sessionId: client.tracker.currentSessionId(), frameSource: "engine",
      sink: event => client.tracker.trackEvent(event.type, event.payload, { sessionId: event.sessionId }) ? "accepted" : "drop",
    });
    monitor.frame(100); monitor.frame(120);
    await monitor.dispose();
    assert.equal(client.tracker.trackEvent, track);
    assert.equal(client.tracker.trackLevelStart({ levelId: "still-works" }), true);
    await client.flush();
    const events = batches.flatMap(batch => batch.events ?? []);
    assert.ok(events.some(event => event.eventType === "_sdk_perf_window" && event.payload.interval_sum_ms === 20));
    assert.ok(events.some(event => event.eventType === "level_start"));
    assert.ok(events.every(event => event.sessionId === client.tracker.currentSessionId()));
  } finally { await monitor?.dispose(); client.close(); }
});

test("default window aggregates foreground intervals across scenes and keeps fault observation alive", async()=>{
 const h=host(),m=h.create({firstWindowMs:300000,windowMs:300000,maxWindows:1,emitPartialWindows:false});
 h.tick(0);h.tick(100);m.setScene("battle");m.pause("ad");h.tick(9999);m.resume("ad");
 h.tick(10000);for(let t=10100;t<=309900;t+=100){h.tick(t);h.drain();}
 assert.equal(m.status().windows,1);assert.equal(h.frames.size,0);
 const w=m.pendingEvents().find(e=>e.type==="_sdk_perf_window")!;assert.equal(w.payload.interval_sum_ms,300000);assert.equal(w.payload.mixed_scenes,true);assert.equal(w.payload.partial,false);
 h.window.dispatchEvent(Object.assign(new Event("error"),{error:new Error("after full sample")}));
 assert.equal(m.pendingEvents().filter(e=>e.type==="_sdk_perf_fault").length,1);
 await m.dispose();assert.equal(h.window.listeners+h.document.listeners+h.timers.size,0);
});
test("fault-only sampling captures context, bounds breadcrumbs and times out renderer rebuild",async()=>{
 const h=host(),canvas=new Target();let phase="battle";
 const m=h.create({sampleRate:0,faultSampleRate:1,canvas,context:()=>({phase,credential:"Bearer private"}),rendererRecoveryTimeoutMs:15000});
 for(let i=0;i<100;i++)m.breadcrumb("step"+i);
 m.reportError(new Error("Script error."),{opaque:true,source:"https://game.test/main.js?token=secret"});
 canvas.dispatchEvent(new Event("webglcontextlost"));h.time(1000);canvas.dispatchEvent(new Event("webglcontextrestored"));h.time(15100);h.fireTimeout(15000);
 const e=m.pendingEvents();assert.equal(h.frames.size,0);assert.ok(e.some(e=>e.payload.fault_kind==="restore_timeout"));
 const f=e.find(e=>e.payload.fault_kind==="error")!;assert.equal(f.payload.ctx_phase,"battle");assert.equal(String(f.payload.breadcrumbs).split(" | ").length,8);assert.doesNotMatch(JSON.stringify(e),/Bearer private|token=secret/);
 phase="menu";m.reportError(new Error("another"));assert.equal(m.pendingEvents().at(-1)!.payload.ctx_phase,"menu");await m.dispose();
});

test("GPU queries are lazy and cached; heap snapshot is refreshed only when emitting",async()=>{
 const h=host();let queries=0,memory=10;
 const gl={VERSION:1,VENDOR:2,RENDERER:3,getExtension:()=>null,getParameter:(key:number)=>{queries++;return [null,"WebGL 2","vendor","gpu"][key];},getContextAttributes:()=>({antialias:false})} as unknown as WebGLRenderingContext;
 h.runtime.memory=()=>({js_heap_available:true,js_heap_used_mib:memory});
 const off=h.create({enabled:false,gl});await off.dispose();assert.equal(queries,0);
 const m=h.create({gl});const env=m.pendingEvents()[0];assert.equal(queries,3);assert.equal(env.payload.gpu_renderer,"gpu");assert.equal(env.payload.antialias,false);assert.equal(env.payload.js_heap_used_mib,10);
 memory=12;m.reportError(new Error("diagnostic"));assert.equal(m.pendingEvents().at(-1)!.payload.js_heap_used_mib,12);assert.equal(queries,3);await m.dispose();
});
