// Share native ad ownership and playback locks across clients of the same host.
export type RewardVideoCallback = (...values: unknown[]) => void;
export type NativeRewardVideoAd = {
  load?: () => unknown;
  show: () => unknown;
  onLoad?: (callback: RewardVideoCallback) => void;
  offLoad?: (callback: RewardVideoCallback) => void;
  onClose: (callback: RewardVideoCallback) => void;
  offClose?: (callback: RewardVideoCallback) => void;
  onError?: (callback: RewardVideoCallback) => void;
  offError?: (callback: RewardVideoCallback) => void;
  destroy?: () => void;
};
export type RewardVideoOrientation = "portrait" | "landscape";
export type RewardVideoCreateOptions = {
  adUnitId?: string;
  orientation?: RewardVideoOrientation;
};
export type RewardVideoAdUnitPolicy = {
  allowOmittedAdUnitId?: boolean;
  allowOrientation?: boolean;
};
export type RewardVideoSlotSpec = {
  key: string;
  createOptions: RewardVideoCreateOptions;
};
export type RewardVideoHost<TOptions extends RewardVideoCreateOptions = RewardVideoCreateOptions> = {
  createRewardedVideoAd: (options: TOptions) => NativeRewardVideoAd;
};
type LoadResult = { ok: true } | { ok: false; values: unknown[] };
export type RewardVideoBusyPhase = "load" | "show_pending" | "show_resolved" | "unit_switch";
export type RewardVideoBusyDiagnostics = {
  busyPhase: RewardVideoBusyPhase;
  lockAgeMs?: number;
  sawBackground?: boolean;
  sawForeground?: boolean;
};
type LoadOperation = {
  promise: Promise<LoadResult>;
  resolve: (value: LoadResult) => void;
  reject: (error: unknown) => void;
  background: boolean;
  startedAt: number;
  timer?: ReturnType<typeof setTimeout>;
};
type ActivePlayback = {
  owner: RewardVideoAdPool;
  lease: RewardVideoPlayback;
  startedAt: number;
  showStartedAt?: number;
  showResolvedAt?: number;
  backgroundedDuringShow?: boolean;
  foregroundReturnedAt?: number;
  lastTrustedInteractionAt?: number;
  recoverStale?: (reason: string) => void;
  cancelShowWait?: () => void;
  rejectShowWait?: (reason: unknown) => void;
};
const hostSlots = new WeakMap<object, RewardVideoSlot>();
const PRELOAD_LOAD_TIMEOUT_MS = 30_000;
export const DEFAULT_SHOW_LOAD_TIMEOUT_MS = 15_000;
export const STALE_FOREGROUND_GRACE_MS = 5_000;
export const STALE_PENDING_SHOW_FOREGROUND_GRACE_MS = 15_000;
export const STALE_INTERACTION_GRACE_MS = 15_000;
export const TRUSTED_INTERACTION_WINDOW_MS = 2_000;
export const STALE_PLAYBACK_HARD_TIMEOUT_MS = 120_000;

function createBusyError(busyDiagnostics: RewardVideoBusyDiagnostics): Error {
  return Object.assign(new Error("Host rewarded ad is busy"), { busyDiagnostics });
}

export type RewardVideoLoadOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type RewardVideoPlayback = {
  ad: NativeRewardVideoAd;
  readonly ready: boolean;
  readonly cleaning: boolean;
  load: (options?: RewardVideoLoadOptions) => Promise<LoadResult>;
  acceptClose: (trackId: string | undefined) => boolean;
  consume: () => void;
  recreate: () => NativeRewardVideoAd;
  markShowStarted: (recoverStale: (reason: string) => void) => void;
  waitShow: (showResult: unknown, options?: RewardVideoLoadOptions) => Promise<void>;
  failShowWait: (reason: unknown) => void;
  isBackgroundedDuringShow: () => boolean;
  markShowResolved: (recoverStale: (reason: string) => void) => void;
  finish: (reusable: boolean, prepareNext?: boolean) => void;
};

