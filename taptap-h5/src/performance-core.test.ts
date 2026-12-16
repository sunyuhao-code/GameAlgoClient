import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { FrameAccumulator, FRAME_BUCKET_UPPER_MS, FRAME_HISTOGRAM_VERSION, PERFORMANCE_SCHEMA_VERSION, PerformanceCollector, isSessionSampled } from "./performance.ts";
import type { PerformanceCollectorOptions } from "./performance.ts";

function fixture(extra: Partial<PerformanceCollectorOptions> = {}) {
  let now = 100;
  const collector = new PerformanceCollector({
    enabled: true, sampleRate: 1, sessionId: "session", monitoringId: "monitor", buildId: "build",
    firstWindowMs: 30000, windowMs: 60000, maxWindows: 20, maxFaults: 4, emitPartialWindows: true,
    frameSource: "engine", now: () => now, wallNow: () => 1_800_000_000_000 + now, ...extra,
  });
  return { collector, time(value: number) { now = value; }, frame(value: number) { now = value; return collector.frame(value); } };
}

test("portable frame fixtures define histogram boundaries and strict stall thresholds", () => {
  const cases = JSON.parse(readFileSync(new URL("../../protocol/fixtures/performance-v1.json", import.meta.url), "utf8"));
  assert.equal(PERFORMANCE_SCHEMA_VERSION, cases.schemaVersion);
  assert.equal(FRAME_HISTOGRAM_VERSION, cases.histogramVersion);
  assert.deepEqual(FRAME_BUCKET_UPPER_MS.map(value => Number.isFinite(value) ? value : null), cases.bucketUpperMs);
  for (const item of cases.cases) {
    const frames = new FrameAccumulator();
    for (const time of item.timestamps) frames.record(time);
    const result = frames.snapshot();
    assert.equal(result.interval_count, item.count, item.name);
    assert.equal(result.interval_sum_ms, item.sumMs);
    assert.equal(result.interval_max_ms, item.maxMs);
    assert.equal(result.fps_mean, item.fps);
    assert.equal(result.over_50ms_count, item.over50);
    assert.equal(result.over_100ms_count, item.over100);
    assert.equal(result.over_250ms_count, item.over250);
    const bins = Object.entries(result).filter(([key]) => key.startsWith("hist_"));
    assert.equal(bins.reduce((sum, [, value]) => sum + Number(value), 0), item.count);
    assert.deepEqual(Object.fromEntries(bins.filter(([, count]) => count !== 0)), item.nonzeroBuckets);
  }
});

test("30, 60 and 120 Hz use interval counts, not callback counts", () => {
  for (const hz of [30, 60, 120]) {
    const frames = new FrameAccumulator();
    for (let i = 0; i <= hz * 10; i++) frames.record(i * 1000 / hz);
    const snapshot = frames.snapshot();
    assert.equal(snapshot.interval_count, hz * 10);
    assert.ok(Math.abs(Number(snapshot.fps_mean) - hz) < 1e-9);
  }
});

test("invalid clocks and duplicate callbacks never create zero/negative/infinite FPS", () => {
  const frames = new FrameAccumulator();
  for (const time of [0, 10, 10, 5, NaN, Infinity, -1, 1000, 1010]) frames.record(time);
  const result = frames.snapshot();
  assert.equal(result.interval_count, 2);
  assert.equal(result.interval_sum_ms, 20);
  assert.equal(result.invalid_interval_count, 5);
  frames.reset();
  assert.equal(frames.snapshot().fps_mean, null);
  frames.record(0);
  frames.breakSequence();
  frames.record(10_000);
  frames.record(10_010);
  assert.equal(frames.snapshot().interval_sum_ms, 10);
});

test("sampling is deterministic and default construction is inactive", () => {
  assert.equal(fixture({ enabled: undefined }).collector.pending().length, 0);
  assert.equal(fixture({ sampleRate: 0 }).collector.collecting, false);
  assert.equal(fixture({ sampleRate: NaN }).collector.collecting, false);
  assert.equal(isSessionSampled("hello", 0.31), false); // FNV-1a hello = 0x4f9f2cab.
  assert.equal(isSessionSampled("hello", 0.32), true);
  assert.equal(isSessionSampled("hello", NaN), false);
});

test("scene transitions and overlapping pauses never join unrelated frames", () => {
  const f = fixture({ scene: "menu" });
  f.frame(100); f.frame(120);
  f.collector.setScene("battle");
  f.frame(200); f.frame(230);
  f.collector.pause("ad"); f.collector.pause("ad"); f.collector.pause("hidden");
  f.frame(10_000);
  f.collector.resume("ad");
  assert.equal(f.collector.collecting, false);
  f.collector.resume("hidden");
  f.frame(20_000); f.frame(20_040);
  f.collector.closeWindow();
  const windows = f.collector.pending().filter(event => event.type === "_sdk_perf_window");
  assert.deepEqual(windows.map(event => [event.payload.scene, event.payload.interval_sum_ms]), [["menu", 20], ["battle", 30], ["battle", 40]]);
});

