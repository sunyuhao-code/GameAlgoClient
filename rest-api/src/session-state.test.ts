import assert from "node:assert/strict";
import test from "node:test";
import { GameAlgoEventTracker } from "./client.ts";
import type { GameAlgoStorage, GameEvent } from "./types.ts";

function createHarness(options: {
  platform?: "web" | "wechat" | "crazygames" | "douyin" | "maker";
  values?: Map<string, string>;
  withSyncStorage?: boolean;
  startAt?: number;
} = {}) {
  let now = options.startAt ?? 10_000;
  let visible = true;
  const values = options.values ?? new Map<string, string>();
  const uploaded: GameEvent[] = [];
  const logs: string[] = [];
  const baseStorage: GameAlgoStorage = {
    getItem: (key) => values.get(key),
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
  };
  const storage = options.withSyncStorage
    ? Object.assign(baseStorage, {
        getSyncItem: (key: string) => values.get(key),
        setSyncItem: (key: string, value: string) => { values.set(key, value); return true; },
        removeSyncItem: (key: string) => { values.delete(key); },
      })
    : baseStorage;

  const tracker = new GameAlgoEventTracker({
    platform: options.platform ?? "web",
    sdkVersion: "test",
    isDebug: false,
    maxBatchSize: 100,
    queueLimit: 1000,
    flushIntervalMs: 0,
    now: () => now,
    storage,
    logger: (message) => logs.push(message),
    persistenceKey: "events",
    uploadEvents: async (events) => {
      uploaded.push(...structuredClone(events));
      return { ok: true, accepted: events.length };
    },
  });
  tracker.setSessionDurationVisibility(() => visible);
  tracker.identify("u1", "s1");
  tracker.setContextId("ctx-1");

  return {
    tracker,
    values,
    uploaded,
    logs,
    advance(ms: number) {
      const steps = Math.floor(ms / 1000);
      const rem = ms % 1000;
      for (let i = 0; i < steps; i++) {
        now += 1000;
        tracker.observeSessionDurationVisibility();
      }
      if (rem > 0) {
        now += rem;
        tracker.observeSessionDurationVisibility();
      }
    },
    setVisible(next: boolean) {
      visible = next;
      tracker.observeSessionDurationVisibility();
    },
    setNow(next: number) {
      now = next;
    },
  };
}

test("setPage tracks currentPage, foreground currentPageDurationMs, playerPhase, and deduplicated 5-item pageTrail", async () => {
  const h = createHarness();
  try {
    h.tracker.setPage("  loading  ", { phase: "loading" });
    h.advance(1000);
    h.tracker.setPage("home", { phase: "lobby" });
    h.advance(1000);
    // Repeated same page keeps dwell duration and updates phase.
    h.tracker.setPage("home", { phase: "onboarding" });
    h.advance(1000);
    // Switching without phase clears stale phase from prior page.
    h.tracker.setPage("shop");
    h.advance(500);
    h.tracker.setPage("battle", { phase: "gameplay" });
    h.advance(1200);
    h.tracker.setPage("ad_revive", { phase: "monetization" });
    h.advance(800);
    // Background time must not accumulate in currentPageDurationMs.
    h.setVisible(false);
    h.advance(20_000);
    h.setVisible(true);
    h.advance(700);
    h.tracker.setPage("settlement", { phase: "settlement" });
    h.advance(600);

    assert.equal(h.tracker.trackSessionEndSnapshot({ reason: "visibility_hidden" }), true);
    await h.tracker.flushUrgent();
    await h.tracker.flush();

    const end = h.uploaded.find((e) => e.eventType === "session_end")!;
    assert.ok(end);
    assert.equal(end.payload?.currentPage, "settlement");
    assert.equal(end.payload?.currentPageDurationMs, 600);
    assert.equal(end.payload?.playerPhase, "settlement");
    assert.deepEqual(end.payload?.pageTrail, ["home", "shop", "battle", "ad_revive", "settlement"]);
  } finally {
    h.tracker.close();
  }
});

test("setPage before ad hide attributes both the hide snapshot and pause dwell time cleanly", async () => {
  const h = createHarness();
  try {
    h.tracker.setPage("battle", { phase: "gameplay" });
    h.advance(2000);
    // Game calls setPage BEFORE showing ad (which triggers host hide).
    h.tracker.setPage("ad_revive", { phase: "monetization" });
    h.advance(100);
    h.setVisible(false);
    assert.equal(h.tracker.trackSessionEndSnapshot({ reason: "taptap_hide" }), true);
    // While hidden for 30s watching ad, dwell time stays paused.
    h.advance(30_000);
    h.setVisible(true);
    h.advance(400);
    assert.equal(h.tracker.trackSessionEndSnapshot({ reason: "pagehide" }), true);

    await h.tracker.flushUrgent();
    await h.tracker.flush();

    const ends = h.uploaded.filter((e) => e.eventType === "session_end");
    assert.equal(ends.length, 2);
    assert.equal(ends[0].payload?.currentPage, "ad_revive");
    assert.equal(ends[0].payload?.playerPhase, "monetization");
    assert.equal(ends[0].payload?.currentPageDurationMs, 100);
    assert.equal(ends[1].payload?.currentPage, "ad_revive");
    assert.equal(ends[1].payload?.currentPageDurationMs, 500);
  } finally {
    h.tracker.close();
  }
});