function isAlreadyLoadingMessage(raw: string): boolean {
  const msg = raw.trim().toLowerCase();
  if (!msg) return false;
  return /\b2004\b/.test(msg)
    || msg.includes("广告正在加载")
    || msg.includes("already loading")
    || msg.includes("ad is loading")
    || msg.includes("loading in progress");
}

/**
 * TapTap H5 (and similar hosts) auto-start an async fetch inside createRewardedVideoAd()
 * and reject a redundant explicit ad.load() with code 2004 ("广告正在加载").
 */
export function isAdAlreadyLoadingError(source: unknown): boolean {
  if (source === undefined || source === null) return false;
  const candidates = Array.isArray(source) ? source : [source];
  for (const candidate of candidates) {
    if (candidate && typeof candidate === "object") {
      const record = candidate as Record<string, unknown>;
      for (const key of ["errCode", "code", "errorCode", "errno"]) {
        const code = record[key];
        if (code === 2004 || code === "2004") return true;
      }
      for (const key of ["errMsg", "message", "errorMessage", "msg"]) {
        const msg = record[key];
        if (typeof msg === "string" && isAlreadyLoadingMessage(msg)) return true;
      }
    } else if (typeof candidate === "string" && isAlreadyLoadingMessage(candidate)) {
      return true;
    }
  }
  return false;
}

export function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) {
    if (reason.name === "TimeoutError") {
      const error = new Error(reason.message || "Host rewarded ad load timed out");
      error.name = "TimeoutError";
      return error;
    }
    if (reason.name === "AbortError") return reason;
  }
  const message = typeof reason === "string" && reason.trim()
    ? `Host rewarded ad load aborted: ${reason.trim()}`
    : "Host rewarded ad load aborted";
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

export function normalizeRewardVideoAdOptions(
  options: RewardVideoCreateOptions | undefined,
  policy: RewardVideoAdUnitPolicy = {},
): RewardVideoSlotSpec {
  const allowOmittedAdUnitId = policy.allowOmittedAdUnitId === true;
  const allowOrientation = policy.allowOrientation === true;
  if (options === undefined) {
    if (!allowOmittedAdUnitId) throw new Error("Invalid Host rewarded ad options");
    return { key: JSON.stringify(["", ""]), createOptions: {} };
  }
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new Error("Invalid Host rewarded ad options");
  }
  let adUnitId: string | undefined;
  if (options.adUnitId !== undefined) {
    if (typeof options.adUnitId !== "string" || !options.adUnitId.trim()) {
      throw new Error("Invalid Host rewarded ad options");
    }
    adUnitId = options.adUnitId;
  } else if (!allowOmittedAdUnitId) {
    throw new Error("Invalid Host rewarded ad options");
  }
  let orientation: RewardVideoOrientation | undefined;
  if (options.orientation !== undefined) {
    if (!allowOrientation || (options.orientation !== "portrait" && options.orientation !== "landscape")) {
      throw new Error("Invalid Host rewarded ad options");
    }
    orientation = options.orientation;
  }
  const createOptions: RewardVideoCreateOptions = {};
  if (adUnitId !== undefined) createOptions.adUnitId = adUnitId;
  if (orientation !== undefined) createOptions.orientation = orientation;
  return { key: JSON.stringify([adUnitId ?? "", orientation ?? ""]), createOptions };
}

export function validateRewardVideoAdUnit(
  options: RewardVideoCreateOptions | undefined,
  policy: RewardVideoAdUnitPolicy = {},
): void {
  normalizeRewardVideoAdOptions(options, policy);
}

function toSlotSpec(target: string | RewardVideoSlotSpec): RewardVideoSlotSpec {
  if (typeof target !== "string") return target;
  return normalizeRewardVideoAdOptions({ adUnitId: target });
}

export class RewardVideoAdPool {
  readonly slots = new Set<RewardVideoSlot>();
  private closed = false;
  private readonly waiting = new Set<(reason: Error) => void>();
  private readonly preparationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly logger?: (message: string) => void;
  private readonly hostProvider: () => RewardVideoHost<never> | undefined;
  private readonly nowProvider?: () => number;

