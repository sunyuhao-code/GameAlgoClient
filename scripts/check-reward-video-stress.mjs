import assert from "node:assert/strict";
import { RewardVideoManager } from "../rest-api/src/reward-video-manager.ts";

// Fault-injection stress of the SDK state machine. No ads, devices, networking,
// or real-time 120-second waits are involved. It does not measure native SDK QPS.
const args = new Map();
for (let index = 2; index < process.argv.length; index += 2) {
  assert.match(process.argv[index], /^--(?:rounds|seed|burst)$/);
  args.set(process.argv[index].slice(2), Number(process.argv[index + 1]));
}
const rounds = args.get("rounds") ?? 5000;
const seed = args.get("seed") ?? 20261209;
const burstSize = args.get("burst") ?? 8;
for (const [name, value] of Object.entries({ rounds, seed, burstSize })) {
  assert.ok(Number.isSafeInteger(value) && value >= 0, `${name} must be a nonnegative safe integer`);
}
let randomState = seed >>> 0;
const callbackFailures = [];
function observe(callback) {
  return (...values) => {
    try { return callback(...values); }
    catch (error) {
      if (callbackFailures.length < 10) callbackFailures.push(error);
      throw error;
    }
  };
}
function randomInt(max) {
  randomState += 0x6D2B79F5;
  let value = randomState;
  value = Math.imul(value ^ value >>> 15, value | 1);
  value ^= value + Math.imul(value ^ value >>> 7, value | 61);
  return ((value ^ value >>> 14) >>> 0) % max;
}
async function drain() {
  for (let index = 0; index < 24; index++) await Promise.resolve();
  if (callbackFailures.length) throw new AggregateError(callbackFailures, "SDK callback assertions failed (the SDK may have isolated the original exception)");
}
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const peak = { timers: 0, nativeInstances: 0, nativeListeners: 0, abortListeners: 0, waiters: 0, cleanups: 0, slots: 0 };
class Clock {
  now = 1000;
  timers = new Map();
  nextId = 1;
  setTimeout = (callback, delay = 0, ...values) => {
    const handle = { id: this.nextId++, unref() { return this; } };
    this.timers.set(handle.id, { at: this.now + Math.max(0, Number(delay) || 0), callback: () => callback(...values) });
    peak.timers = Math.max(peak.timers, this.timers.size);
    return handle;
  };
  clearTimeout = handle => { this.timers.delete(typeof handle === "number" ? handle : handle?.id); };
  async tick(milliseconds) {
    const end = this.now + milliseconds;
    let executions = 0;
    for (;;) {
      const next = [...this.timers].filter(([, timer]) => timer.at <= end).sort((left, right) => left[1].at - right[1].at || left[0] - right[0])[0];
      if (!next) break;
      assert.ok(++executions <= 10000, "unexpected self-rescheduling timer loop");
      const [id, timer] = next;
      this.now = timer.at;
      this.timers.delete(id);
      timer.callback();
      await drain();
    }
    this.now = end;
    await drain();
  }
}
const clock = new Clock();
const originalSetTimeout = globalThis.setTimeout;
const originalClearTimeout = globalThis.clearTimeout;
globalThis.setTimeout = clock.setTimeout;
globalThis.clearTimeout = clock.clearTimeout;

const placement = `gap_${"a".repeat(32)}`;
const allAds = new Set();
const abortListeners = new Set();
const records = new Map();
const lateCloses = [];
const counters = { requests: 0, views: 0, rewards: 0, failures: 0, busyRejections: 0, created: 0, destroyed: 0, closeEvents: 0, lateCloseEvents: 0, concurrentBursts: 0, managerRestarts: 0 };
const counts = Object.create(null);
let plan;
let currentAd;
let managers;
let ticketSequence = 0;
let cycleTickets = [];