test("first/regular windows, partial exits and exhaustion are explicit", () => {
  const f = fixture({ firstWindowMs: 30, windowMs: 60, maxWindows: 2 });
  assert.equal(f.frame(100), false);
  assert.equal(f.frame(130), true);
  f.collector.closeWindow("interval");
  assert.equal(f.frame(160), false);
  assert.equal(f.frame(180), false);
  f.collector.dispose();
  const windows = f.collector.pending().filter(event => event.type === "_sdk_perf_window");
  assert.equal(windows[0].payload.partial, false);
  assert.equal(windows[1].payload.partial, true);
  assert.equal(windows[1].payload.close_reason, "budget_exhausted");
  assert.equal(f.collector.status().budgetExhausted, true);
  f.frame(500);
  f.collector.dispose();
  assert.equal(f.collector.pending().length, 3);
});

test("regular window boundaries preserve the interval that contains a following stall", () => {
  const f = fixture({ firstWindowMs: 20, windowMs: 60 });
  f.frame(100); f.frame(120);
  f.collector.closeWindow("interval");
  assert.equal(f.frame(220), true);
  f.collector.closeWindow("interval");
  const windows = f.collector.pending().filter(event => event.type === "_sdk_perf_window");
  assert.deepEqual(windows.map(event => event.payload.interval_sum_ms), [20, 100]);
  assert.equal(windows[1].payload.over_50ms_count, 1);
});

test("long tasks from an earlier scene are not attributed to the current scene", () => {
  const f = fixture();
  f.time(200); f.collector.setScene("battle");
  f.collector.longTask(100, 80);
  f.collector.longTask(210, 70);
  f.collector.longTask(220, NaN);
  f.collector.closeWindow();
  const payload = f.collector.pending().at(-1)!.payload;
  assert.equal(payload.long_task_count, 1);
  assert.equal(payload.long_task_sum_ms, 70);
  assert.equal(payload.unattributed_long_task_count, 1);
});

test("repeated faults retain occurrence counts while detail events are capped", () => {
  const f = fixture({ maxFaults: 2 });
  const error = { name: "TypeError", message: "broken ga_live_secret ga_test_s1 ga_admin_s2 ga_org_s3 ga_setup_s4 ga_game_s5 Bearer token", stack: "at https://game.test/a.js?token=secret#value:1" };
  for (let i = 0; i < 100; i++) f.collector.error("error", error);
  f.collector.closeWindow();
  for (let i = 0; i < 10; i++) f.collector.error("error", error);
  f.collector.closeWindow();
  const details = f.collector.pending().filter(event => event.type === "_sdk_perf_fault");
  assert.deepEqual(details.map(event => event.payload.count_delta), [1, 99]);
  assert.doesNotMatch(JSON.stringify(details), /ga_live_secret|ga_test_s1|ga_admin_s2|ga_org_s3|ga_setup_s4|ga_game_s5|Bearer token|token=secret/);
  const windows = f.collector.pending().filter(event => event.type === "_sdk_perf_window");
  assert.deepEqual(windows.map(event => event.payload.runtime_error_count), [100, 10]);
  assert.equal(windows[1].payload.suppressed_fault_count, 10);
});

test("errors with throwing getters and Unicode cannot break collection or exceed byte limits", () => {
  const f = fixture();
  f.collector.error("error", { get message() { throw new Error("getter failed"); } });
  f.collector.error("error", { name: "错".repeat(80), message: "错".repeat(300), stack: "错".repeat(1200) });
  const details = f.collector.pending().filter(event => event.type === "_sdk_perf_fault");
  assert.equal(details.length, 2);
  assert.ok(details.every(event => Buffer.byteLength(JSON.stringify(event)) <= 4096));
});

test("startup stays anchored to monitor creation even after scene and window changes", () => {
  const f = fixture();
  f.time(500); f.collector.setScene("battle");
  f.time(700); f.collector.markReady(); f.collector.markReady();
  const event = f.collector.pending().find(event => event.type === "_sdk_perf_loading")!;
  assert.equal(event.payload.duration_ms, 600);
  assert.equal(event.payload.measurement_scope, "monitor_to_ready");
  f.collector.startLoading("level");
  f.collector.pause("ad"); f.time(1000); f.collector.resume("ad"); f.collector.endLoading("level");
  assert.equal(f.collector.pending().at(-1)!.payload.crossed_pause, true);
  const boot = fixture({ bootStartMs: 0 });
  boot.time(1000); boot.collector.markReady();
  assert.equal(boot.collector.pending().at(-1)!.payload.duration_ms, 1000);
  const invalidBoot = fixture({ bootStartMs: NaN });
  invalidBoot.time(200); invalidBoot.collector.markReady();
  assert.equal(invalidBoot.collector.pending().at(-1)!.payload.measurement_scope, "monitor_to_ready");
});

test("pending records are immutable, bounded, and retain IDs until explicit settlement", () => {
  const f = fixture({ firstWindowMs: 1, windowMs: 1 });
  const env = f.collector.pending()[0];
  assert.throws(() => { (env.payload as Record<string, unknown>).scene = "changed"; });
  assert.equal(f.collector.pending()[0].id, env.id);
  f.collector.settle(env.id, true);
  f.collector.settle(env.id, true);
  for (let i = 0; i < 100; i++) { f.frame(i * 10 + 100); f.frame(i * 10 + 101); f.collector.closeWindow("interval"); }
  assert.equal(f.collector.status().windows, 20);
  assert.ok(f.collector.pending().length <= 32);
  assert.equal(f.collector.status().acceptedBySink, 1);
  assert.equal(new Set(f.collector.pending().map(event => event.id)).size, f.collector.pending().length);
});