  constructor(hostProvider: () => RewardVideoHost<never> | undefined, logger?: (message: string) => void, nowProvider?: () => number) {
    this.hostProvider = hostProvider;
    this.logger = logger;
    this.nowProvider = nowProvider;
  }

  register(target: string | RewardVideoSlotSpec): void {
    const spec = toSlotSpec(target);
    if (this.closed || this.preparationTimers.has(spec.key)) return;
    const discoveryDeadline = Date.now() + 10_000;
    const prepare = () => {
      this.preparationTimers.delete(spec.key);
      if (this.closed) return;
      const tap = this.hostProvider();
      if (typeof tap?.createRewardedVideoAd !== "function") {
        if (Date.now() < discoveryDeadline) schedule(250);
        return;
      }
      // Host has one native slot. Background work never switches an idle
      // unit away from another handle or interrupts its loading/playback.
      const current = hostSlots.get(tap);
      if (current && current.specKey !== spec.key) return;
      try { this.acquire(spec).prepare(); }
      catch { this.log("automatic preload failed"); }
    };
    const schedule = (delayMs: number) => {
      const timer = setTimeout(prepare, delayMs);
      timer.unref?.();
      this.preparationTimers.set(spec.key, timer);
    };
    schedule(0);
  }

  log(message: string): void {
    try { this.logger?.(`[GameAlgoSDK] reward ad ${message}`); } catch { /* Optional diagnostics. */ }
  }

  notifyBackground(): void {
    if (this.closed) return;
    for (const slot of this.activeSlots()) {
      if (slot.playback) {
        if (slot.playback.showStartedAt !== undefined) {
          slot.playback.backgroundedDuringShow = true;
        }
        slot.playback.foregroundReturnedAt = undefined;
        slot.playback.lastTrustedInteractionAt = undefined;
      }
    }
  }

  notifyForeground(): void {
    if (this.closed) return;
    const now = this.safeNow();
    for (const slot of this.activeSlots()) {
      if (slot.playback && slot.playback.backgroundedDuringShow && slot.playback.foregroundReturnedAt === undefined) {
        slot.playback.foregroundReturnedAt = now;
      }
    }
  }

  /**
   * Record a verified user interaction (e.g. DOM `isTrusted` pointer/touch/key event)
   * while the game view is visible. Used strictly as a fallback signal when a host drops
   * onClose without firing any background/foreground lifecycle event.
   */
  notifyUserInteraction(): void {
    if (this.closed) return;
    const now = this.safeNow();
    for (const slot of this.activeSlots()) {
      if (slot.playback) {
        slot.playback.lastTrustedInteractionAt = now;
      }
    }
  }