test("setSessionState and clearSessionState enforce flat scalars, key regex, 16-key and 1024-byte UTF-8 caps", async () => {
  const h = createHarness();
  try {
    h.tracker.setSessionState({
      gold: 420,
      is_vip: true,
      mode: "endless",
      longText: "a".repeat(80),
      bad_nan: Number.NaN,
      bad_inf: Number.POSITIVE_INFINITY,
      bad_obj: { nested: 1 } as unknown as string,
      bad_arr: [1, 2] as unknown as string,
      "1invalid": "no",
      "bad-key": "no",
    });

    h.tracker.trackSessionEnd();
    await h.tracker.flushUrgent();
    await h.tracker.flush();
    const first = h.uploaded.at(-1)!;
    assert.deepEqual(first.payload?.customState, {
      gold: 420,
      is_vip: true,
      mode: "endless",
      longText: "a".repeat(64),
    });

    // Test null deletion, clearSessionState(keys), 16-key cap, and 1024-byte cap.
    h.tracker.newSession("s2");
    h.tracker.setContextId("ctx-2");
    const sixteen: Record<string, number> = {};
    for (let i = 1; i <= 18; i++) sixteen[`k${i}`] = i;
    h.tracker.setSessionState(sixteen);
    h.tracker.setSessionState({ k1: null, k17: 17 });
    h.tracker.clearSessionState(["k2"]);
    h.tracker.trackSessionEnd();
    await h.tracker.flushUrgent();
    await h.tracker.flush();
    const second = h.uploaded.find((e) => e.sessionId === "s2" && e.eventType === "session_end")!;
    const secondCustom = second.payload?.customState as Record<string, unknown>;
    assert.equal(Object.keys(secondCustom).length, 15);
    assert.equal(secondCustom.k1, undefined);
    assert.equal(secondCustom.k2, undefined);
    assert.equal(secondCustom.k17, 17);
    assert.equal(secondCustom.k18, undefined);

    // Byte budget cap (1024 UTF-8 bytes) drops oversized entries without throwing.
    h.tracker.newSession("s3");
    h.tracker.setContextId("ctx-3");
    const heavy: Record<string, string> = {};
    for (let i = 1; i <= 16; i++) heavy[`p_${i}`] = "中".repeat(30); // 90 UTF-8 bytes each
    h.tracker.setSessionState(heavy);
    h.tracker.trackSessionEnd();
    await h.tracker.flushUrgent();
    await h.tracker.flush();
    const third = h.uploaded.find((e) => e.sessionId === "s3" && e.eventType === "session_end")!;
    const encodedBytes = new TextEncoder().encode(JSON.stringify(third.payload?.customState)).byteLength;
    assert.ok(encodedBytes <= 1024, `expected <= 1024 bytes, got ${encodedBytes}`);
    assert.ok(Object.keys(third.payload?.customState as Record<string, unknown>).length >= 10);

    // clearSessionState() with no args removes all keys.
    h.tracker.clearSessionState();
    h.tracker.trackSessionEndSnapshot({ reason: "after_clear" });
    await h.tracker.flushUrgent();
    const fourth = h.uploaded.at(-1)!;
    assert.equal(fourth.payload?.customState, undefined);
  } finally {
    h.tracker.close();
  }
});

test("sessionCounters auto-aggregate standard events and reset cleanly across newSession", async () => {
  const h = createHarness();
  try {
    h.tracker.setPage("battle", { phase: "gameplay" });
    h.tracker.setSessionState({ gold: 50 });
    assert.equal(h.tracker.trackLevelStart({ level_attempt_id: "a1" }), true);
    assert.equal(h.tracker.trackLevelEnd({ level_attempt_id: "a1", result: "win" }), true);
    assert.equal(h.tracker.trackLevelStart({ level_attempt_id: "a2" }), true);
    assert.equal(h.tracker.trackLevelEnd({ level_attempt_id: "a2", result: "lose" }), true);
    assert.equal(h.tracker.trackLevelStart({ level_attempt_id: "a3" }), true);
    assert.equal(h.tracker.trackLevelEnd({ level_attempt_id: "a3", result: "quit" }), true);
    assert.equal(h.tracker.trackAdPlacement("gap_0123456789abcdef0123456789abcdef", 0.12, "taptap"), true);
    assert.equal(h.tracker.trackPurchase("pack_1", 6, "CNY"), true);
    h.advance(1000);

    // newSession emits old session_end with old state, then resets everything for s2.
    h.tracker.newSession("s2");
    h.tracker.setContextId("ctx-2");
    h.advance(500);
    h.tracker.trackSessionEnd();
    await h.tracker.flushUrgent();
    await h.tracker.flush();

    const oldEnd = h.uploaded.find((e) => e.sessionId === "s1" && e.eventType === "session_end")!;
    assert.equal(oldEnd.payload?.currentPage, "battle");
    assert.equal(oldEnd.payload?.currentPageDurationMs, 1000);
    assert.deepEqual(oldEnd.payload?.sessionCounters, {
      levelsStarted: 3,
      levelsCompleted: 1,
      levelsFailed: 1,
      adsViewed: 1,
      purchases: 1,
    });
    assert.deepEqual(oldEnd.payload?.customState, { gold: 50 });

    const newEnd = h.uploaded.find((e) => e.sessionId === "s2" && e.eventType === "session_end")!;
    assert.equal(newEnd.payload?.currentPage, undefined);
    assert.equal(newEnd.payload?.playerPhase, undefined);
    assert.equal(newEnd.payload?.pageTrail, undefined);
    assert.equal(newEnd.payload?.sessionCounters, undefined);
    assert.equal(newEnd.payload?.customState, undefined);
  } finally {
    h.tracker.close();
  }
});