function nativeListenerCount() {
  return [...allAds].reduce((sum, ad) => sum + ad.loads.size + ad.closes.size + ad.errors.size, 0);
}
function discardRetired(ad) {
  if (ad.destroyed && ad.loads.size + ad.closes.size + ad.errors.size === 0) allAds.delete(ad);
}
function emitClose(ad, result) {
  ad.active = false;
  counters.closeEvents++;
  for (const callback of [...ad.closes]) callback(result);
}
function emitError(ad, error) {
  ad.active = false;
  for (const callback of [...ad.errors]) callback(error);
}
const busyError = { errCode: 1003, errMsg: "ad already pending or showing" };
const host = {
  createRewardedVideoAd({ adUnitId }) {
    assert.equal([...allAds].filter(ad => !ad.destroyed).length, 0, "two native singleton instances exist simultaneously");
    counters.created++;
    const ad = {
      adUnitId, destroyed: false, active: false,
      loads: new Set(), closes: new Set(), errors: new Set(),
      load() {
        assert.equal(ad.destroyed, false, "load on retired ad");
        plan.loads++;
        if (plan.mode.startsWith("load_") || (plan.mode === "late_reject_then_reload" && plan.loads > 1)) return plan.nativeLoad.promise;
        return Promise.resolve();
      },
      show() {
        assert.equal(ad.destroyed, false, "show on retired ad");
        assert.equal(ad.active, false, "concurrent native show on the singleton");
        assert.equal([...allAds].filter(candidate => candidate.active).length, 0, "two native ads active simultaneously");
        ad.active = true;
        plan.shows++;
        if (plan.mode === "busy_reject") {
          ad.active = false;
          return Promise.reject(busyError);
        }
        if (plan.mode === "ordinary_retry" && plan.shows === 1) {
          ad.active = false;
          plan.failedAttemptCloses = [...ad.closes];
          return Promise.reject(new Error("cached ad unavailable"));
        }
        if (plan.mode === "late_reject_then_reload") {
          return plan.shows === 1 ? plan.nativeShow.promise : Promise.resolve();
        }
        if (plan.mode === "busy_event_sync") {
          emitError(ad, busyError);
          return plan.nativeShow.promise;
        }
        if (plan.mode === "close_sync_pending") {
          emitClose(ad, { isEnded: true, trackId: `sync-${ticketSequence}` });
          return plan.nativeShow.promise;
        }
        if (["show_timeout", "error_then_show_timeout", "show_abort", "busy_event_pending", "pending_background_hard", "long_active_background", "foreground_before_resolve", "close_while_pending"].includes(plan.mode)) {
          return plan.nativeShow.promise;
        }
        return Promise.resolve();
      },
      onLoad(callback) { ad.loads.add(callback); },
      offLoad(callback) { ad.loads.delete(callback); discardRetired(ad); },
      onClose(callback) { ad.closes.add(callback); },
      offClose(callback) { ad.closes.delete(callback); discardRetired(ad); },
      onError(callback) { ad.errors.add(callback); },
      offError(callback) { ad.errors.delete(callback); discardRetired(ad); },
      destroy() {
        assert.equal(ad.destroyed, false, "native destroy called twice");
        counters.destroyed++;
        ad.active = false;
        ad.destroyed = true;
        discardRetired(ad);
      },
    };
    for (const method of ["load", "show", "destroy", "onLoad", "offLoad", "onClose", "offClose", "onError", "offError"]) {
      ad[method] = observe(ad[method]);
    }
    allAds.add(ad);
    currentAd = ad;
    return ad;
  },
};
host.createRewardedVideoAd = observe(host.createRewardedVideoAd);
function findRecord(payload) {
  const record = records.get(payload.ticket);
  assert.ok(record, `late telemetry from an already completed request: ${payload.ticket}`);
  return record;
}
function newManager() {
  return new RewardVideoManager({
    host: () => host,
    now: () => clock.now,
    closeId: values => values[0]?.trackId,
    report: observe((_placement, payload) => {
      const record = findRecord(payload);
      assert.equal(++record.views, 1, `duplicate ad_view for request ${record.ticket}`);
      assert.equal(record.abandoned, false, `abandoned request emitted ad_view: ${record.ticket}`);
      counters.views++;
      return true;
    }),
    reportFail: observe((_placement, payload) => {
      const record = findRecord(payload);
      assert.equal(++record.failures, 1, `duplicate ad_fail for request ${record.ticket}`);
      counters.failures++;
      return true;
    }),
  });
}
function trackedController() {
  const controller = new AbortController();
  return {
    abort: reason => controller.abort(reason),
    signal: {
      get aborted() { return controller.signal.aborted; },
      get reason() { return controller.signal.reason; },
      addEventListener(type, listener, options) {
        if (type === "abort") abortListeners.add(listener);
        controller.signal.addEventListener(type, listener, options);
      },
      removeEventListener(type, listener) {
        if (type === "abort") abortListeners.delete(listener);
        controller.signal.removeEventListener(type, listener);
      },
    },
  };
}
function snapshot() {
  // Test-only inspection of TS-private fields verifies cancellation/ownership
  // retention without adding diagnostics APIs to the production SDK.
  const pools = managers.map(manager => manager.rewardVideoAds);
  const state = {
    timers: clock.timers.size,
    nativeInstances: [...allAds].filter(ad => !ad.destroyed).length,
    nativeListeners: nativeListenerCount(),
    abortListeners: abortListeners.size,
    waiters: pools.reduce((sum, pool) => sum + pool.waiting.size, 0),
    cleanups: managers.reduce((sum, manager) => sum + manager.rewardVideoCleanups.size, 0),
    slots: new Set(pools.flatMap(pool => [...pool.slots])).size,
  };
  for (const key of Object.keys(peak)) peak[key] = Math.max(peak[key], state[key]);
  assert.ok(state.nativeInstances <= 1 && state.slots <= 1, "singleton ownership exceeded one instance/slot");
  assert.ok(state.cleanups <= 1 && state.waiters <= 1, "per-host request waiters/cleanup closures accumulated");
  assert.ok(state.nativeListeners <= 9, "native listeners accumulated across requests");
  assert.ok(state.abortListeners <= 1, "abort listeners accumulated across requests");
  assert.ok(state.timers <= 3, "SDK timers accumulated across requests");
  return state;
}
function setPlan(mode) {
  plan = { mode, loads: 0, shows: 0, nativeLoad: deferred(), nativeShow: deferred() };
}
function start(manager, options = {}) {
  const ticket = ++ticketSequence;
  const record = { ticket, views: 0, rewards: 0, failures: 0, errors: 0, abandoned: false, settled: false };
  records.set(ticket, record);
  cycleTickets.push(ticket);
  counters.requests++;
  const promise = manager.showRewardVideoAd(placement, {
    adUnitId: "stress-unit", loadTimeoutMs: 15_000,
    onClose: observe(result => {
      assert.equal(record.abandoned, false, `abandoned request received close callback: ${ticket}`);
      assert.equal(++record.rewards, 1, `duplicate business close: ${ticket}`);
      if (result?.isEnded) counters.rewards++;
    }),
    onError: observe(() => { assert.equal(++record.errors, 1, `duplicate business error: ${ticket}`); }),
    ...options,
  }, { ticket });
  // Observe rejection immediately; the stress runner decides which outcomes are expected.
  record.outcome = promise.then(() => { record.settled = true; return { ok: true }; }, error => { record.settled = true; return { ok: false, error }; });
  return record;
}
async function complete(record, ok) {
  await drain();
  assert.equal(record.settled, true, `request ${record.ticket} did not settle after its terminal event`);
  const result = await record.outcome;
  if (ok !== undefined) assert.equal(result.ok, ok, `unexpected request outcome: ${String(result.error)}`);
  return result;
}
async function burst(owner) {
  const requests = Array.from({ length: burstSize }, (_, index) => start(managers[index % 2], { adUnitId: index % 3 === 0 ? "conflicting-unit" : "stress-unit" }));
  await drain();
  for (const record of requests) {
    const result = await complete(record, false);
    assert.match(String(result.error), /busy/);
    assert.equal(record.failures, 1);
    assert.equal(record.views, 0);
    counters.busyRejections++;
  }
  counters.concurrentBursts++;
  assert.equal(owner.settled, owner.expectedSettled ?? false);
  snapshot();
}
function saveCloses(ad = currentAd) { return [...ad.closes]; }
function late(callbacks) {
  for (const callback of callbacks) {
    counters.lateCloseEvents++;
    callback({ isEnded: true, trackId: `late-${counters.lateCloseEvents}` });
  }
}
async function healthy(manager) {
  setPlan("success");
  const record = start(manager);
  await complete(record, true);
  const callbacks = saveCloses();
  emitClose(currentAd, { isEnded: true, trackId: `healthy-${record.ticket}` });
  late(callbacks);
  assert.equal(record.views, 1);
  assert.equal(record.rewards, 1);
  assert.equal(record.failures, 0);
  return callbacks;
}
async function restart() {
  for (const manager of managers) manager.close();
  await drain();
  assert.deepEqual(snapshot(), { timers: 0, nativeInstances: 0, nativeListeners: 0, abortListeners: 0, waiters: 0, cleanups: 0, slots: 0 });
  assert.equal(allAds.size, 0, "retired native ads still retain SDK listeners");
  counters.managerRestarts++;
  managers = [newManager(), newManager()];
}