  begin(target: string | RewardVideoSlotSpec): RewardVideoPlayback {
    const spec = toSlotSpec(target);
    let slot = this.acquire(spec, true);
    if (slot.playback) {
      throw createBusyError(this.describeBusy(slot, false));
    }
    const playback: RewardVideoPlayback = {
      ad: slot.ad,
      get ready() { return slot.ready; },
      get cleaning() { return slot.cleaning; },
      load: (options?: RewardVideoLoadOptions) => {
        if (this.closed) return Promise.reject(new Error("GameAlgo client is closed"));
        if (options?.signal?.aborted) return Promise.reject(createAbortError(options.signal));
        const timeoutMs = options?.timeoutMs ?? DEFAULT_SHOW_LOAD_TIMEOUT_MS;
        return this.wait(slot.load(false, timeoutMs), options?.signal);
      },
      acceptClose: (trackId) => slot.acceptClose(trackId),
      consume: () => {
        slot.ready = false;
        // Each native show attempt starts a fresh lifecycle window, excluding
        // foreground events from loading or an earlier failed show attempt.
        if (slot.playback?.lease === playback) {
          slot.playback.showStartedAt = undefined;
          slot.playback.showResolvedAt = undefined;
          slot.playback.foregroundReturnedAt = undefined;
          slot.playback.backgroundedDuringShow = false;
          slot.playback.lastTrustedInteractionAt = undefined;
        }
      },
      recreate: () => {
        if (this.closed) throw new Error("GameAlgo client is closed");
        const active = slot.playback;
        if (active?.lease !== playback) throw new Error("Host rewarded ad lease is no longer active");
        const host = slot.host;
        const owners = new Set(slot.owners);
        const cancelShowWait = active.cancelShowWait;
        slot.playback = undefined;
        cancelShowWait?.();
        slot.destroy();
        const fresh = new RewardVideoSlot(host, spec, () => this.safeNow());
        hostSlots.set(host, fresh);
        for (const owner of owners) {
          fresh.owners.add(owner);
          owner.slots.add(fresh);
        }
        fresh.playback = { owner: this, lease: playback, startedAt: active.startedAt };
        slot = fresh;
        playback.ad = fresh.ad;
        return fresh.ad;
      },
      markShowStarted: (recoverStale) => {
        if (slot.playback?.lease !== playback) return;
        slot.playback.showStartedAt = this.safeNow();
        slot.playback.recoverStale = recoverStale;
      },
      waitShow: (showResult, options?: RewardVideoLoadOptions) => {
        if (!showResult || typeof (showResult as PromiseLike<unknown>).then !== "function") {
          return Promise.resolve();
        }
        const promise = Promise.resolve(showResult);
        if (this.closed) {
          void promise.catch(() => undefined);
          return Promise.reject(new Error("GameAlgo client is closed"));
        }
        if (options?.signal?.aborted) {
          void promise.catch(() => undefined);
          return Promise.reject(createAbortError(options.signal));
        }
        // A synchronous close/fatal error can release the lease inside ad.show(),
        // before its returned Promise has an SDK waiter attached.
        if (slot.playback?.lease !== playback) {
          // Preserve an already-settled native rejection, but do not await a
          // still-pending Promise after its terminal callback released the slot.
          return Promise.race([promise, Promise.resolve()]).then(() => undefined);
        }
        const timeoutMs = options?.timeoutMs ?? DEFAULT_SHOW_LOAD_TIMEOUT_MS;
        return this.waitShowPromise(slot, playback, promise, timeoutMs, options?.signal);
      },
      failShowWait: (reason) => {
        if (slot.playback?.lease !== playback) return;
        slot.playback.rejectShowWait?.(reason);
      },
      isBackgroundedDuringShow: () => Boolean(slot.playback?.lease === playback && slot.playback.backgroundedDuringShow),
      markShowResolved: (recoverStale) => {
        if (slot.playback?.lease !== playback) return;
        slot.playback.showResolvedAt = this.safeNow();
        // Host lifecycle callbacks can arrive before the show Promise settles.
        slot.playback.recoverStale = recoverStale;
      },
      finish: (reusable, prepareNext = false) => {
        // Retained callbacks from an old playback cannot release a newer one.
        if (slot.playback?.lease !== playback) return;
        const cancelShowWait = slot.playback.cancelShowWait;
        slot.playback = undefined;
        cancelShowWait?.();
        if (!reusable) {
          const owners = Array.from(slot.owners);
          slot.destroy();
          if (prepareNext) for (const owner of owners) owner.register(spec);
        } else if (prepareNext) slot.prepare();
      },
    };
    slot.playback = { owner: this, lease: playback, startedAt: this.safeNow() };
    return playback;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const timer of this.preparationTimers.values()) clearTimeout(timer);
    this.preparationTimers.clear();
    for (const reject of this.waiting) reject(new Error("GameAlgo client is closed"));
    this.waiting.clear();
    for (const slot of Array.from(this.slots)) {
      slot.owners.delete(this);
      this.slots.delete(slot);
      if (slot.playback?.owner === this || slot.owners.size === 0) slot.destroy();
    }
  }

  private wait<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    // Remove cancellation listeners after each operation, rather than retaining
    // every completed preload/playback on a never-settled closing Promise.
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        this.waiting.delete(cancel);
        signal?.removeEventListener("abort", onAbort);
      };
      const settleResolve = (value: T) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const settleReject = (reason: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(reason);
      };
      const cancel = (reason: Error) => settleReject(reason);
      const onAbort = () => settleReject(createAbortError(signal));
      if (this.closed) {
        settleReject(new Error("GameAlgo client is closed"));
        void promise.catch(() => undefined);
        return;
      }
      if (signal?.aborted) {
        settleReject(createAbortError(signal));
        void promise.catch(() => undefined);
        return;
      }
      this.waiting.add(cancel);
      signal?.addEventListener("abort", onAbort, { once: true });
      void promise.then(settleResolve, settleReject);
    });
  }

  private waitShowPromise(
    slot: RewardVideoSlot,
    playback: RewardVideoPlayback,
    promise: Promise<unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        clearTimeout(timer);
        timer = undefined;
        this.waiting.delete(cancel);
        signal?.removeEventListener("abort", onAbort);
        if (slot.playback?.lease === playback && slot.playback.cancelShowWait === cancelWait) {
          slot.playback.cancelShowWait = undefined;
          slot.playback.rejectShowWait = undefined;
        }
      };
      const settleResolve = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const settleReject = (reason: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(reason);
      };
      const cancel = (reason: Error) => settleReject(reason);
      const onAbort = () => settleReject(createAbortError(signal));
      const cancelWait = () => settleResolve();
      if (this.closed) {
        settleReject(new Error("GameAlgo client is closed"));
        void promise.catch(() => undefined);
        return;
      }
      if (signal?.aborted) {
        settleReject(createAbortError(signal));
        void promise.catch(() => undefined);
        return;
      }
      this.waiting.add(cancel);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (slot.playback?.lease === playback) {
        slot.playback.cancelShowWait = cancelWait;
        slot.playback.rejectShowWait = settleReject;
      }
      timer = setTimeout(() => {
        if (settled) return;
        if (slot.playback?.lease !== playback) {
          settleResolve();
          return;
        }
        // If the app already backgrounded after show() started, a fullscreen ad may
        // have opened while the host is slow to settle show(); do not kill it early.
        if (slot.playback.backgroundedDuringShow) return;
        settleReject(new Error("Host rewarded ad show timed out"));
      }, timeoutMs);
      timer.unref?.();
      void promise.then(() => settleResolve(), (error) => settleReject(error));
    });
  }

  private safeNow(): number {
    try {
      const value = this.nowProvider?.();
      if (typeof value === "number" && Number.isFinite(value)) return value;
    } catch { /* Fall back to wall clock when custom clock throws. */ }
    return Date.now();
  }

  private activeSlots(): Set<RewardVideoSlot> {
    const result = new Set<RewardVideoSlot>(this.slots);
    try {
      const host = this.hostProvider();
      const hostSlot = host ? hostSlots.get(host) : undefined;
      if (hostSlot) result.add(hostSlot);
    } catch { /* Optional host lookup. */ }
    return result;
  }

  private describeBusy(slot: RewardVideoSlot, unitSwitch: boolean): RewardVideoBusyDiagnostics {
    const now = this.safeNow();
    const active = slot.playback;
    if (active) {
      const busyPhase: RewardVideoBusyPhase = unitSwitch
        ? "unit_switch"
        : active.showResolvedAt !== undefined
          ? "show_resolved"
          : active.showStartedAt !== undefined
            ? "show_pending"
            : "load";
      return {
        busyPhase,
        lockAgeMs: Math.max(0, Math.round(now - active.startedAt)),
        sawBackground: Boolean(active.backgroundedDuringShow),
        sawForeground: active.foregroundReturnedAt !== undefined,
      };
    }
    return {
      busyPhase: unitSwitch ? "unit_switch" : "load",
      ...(slot.loading ? { lockAgeMs: Math.max(0, Math.round(now - slot.loading.startedAt)) } : {}),
      sawBackground: false,
      sawForeground: false,
    };
  }

  private hasFreshPostGraceInteraction(active: ActivePlayback, baseAt: number, now: number): boolean {
    const interactionAt = active.lastTrustedInteractionAt;
    return now - baseAt >= STALE_INTERACTION_GRACE_MS
      && interactionAt !== undefined
      && interactionAt >= baseAt + STALE_INTERACTION_GRACE_MS
      && now - interactionAt >= 0
      && now - interactionAt <= TRUSTED_INTERACTION_WINDOW_MS;
  }

  private tryRecoverStalePlayback(slot: RewardVideoSlot): boolean {
    const active = slot.playback;
    if (!active) return false;
    const now = this.safeNow();
    let reason: string | undefined;
    if (active.showResolvedAt !== undefined) {
      const sinceShowMs = now - active.showResolvedAt;
      const sinceForegroundMs = active.foregroundReturnedAt !== undefined ? now - active.foregroundReturnedAt : undefined;
      if (sinceForegroundMs !== undefined) {
        // Once foreground return is observed, strictly respect the 5s foreground grace
        // so an immediate user tap cannot evict an ad whose onClose is still in transit.
        if (sinceForegroundMs >= STALE_FOREGROUND_GRACE_MS) {
          reason = `foreground_grace(${Math.round(sinceForegroundMs)}ms)`;
        } else if (sinceShowMs >= STALE_PLAYBACK_HARD_TIMEOUT_MS) {
          reason = `hard_timeout(${Math.round(sinceShowMs)}ms)`;
        }
      } else if (this.hasFreshPostGraceInteraction(active, active.showResolvedAt, now)) {
        reason = `interaction_grace(${Math.round(sinceShowMs)}ms)`;
      } else if (sinceShowMs >= STALE_PLAYBACK_HARD_TIMEOUT_MS) {
        reason = `hard_timeout(${Math.round(sinceShowMs)}ms)`;
      }
    } else if (active.showStartedAt !== undefined) {
      // Unresolved show() does not retire on the short 5s resolved-show grace,
      // but if the host backgrounded during show() and returned to foreground without
      // ever settling show() or firing onClose, self-heal after 15s instead of waiting 120s.
      // If the host dropped focus/foreground altogether, a fresh visible trusted interaction
      // past 15s from showStartedAt also self-heals instead of hanging for 120s.
      const sinceStartedMs = now - active.showStartedAt;
      const sinceForegroundMs = active.backgroundedDuringShow && active.foregroundReturnedAt !== undefined
        ? now - active.foregroundReturnedAt
        : undefined;
      if (sinceForegroundMs !== undefined) {
        if (sinceForegroundMs >= STALE_PENDING_SHOW_FOREGROUND_GRACE_MS) {
          reason = `show_pending_foreground_grace(${Math.round(sinceForegroundMs)}ms)`;
        } else if (sinceStartedMs >= STALE_PLAYBACK_HARD_TIMEOUT_MS) {
          reason = `show_pending_hard_timeout(${Math.round(sinceStartedMs)}ms)`;
        }
      } else if (this.hasFreshPostGraceInteraction(active, active.showStartedAt, now)) {
        reason = `show_pending_interaction_grace(${Math.round(sinceStartedMs)}ms)`;
      } else if (sinceStartedMs >= STALE_PLAYBACK_HARD_TIMEOUT_MS) {
        reason = `show_pending_hard_timeout(${Math.round(sinceStartedMs)}ms)`;
      }
    }
    if (!reason) return false;
    this.log(`stale playback recovered reason=${reason}`);
    if (active.recoverStale) {
      try { active.recoverStale(reason); } catch { /* Ensure orphaned lock is always released. */ }
    }
    if (slot.playback === active) {
      slot.playback = undefined;
    }
    slot.destroy();
    return true;
  }

  private acquire(spec: RewardVideoSlotSpec, allowStaleRecovery = false): RewardVideoSlot {
    if (this.closed) throw new Error("GameAlgo client is closed");
    const tap = this.hostProvider();
    if (typeof tap?.createRewardedVideoAd !== "function") throw new Error("Host rewarded ads are unavailable in this host");
    const host = tap as RewardVideoHost;
    let slot = hostSlots.get(host);
    if (slot && allowStaleRecovery && slot.playback) {
      if (this.tryRecoverStalePlayback(slot)) {
        slot = hostSlots.get(host);
      }
    }
    if (slot && slot.specKey !== spec.key) {
      // Only active playback or an explicit foreground load blocks switching units.
      // An automatic background preload can be safely retired when the user requests another unit.
      if (slot.playback || (slot.loading && !slot.loading.background)) {
        throw createBusyError(this.describeBusy(slot, true));
      }
      if (!slot.ad.destroy) throw new Error("Host host cannot switch rewarded ad units without destroy");
      slot.destroy();
      slot = undefined;
    }
    if (!slot) {
      slot = new RewardVideoSlot(host, spec, () => this.safeNow());
      hostSlots.set(host, slot);
    }
    slot.owners.add(this);
    this.slots.add(slot);
    return slot;
  }
}

