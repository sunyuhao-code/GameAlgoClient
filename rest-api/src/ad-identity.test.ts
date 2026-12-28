import assert from "node:assert/strict";
import test from "node:test";
import { GameAlgoEventTracker } from "./client.ts";
import type { GameEvent, Platform } from "./types.ts";

function harness(platform: Platform = "web", queueLimit = 1000) {
  const uploaded: GameEvent[] = [];
  let now = Date.parse("2026-11-11T05:00:00.000Z");
  const tracker = new GameAlgoEventTracker({
    platform, sdkVersion: "test", isDebug: true, maxBatchSize: Math.min(20, queueLimit), queueLimit,
    flushIntervalMs: 0, now: () => now,
    uploadEvents: async events => { uploaded.push(...structuredClone(events)); return { ok: true, accepted: events.length }; },
  });
  return { tracker, uploaded, setTime(value: number) { now = value; } };
}

test("Web ads and ordinary gameplay events wait for identity while explicit empty userIds are rejected", async t => {
  const h = harness(); t.after(() => h.tracker.close());
  const session = h.tracker.currentSessionId();
  const payload = { trackId: "original" };
  const levelPayload = { level_id: "stage_1" };
  assert.equal(h.tracker.track("ad_view", {}, { userId: "" }), false);
  assert.equal(h.tracker.track("ad_view", {}, { userId: "   " }), false);
  assert.equal(h.tracker.track("custom", {}, { userId: "" }), false);
  assert.equal(h.tracker.trackLevelStart(levelPayload), true);
  assert.equal(h.tracker.trackMilestone("new_user", "进入第一关"), true);
  assert.equal(h.tracker.trackMilestone("new_user", "进入第一关"), true);
  assert.equal(h.tracker.trackAdPlacement(`gap_${"a".repeat(32)}`, 0, payload), true);
  payload.trackId = "changed";
  levelPayload.level_id = "mutated";
  await h.tracker.flush();
  assert.equal(h.uploaded.length, 0);
  h.setTime(Date.parse("2026-11-11T06:00:00.000Z"));
  h.tracker.identify("restored-user");
  h.tracker.setContextId("current-context");
  await h.tracker.flushUrgent();
  await h.tracker.flush();
  assert.equal(h.uploaded.length, 3);
  const ad = h.uploaded.find(e => e.eventType === "ad_view")!;
  const level = h.uploaded.find(e => e.eventType === "level_start")!;
  const milestones = h.uploaded.filter(e => e.eventType === "milestone");
  assert.equal(milestones.length, 1, "duplicate buffered milestones deduplicate on replay");
  for (const event of [ad, level, milestones[0]]) {
    assert.equal(event.userId, "restored-user");
    assert.equal(event.sessionId, session);
    assert.equal(event.contextId, "current-context");
    assert.equal(event.timestamp, "2026-11-11T05:00:00.000Z");
    assert.equal(event.isDebug, true);
  }
  assert.equal(ad.payload?.trackId, "original");
  assert.equal(level.payload?.level_id, "stage_1");
  assert.equal(milestones[0].payload?.milestonePoint, "进入第一关");
});

test("identity buffering is bounded per lane and preserves buffered ads over ordinary overflow", async t => {
  const tight = harness("web", 2); t.after(() => tight.tracker.close());
  for (let i = 0; i < 3; i++) tight.tracker.trackAdPlacement(`gap_${"a".repeat(32)}`, 0, { trackId: String(i) });
  for (let i = 0; i < 4; i++) tight.tracker.trackLevelStart({ level_id: `L${i}` });
  tight.tracker.identify("real-user"); tight.tracker.setContextId("context");
  await tight.tracker.flushUrgent();
  await tight.tracker.flush();
  assert.deepEqual(tight.uploaded.filter(e => e.eventType === "ad_view").map(e => e.payload?.trackId), ["1", "2"]);

  const bounded = harness("web", 4); t.after(() => bounded.tracker.close());
  for (let i = 0; i < 6; i++) bounded.tracker.trackLevelStart({ level_id: `E${i}` });
  bounded.tracker.identify("real-user"); bounded.tracker.setContextId("context");
  await bounded.tracker.flush();
  assert.deepEqual(bounded.uploaded.map(e => e.payload?.level_id), ["E2", "E3", "E4", "E5"]);
});

test("a new session cannot claim buffered pre-identity events from the earlier session", async t => {
  const h = harness(); t.after(() => h.tracker.close());
  const original = h.tracker.currentSessionId();
  h.tracker.trackAdPlacement(`gap_${"a".repeat(32)}`, 0, { trackId: "old-session" });
  h.tracker.trackMilestone("new_user", "old-milestone");
  h.tracker.newSession("new-session");
  h.tracker.identify("real-user"); h.tracker.setContextId("new-context");
  await h.tracker.flushUrgent();
  await h.tracker.flush();
  assert.equal(h.uploaded.length, 0);
  h.tracker.bindSessionContext(original, "old-context");
  await h.tracker.flushUrgent();
  await h.tracker.flush();
  assert.equal(h.uploaded.length, 2);
  assert.ok(h.uploaded.every(e => e.sessionId === original && e.contextId === "old-context"));
});

test("other clients keep their pre-identity return value and invalid ad inputs are still rejected", t => {
  const h = harness("maker"); t.after(() => h.tracker.close());
  assert.equal(h.tracker.track("custom", {}), false);
  assert.equal(h.tracker.trackLevelStart({ level_id: "1" }), false);
  assert.equal(h.tracker.trackAdPlacement(`gap_${"a".repeat(32)}`, 0), false);
  assert.equal(h.tracker.trackAdPlacement("not-a-gap", 0), false);
});