test("crash recovery checkpoint preserves last page, phase, trail, counters, and customState", async () => {
  const values = new Map<string, string>();
  const first = createHarness({ values, withSyncStorage: true, startAt: 20_000 });
  first.tracker.setPage("home", { phase: "lobby" });
  first.advance(2000);
  first.tracker.setPage("boss_room", { phase: "gameplay" });
  first.tracker.setSessionState({ boss_hp: 45, revived: true });
  first.tracker.trackLevelStart({ level_attempt_id: "b1" });
  first.advance(2000);
  // Crash without hide/pagehide/trackSessionEnd.
  first.tracker.close();

  const second = createHarness({ values, withSyncStorage: true, startAt: 50_000 });
  try {
    second.tracker.identify("u1", "s2");
    second.tracker.setContextId("ctx-2");
    await second.tracker.waitForRestore();
    await second.tracker.flushUrgent();
    await second.tracker.flush();

    const recovered = second.uploaded.find((e) => e.eventType === "session_end" && e.payload?.reason === "crash_recovery");
    assert.ok(recovered, "expected crash_recovery session_end");
    assert.equal(recovered.sessionId, "s1");
    assert.equal(recovered.payload?.currentPage, "boss_room");
    assert.equal(recovered.payload?.previousPage, "home");
    assert.equal(recovered.payload?.playerPhase, "gameplay");
    assert.equal(recovered.payload?.snapshotSeq, 1);
    assert.equal(recovered.payload?.sessionSeq, 1);
    assert.deepEqual(recovered.payload?.pageTrail, ["home", "boss_room"]);
    assert.deepEqual(recovered.payload?.customState, { boss_hp: 45, revived: true });
    assert.deepEqual(recovered.payload?.sessionCounters, {
      levelsStarted: 1,
      levelsCompleted: 0,
      levelsFailed: 0,
      adsViewed: 0,
      purchases: 0,
    });
  } finally {
    second.tracker.close();
  }
});

test("snapshotSeq increments monotonically per session and previousPage tracks the prior page", async () => {
  const h = createHarness();
  try {
    h.tracker.setPage("首页", { phase: "lobby" });
    h.advance(1000);
    h.tracker.trackSessionEndSnapshot({ reason: "visibility_hidden" });

    h.tracker.setPage("局内战斗", { phase: "gameplay" });
    h.advance(2000);
    h.tracker.setPage("复活广告", { phase: "monetization" });
    h.advance(1000);
    h.tracker.trackSessionEndSnapshot({ reason: "visibility_hidden" });

    h.tracker.newSession("s2");
    h.tracker.setContextId("ctx-2");
    h.tracker.setPage("首页", { phase: "lobby" });
    h.advance(1000);
    h.tracker.trackSessionEnd({ reason: "manual" });

    await h.tracker.flushUrgent();
    await h.tracker.flush();

    const ends = h.uploaded.filter((e) => e.eventType === "session_end");
    const s1Snapshots = ends.filter((e) => e.sessionId === "s1" && e.payload?.reason === "visibility_hidden");
    assert.equal(s1Snapshots.length, 2);
    assert.equal(s1Snapshots[0].payload?.snapshotSeq, 1);
    assert.equal(s1Snapshots[0].payload?.sessionSeq, 1);
    assert.equal(s1Snapshots[0].payload?.previousPage, undefined);
    assert.equal(s1Snapshots[1].payload?.snapshotSeq, 2);
    assert.equal(s1Snapshots[1].payload?.sessionSeq, 1);
    assert.equal(s1Snapshots[1].payload?.currentPage, "复活广告");
    assert.equal(s1Snapshots[1].payload?.previousPage, "局内战斗");

    const s2End = ends.find((e) => e.sessionId === "s2");
    assert.ok(s2End);
    assert.equal(s2End.payload?.snapshotSeq, 1);
    assert.equal(s2End.payload?.sessionSeq, 2);
    assert.equal(s2End.payload?.previousPage, undefined);
  } finally {
    h.tracker.close();
  }
});