class RewardVideoSlot {
  readonly host: RewardVideoHost;
  readonly spec: RewardVideoSlotSpec;
  readonly specKey: string;
  readonly adUnitId: string | undefined;
  private readonly nowProvider: () => number;
  readonly owners = new Set<RewardVideoAdPool>();
  readonly ad: NativeRewardVideoAd;
  ready = false;
  cleaning = false;
  loading?: LoadOperation;
  playback?: ActivePlayback;
  private disposed = false;
  private preparationTimer?: ReturnType<typeof setTimeout>;
  private readonly reportedTracks = new Set<string>();
  private readonly onLoad: RewardVideoCallback = () => {
    if (this.disposed) return;
    this.ready = true;
    const loading = this.loading;
    if (loading) this.finishLoad(loading, { ok: true });
  };
  private readonly onError: RewardVideoCallback = (...values) => {
    if (this.disposed) return;
    const loading = this.loading;
    if (loading && this.canWaitForInFlightLoad(values)) {
      // Host reported 2004 ("广告正在加载") for our redundant ad.load() while its
      // own auto-load is already in flight; keep waiting for onLoad / real onError / timeout.
      return;
    }
    this.ready = false;
    if (loading) {
      this.finishLoad(loading, { ok: false, values });
    }
  };

  constructor(host: RewardVideoHost, spec: RewardVideoSlotSpec, nowProvider: () => number = Date.now) {
    this.host = host;
    this.spec = spec;
    this.specKey = spec.key;
    this.adUnitId = spec.createOptions.adUnitId;
    this.nowProvider = nowProvider;
    this.ad = host.createRewardedVideoAd({ ...spec.createOptions });
    try {
      if (typeof this.ad?.onClose !== "function" || typeof this.ad.show !== "function") {
        throw new Error("Incomplete Host rewarded ad API");
      }
      this.ad.onLoad?.(this.onLoad);
      this.ad.onError?.(this.onError);
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  prepare(): void {
    if (this.disposed || this.playback || this.ready || this.loading || this.preparationTimer) return;
    // Let the host's own post-close onLoad notification run first. Reuse a
    // ready/in-flight slot instead of loading again or scheduling autoplay.
    this.preparationTimer = setTimeout(() => {
      this.preparationTimer = undefined;
      if (this.disposed || this.owners.size === 0 || this.playback || this.ready || this.loading) return;
      for (const owner of this.owners) owner.log("automatic preload started");
      void this.load(true).then(result => {
        if (this.disposed) return;
        for (const owner of this.owners) owner.log(result.ok ? "automatic preload ready" : "automatic preload failed");
      }).catch(() => {
        if (this.disposed) return;
        for (const owner of this.owners) owner.log("automatic preload failed");
      });
    }, 0);
    this.preparationTimer.unref?.();
  }

  load(requireReady: boolean, timeoutMs = requireReady ? PRELOAD_LOAD_TIMEOUT_MS : DEFAULT_SHOW_LOAD_TIMEOUT_MS): Promise<LoadResult> {
    if (this.disposed) return Promise.reject(new Error("Host rewarded ad instance was released"));
    if (this.ready) return Promise.resolve({ ok: true });
    if (this.loading) {
      if (!requireReady) {
        // Foreground show() takes over an in-flight background preload so the caller's
        // loadTimeoutMs governs the wait instead of the longer preload deadline.
        this.loading.background = false;
        this.armLoadTimer(this.loading, timeoutMs);
      }
      return this.loading.promise;
    }
    const operation: LoadOperation = {
      promise: undefined!, resolve: undefined!, reject: undefined!, background: requireReady, startedAt: this.nowProvider(),
    };
    operation.promise = new Promise<LoadResult>((resolve, reject) => {
      operation.resolve = resolve;
      operation.reject = reject;
    });
    this.loading = operation;
    try {
      const result = this.ad.load?.();
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        void Promise.resolve(result).then(() => {
          if (this.loading !== operation) return;
          this.ready = true;
          this.finishLoad(operation, { ok: true });
        }, (error) => {
          if (this.loading !== operation) return;
          if (this.canWaitForInFlightLoad(error)) {
            // Host already has an async fetch in flight (e.g. TapTap auto-loads on
            // createRewardedVideoAd and rejects explicit ad.load() with 2004).
            // Keep waiting for onLoad / terminal onError / loadTimeoutMs.
            return;
          }
          this.failLoad(operation, error);
        });
      } else if (this.ready) this.finishLoad(operation, { ok: true });
      else if (!this.ad.onLoad) {
        if (requireReady) this.failLoad(operation, new Error("Host host cannot confirm rewarded ad preload readiness"));
        else this.finishLoad(operation, { ok: true }); // Legacy hosts may only support show().
      }
      if (this.loading === operation) {
        this.armLoadTimer(operation, timeoutMs);
      }
    } catch (error) {
      if (this.loading === operation && this.canWaitForInFlightLoad(error)) {
        this.armLoadTimer(operation, timeoutMs);
      } else {
        this.failLoad(operation, error);
      }
    }
    return operation.promise;
  }

  private canWaitForInFlightLoad(error: unknown): boolean {
    return typeof this.ad.onLoad === "function" && isAdAlreadyLoadingError(error);
  }

  private armLoadTimer(operation: LoadOperation, timeoutMs: number): void {
    clearTimeout(operation.timer);
    operation.timer = setTimeout(() => {
      if (this.loading !== operation) return;
      if (operation.background) for (const owner of this.owners) owner.log("automatic preload failed");
      this.failLoad(operation, new Error("Host rewarded ad load timed out"));
      this.destroy();
    }, timeoutMs);
  }

  acceptClose(trackId: string | undefined): boolean {
    const key = trackId?.trim();
    if (key && this.reportedTracks.has(key)) return false;
    if (key) {
      this.reportedTracks.add(key);
      if (this.reportedTracks.size > 64) this.reportedTracks.delete(this.reportedTracks.values().next().value!);
    }
    return true;
  }

  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.preparationTimer);
    this.preparationTimer = undefined;
    this.cleaning = true;
    if (hostSlots.get(this.host) === this) hostSlots.delete(this.host);
    if (this.loading) this.failLoad(this.loading, new Error("Host rewarded ad instance was released"));
    for (const owner of this.owners) owner.slots.delete(this);
    this.owners.clear();
    for (const release of [() => this.ad?.offLoad?.(this.onLoad), () => this.ad?.offError?.(this.onError), () => this.ad?.destroy?.()]) {
      try { release(); } catch { /* Optional host cleanup cannot block client.close(). */ }
    }
    this.cleaning = false;
  }

  private finishLoad(operation: LoadOperation, result: LoadResult): void {
    if (this.loading !== operation) return;
    clearTimeout(operation.timer);
    this.loading = undefined;
    operation.resolve(result);
  }

  private failLoad(operation: LoadOperation, error: unknown): void {
    if (this.loading !== operation) return;
    clearTimeout(operation.timer);
    this.loading = undefined;
    this.ready = false;
    operation.reject(error);
  }
}
