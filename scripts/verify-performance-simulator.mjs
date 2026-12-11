// Verify captured app output; no device launches or synthetic frame injection.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve, join } from "node:path";
const dir = resolve(process.argv[2] ?? ".build/performance/simulator");
const results = [];
for (const [name, count, frameSource] of [["ios", 8, "display"], ["android", 7, "display"], ["godot-ios", 8, "engine"], ["godot-android", 8, "engine"]]) {
  const hashes = {};
  const load = suffix => {
    const path = `${name}-${suffix}.json`, raw = readFileSync(join(dir, path));
    hashes[path] = createHash("sha256").update(raw).digest("hex");
    return JSON.parse(raw);
  };
  const suite = load("suite");
  assert.equal(suite.phase, "SUITE PASS", name);
  assert.equal(suite.checks.length, count, name);
  assert(suite.checks.every(c => c.passed === true), name);
  const histories = [...suite.history, suite.events];
  for (const events of histories) {
    assert.equal(new Set(events.map(e => e.id)).size, events.length, `${name}: duplicate events`);
    for (const event of events) {
      assert.equal(event.payload.frame_source, frameSource, name);
      assert(Buffer.byteLength(JSON.stringify(event)) <= 4096, `${name}: oversize event`);
      if (event.type !== "_sdk_perf_window") continue;
      const p = event.payload;
      assert.equal(Array.from({length:32}, (_, i) => p[`hist_${String(i).padStart(2,"0")}`]).reduce((a,b)=>a+b,0), p.interval_count, `${name}: histogram`);
    }
  }
  const pausedAd = load("background-ad"), resumedAd = load("resumed-ad");
  assert(pausedAd.active && !pausedAd.collecting && resumedAd.active && !resumedAd.collecting, `${name}: ad + host pause overlap`);
  assert.deepEqual(pausedAd.events, resumedAd.events, `${name}: events while ad-paused`);
  const background = load("background"), resumed = load("resumed"), final = load("final");
  assert(background.active && !background.collecting, `${name}: host pause`);
  assert(resumed.active && resumed.collecting, `${name}: host resume`);
  assert(resumed.time - background.time >= 1, `${name}: background dwell`);
  assert.deepEqual(final.events.slice(0, background.events.length), background.events, `${name}: same monitor across background`);
  assert(background.events.some(e => e.payload.close_reason === "pause"), `${name}: pause boundary`);
  const windows = final.events.slice(background.events.length).filter(e => e.type === "_sdk_perf_window");
  assert(windows.reduce((sum,e)=>sum+e.payload.interval_count,0) > 20, `${name}: real resumed frames`);
  assert(windows.every(e => e.payload.unclassified_large_gap_count === 0 && e.payload.interval_max_ms < 1000), `${name}: background gap counted as frame`);
  results.push({ platform: name, suiteChecks: suite.checks, adBackgroundOverlap: "PASS", hostBackgroundResume: "PASS", backgroundCaptureToResumedCaptureSeconds: resumed.time-background.time,
    resumedIntervals: windows.reduce((sum,e)=>sum+e.payload.interval_count,0), resumedMaxIntervalMs: Math.max(...windows.map(e=>e.payload.interval_max_ms)), evidenceSha256: hashes });
}
console.log(JSON.stringify({ scope: "Simulator host correctness, not device performance profiling or production delivery", results }, null, 2));