const scenarios = [
  "success", "load_timeout", "load_abort", "show_timeout", "show_abort",
  "busy_reject", "busy_event_pending", "busy_event_sync", "busy_event_resolved",
  "missed_close_foreground", "missed_close_hard", "pending_background_hard",
  "long_active_background", "foreground_before_resolve", "ordinary_retry", "close_sync_pending",
  "close_while_pending", "error_then_show_timeout", "late_reject_then_reload",
];
assert.ok(rounds >= scenarios.length, `rounds must cover the ${scenarios.length} required scenarios`);
let activeScenario;
let round;
const startedAt = performance.now();
try {
  managers = [newManager(), newManager()];
  for (round = 0; round < rounds; round++) {
    activeScenario = scenarios[round < scenarios.length ? round : randomInt(scenarios.length)];
    counts[activeScenario] = (counts[activeScenario] ?? 0) + 1;
    cycleTickets = [];
    const manager = managers[randomInt(2)];
    const other = managers[managers.indexOf(manager) ^ 1];
    const controller = trackedController();
    setPlan(activeScenario);
    const oldPlan = plan;
    const record = start(manager, { signal: controller.signal });
    await drain();
    const oldAd = currentAd;
    const oldCloses = saveCloses();
    snapshot();

    if (["success", "ordinary_retry", "close_sync_pending", "long_active_background", "late_reject_then_reload"].includes(activeScenario)) {
      if (activeScenario === "long_active_background") {
        manager.notifyBackground();
        await clock.tick(60_000 + randomInt(20_000));
        await burst(record);
        assert.equal(oldAd.destroyed, false, "legitimate long fullscreen ad was destroyed");
      } else if (activeScenario === "late_reject_then_reload") {
        manager.notifyBackground();
        await clock.tick(119_000);
        oldAd.active = false;
        oldPlan.nativeShow.reject(new Error("late cache invalidation"));
        await drain();
        assert.equal(oldPlan.loads, 2, "late rejection did not enter retry loading");
        await clock.tick(1000);
        await burst(record);
        assert.equal(oldAd.destroyed, false, "previous show timestamp retired a current retry load");
        oldPlan.nativeLoad.resolve();
        await complete(record, true);
      } else if (activeScenario !== "close_sync_pending") {
        await complete(record, true);
        record.expectedSettled = true;
        await burst(record);
      }
      if (activeScenario !== "close_sync_pending") {
        if (oldPlan.failedAttemptCloses) late(oldPlan.failedAttemptCloses);
        emitClose(oldAd, { isEnded: true, trackId: `real-${record.ticket}` });
      }
      await complete(record, true);
      assert.equal(record.views, 1);
      assert.equal(record.rewards, 1);
      assert.equal(record.failures, 0);
      if (activeScenario === "ordinary_retry") assert.equal(oldPlan.shows, 2);
      late(oldCloses);
    } else {
      record.abandoned = true;
      if (["load_timeout", "load_abort", "show_timeout", "error_then_show_timeout", "show_abort", "pending_background_hard", "foreground_before_resolve", "close_while_pending", "busy_event_pending"].includes(activeScenario)) {
        await burst(record);
      }
      if (activeScenario === "error_then_show_timeout") emitError(oldAd, { errCode: 1004, errMsg: "no fill" });
      if (activeScenario.endsWith("_timeout")) {
        await clock.tick(14_999);
        assert.equal(record.settled, false, "request timed out before its configured deadline");
        await clock.tick(1);
        const result = await complete(record, false);
        assert.match(String(result.error), /timed out/);
      } else if (activeScenario.endsWith("_abort")) {
        if (randomInt(2)) manager.notifyBackground();
        controller.abort("stress_cancel");
        const result = await complete(record, false);
        assert.equal(result.error.name, "AbortError");
      } else if (activeScenario === "busy_reject") {
        await complete(record, false);
        assert.equal(oldPlan.shows, 1);
      } else if (["busy_event_pending", "busy_event_resolved", "busy_event_sync"].includes(activeScenario)) {
        if (activeScenario !== "busy_event_sync") {
          if (randomInt(2)) manager.notifyBackground();
          emitError(oldAd, busyError);
        }
        await complete(record);
        assert.equal(record.errors, 1, "fatal native error was not delivered immediately");
        assert.equal(oldPlan.shows, 1);
      } else if (activeScenario === "close_while_pending") {
        manager.close();
        await complete(record, false);
        managers[managers.indexOf(manager)] = newManager();
      } else if (activeScenario === "missed_close_foreground" || activeScenario === "foreground_before_resolve") {
        manager.notifyBackground();
        await clock.tick(randomInt(200));
        other.notifyForeground();
        if (activeScenario === "foreground_before_resolve") {
          await clock.tick(100 + randomInt(200));
          oldPlan.nativeShow.resolve();
          await complete(record, true);
        }
        const untilGrace = 5000 - (clock.now - [...manager.rewardVideoAds.slots][0].playback.foregroundReturnedAt);
        await clock.tick(untilGrace - 1);
        const blocked = start(other);
        const result = await complete(blocked, false);
        assert.match(String(result.error), /busy/);
        await clock.tick(1);
      } else if (activeScenario === "missed_close_hard" || activeScenario === "pending_background_hard") {
        if (activeScenario === "pending_background_hard") manager.notifyBackground();
        await clock.tick(119_999);
        const blocked = start(other);
        const result = await complete(blocked, false);
        assert.match(String(result.error), /busy/);
        await clock.tick(1);
      } else {
        assert.fail(`unhandled scenario ${activeScenario}`);
      }
      if (!activeScenario.startsWith("missed_close") && !["pending_background_hard", "foreground_before_resolve"].includes(activeScenario)) {
        assert.equal(oldAd.destroyed, true, "failed request did not retire its poisoned/stuck instance");
      }
      const freshCloses = await healthy(other);
      await complete(record);
      late(oldCloses);
      // Late promise settlement must not reopen/reward the abandoned attempt.
      if (randomInt(2)) oldPlan.nativeShow.resolve();
      else oldPlan.nativeShow.reject(new Error("late native show rejection"));
      // Only hang plans expose this promise to the SDK; consume unused test promises.
      void oldPlan.nativeShow.promise.catch(() => {});
      oldPlan.nativeLoad.resolve();
      await drain();
      assert.equal(record.views, 0);
      assert.equal(record.rewards, 0);
      assert.ok(record.failures <= 1);
      lateCloses.push(...oldCloses, ...freshCloses);
    }

    lateCloses.push(...oldCloses);
    while (lateCloses.length > 64) lateCloses.shift();
    if (lateCloses.length) late([lateCloses[randomInt(lateCloses.length)]]);
    await drain();
    const state = snapshot();
    assert.equal(state.waiters, 0, "settled cycles retain cancellation waiters");
    assert.equal(state.cleanups, 0, "settled cycles retain playback cleanup closures");
    assert.equal(state.abortListeners, 0, "settled cycles retain abort listeners");
    assert.equal(state.nativeListeners, 2, "idle reused singleton should retain only its pool load/error listeners");
    for (const ticket of cycleTickets) records.delete(ticket);
    if ((round + 1) % 256 === 0) await restart();
  }
  await restart();
  late(lateCloses);
  lateCloses.length = 0;
  await drain();
  assert.equal(records.size, 0, "test request records accumulated across cycles");
  const final = snapshot();
  assert.equal(counters.views, rounds, "each round must end with exactly one real successful close");
  assert.equal(counters.rewards, rounds, "only real successful closes may grant rewards");
  console.log(JSON.stringify({
    kind: "simulated SDK fault stress (not native or device throughput)", seed, rounds, burstSize,
    elapsedMs: Math.round(performance.now() - startedAt), scenarios: counts, counters,
    peakResources: peak, finalResources: final, testReplayBufferLimit: 64, retainedLateCallbacks: lateCloses.length,
    result: "PASS",
  }, null, 2));
} catch (error) {
  console.error(`Stress failed: seed=${seed}, round=${round}, scenario=${activeScenario}`);
  throw error;
} finally {
  for (const manager of managers ?? []) manager.close();
  globalThis.setTimeout = originalSetTimeout;
  globalThis.clearTimeout = originalClearTimeout;
}
