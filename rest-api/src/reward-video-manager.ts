import type { JsonValue } from "./types.ts";
import {
  createAbortError,
  DEFAULT_SHOW_LOAD_TIMEOUT_MS,
  isAdAlreadyLoadingError,
  normalizeRewardVideoAdOptions,
  RewardVideoAdPool,
  type RewardVideoAdUnitPolicy,
  type RewardVideoBusyDiagnostics,
  type RewardVideoBusyPhase,
  type RewardVideoCreateOptions,
  type RewardVideoHost,
  type RewardVideoCallback,
  type RewardVideoPlayback,
  type NativeRewardVideoAd,
} from "./reward-video-ad.ts";

export type RewardVideoCloseResult = { isEnded?: boolean; [key: string]: unknown };
export type RewardVideoAdCallbacks = {
  onClose?: (result: RewardVideoCloseResult | undefined, ...values: unknown[]) => void | Promise<void>;
  onError?: (...values: unknown[]) => void | Promise<void>;
  /** Per-operation timeout for native load/pending show waits. Defaults to 15000. */
  loadTimeoutMs?: number;
  /** Optional AbortSignal to cancel a native load/pending show wait and release its lock. */
  signal?: AbortSignal;
};
export type RewardVideoAdOptions<TOptions extends RewardVideoCreateOptions = { adUnitId: string }> = TOptions & RewardVideoAdCallbacks;
export type RewardAdSpaceOptions = { adUnitId: string };
export type RewardAdSpace = { show(adPlacementId: string, callbacks?: RewardVideoAdCallbacks, payload?: Record<string, JsonValue>): Promise<void> };
export type RewardVideoFailDetails = {
  errorCode?: string | number;
  errorMessage?: string;
  adElapsedMs?: number;
  busyPhase?: RewardVideoBusyPhase;
  lockAgeMs?: number;
  sawBackground?: boolean;
  sawForeground?: boolean;
};
type ManagerOptions<TOptions extends RewardVideoCreateOptions = { adUnitId: string }> = {
  host: () => RewardVideoHost<TOptions> | undefined;
  allowOmittedAdUnitId?: boolean;
  allowOrientation?: boolean;
  logger?: (message: string) => void;
  now?: () => number;
  closeId?: (values: unknown[]) => string | undefined;
  elapsed?: { source: string; now: () => number };
  report: (placementId: string, payload: Record<string, JsonValue>, values: unknown[], closeId: string | undefined) => boolean;
  reportFail?: (placementId: string, payload: Record<string, JsonValue>, reason: string, details: RewardVideoFailDetails) => boolean;
};

const MAX_AD_FAIL_ERROR_MESSAGE_LENGTH = 256;

function extractFailDetails(source: unknown): RewardVideoFailDetails {
  const candidate = Array.isArray(source) ? source[0] : source;
  if (candidate instanceof Error) {
    const code = (candidate as { code?: unknown; errCode?: unknown }).errCode
      ?? (candidate as { code?: unknown }).code;
    const errorCode = typeof code === "string" || typeof code === "number" ? code : undefined;
    const msg = candidate.message.trim();
    const busy = (candidate as { busyDiagnostics?: RewardVideoBusyDiagnostics }).busyDiagnostics;
    return {
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(msg ? { errorMessage: msg.slice(0, MAX_AD_FAIL_ERROR_MESSAGE_LENGTH) } : {}),
      ...(busy?.busyPhase ? { busyPhase: busy.busyPhase } : {}),
      ...(typeof busy?.lockAgeMs === "number" && Number.isFinite(busy.lockAgeMs) ? { lockAgeMs: busy.lockAgeMs } : {}),
      ...(typeof busy?.sawBackground === "boolean" ? { sawBackground: busy.sawBackground } : {}),
      ...(typeof busy?.sawForeground === "boolean" ? { sawForeground: busy.sawForeground } : {}),
    };
  }
  if (candidate && typeof candidate === "object") {
    const obj = candidate as Record<string, unknown>;
    const rawCode = obj.errorCode ?? obj.errCode ?? obj.code ?? obj.errno;
    const errorCode = typeof rawCode === "string" || typeof rawCode === "number" ? rawCode : undefined;
    const rawMsg = obj.errorMessage ?? obj.errMsg ?? obj.message ?? obj.msg;
    const msg = typeof rawMsg === "string" ? rawMsg.trim() : "";
    return {
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(msg ? { errorMessage: msg.slice(0, MAX_AD_FAIL_ERROR_MESSAGE_LENGTH) } : {}),
    };
  }
  if (typeof candidate === "string") {
    const msg = candidate.trim();
    return msg ? { errorMessage: msg.slice(0, MAX_AD_FAIL_ERROR_MESSAGE_LENGTH) } : {};
  }
  return {};
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function isLoadTimeoutError(error: unknown): boolean {
  if (error instanceof Error && error.name === "TimeoutError") return true;
  const details = extractFailDetails(error);
  const message = (details.errorMessage ?? "").toLowerCase();
  return message.includes("timed out") || message.includes("timeout");
}

function isErrorCode1003(source: unknown): boolean {
  if (source === undefined) return false;
  const details = extractFailDetails(source);
  const message = (details.errorMessage ?? "").toLowerCase();
  return details.errorCode === 1003 || details.errorCode === "1003" || /\b1003\b/.test(message);
}

function isNativeBusyError(source: unknown): boolean {
  if (source === undefined) return false;
  const details = extractFailDetails(source);
  const message = (details.errorMessage ?? "").toLowerCase();
  if (message.includes("already pending") || message.includes("already showing")) return true;
  if (isErrorCode1003(source)) {
    // Host code 1003 is also used for non-busy internal errors (e.g. "ad expired or invalid",
    // "SDK initialization failed", "内部错误"). Only treat bare 1003 or explicit busy messages
    // as concurrent busy so retryable 1003 errors keep their reload-and-retry path.
    return !message || /^(?:err(?:or)?\s*[:#]?\s*)?1003$/.test(message) || message.includes("busy");
  }
  return false;
}

function classifyFailReason(phase: "begin" | "load" | "show", error: unknown): string {
  if (isAbortError(error)) return "cancelled";
  if (isLoadTimeoutError(error)) return "load_timeout";
  const details = extractFailDetails(error);
  const message = (details.errorMessage ?? "").toLowerCase();
  if (message.includes("unavailable") || message.includes("incomplete host rewarded ad api")) return "host_unavailable";
  if (message.includes("busy")) return "busy";
  if (phase === "load") return "load_failed";
  if (phase === "show") return "show_failed";
  return "show_failed";
}

/** Shared playback state machine; host adapters own revenue and identifier semantics. */
export class RewardVideoManager<TOptions extends RewardVideoCreateOptions = { adUnitId: string }> {
  private readonly options: ManagerOptions<TOptions>;
  private readonly adUnitPolicy: RewardVideoAdUnitPolicy;
  private closed = false;
  private readonly rewardVideoAds: RewardVideoAdPool;
  private readonly rewardVideoCleanups = new Set<() => void>();
  private readonly rewardAdSpaces = new Map<string, RewardAdSpace>();
  private rewardVideoSequence = 0;

  constructor(options: ManagerOptions<TOptions>) {
    this.options = options;
    this.adUnitPolicy = {
      allowOmittedAdUnitId: options.allowOmittedAdUnitId === true,
      allowOrientation: options.allowOrientation === true,
    };
    this.rewardVideoAds = new RewardVideoAdPool(options.host, options.logger, options.now);
  }

  notifyBackground(): void {
    if (this.closed) return;
    this.rewardVideoAds.notifyBackground();
  }

  notifyForeground(): void {
    if (this.closed) return;
    this.rewardVideoAds.notifyForeground();
  }

  notifyUserInteraction(): void {
    if (this.closed) return;
    this.rewardVideoAds.notifyUserInteraction();
  }

  /** Bind a native ad unit and automatically prepare it without blocking startup. */
  createAdSpace(options?: TOptions): RewardAdSpace {
    if (this.closed) throw new Error("GameAlgo client is closed");
    const spec = normalizeRewardVideoAdOptions(options, this.adUnitPolicy);
    let space = this.rewardAdSpaces.get(spec.key);
    if (!space) {
      space = Object.freeze({
        show: async (adPlacementId: string, callbacks: RewardVideoAdCallbacks = {}, payload: Record<string, JsonValue> = {}) => {
          if (!callbacks || typeof callbacks !== "object" || Array.isArray(callbacks)) throw new Error("Invalid Host rewarded ad options");
          const { onClose, onError, loadTimeoutMs, signal } = callbacks;
          return this.showRewardVideoAd(adPlacementId, {
            ...spec.createOptions,
            ...(onClose !== undefined ? { onClose } : {}),
            ...(onError !== undefined ? { onError } : {}),
            ...(loadTimeoutMs !== undefined ? { loadTimeoutMs } : {}),
            ...(signal !== undefined ? { signal } : {}),
          } as RewardVideoAdOptions<TOptions>, payload);
        },
      });
      this.rewardAdSpaces.set(spec.key, space);
      this.rewardVideoAds.register(spec);
    }
    return space;
  }

  /** Compatibility shortcut; new integrations use createAdSpace(...).show(). */
  async showRewardVideoAd(
    adPlacementId: string,
    options?: RewardVideoAdOptions<TOptions>,
    payload: Record<string, JsonValue> = {},
  ): Promise<void> {
    if (this.closed) throw new Error("GameAlgo client is closed");
    const validPlacementId = typeof adPlacementId === "string" && /^gap_[a-f0-9]{32}$/.test(adPlacementId);
    if (!validPlacementId) {
      try { this.options.logger?.(`[GameAlgoSDK] reward ad called with invalid adPlacementId; preserving ad display and fallback ad_view`); } catch { /* Optional diagnostics. */ }
    }
    const spec = normalizeRewardVideoAdOptions(options, this.adUnitPolicy);
    const resolvedOptions = (options ?? {}) as RewardVideoAdCallbacks;
    if ((resolvedOptions.onClose !== undefined && typeof resolvedOptions.onClose !== "function")
      || (resolvedOptions.onError !== undefined && typeof resolvedOptions.onError !== "function")
      || (resolvedOptions.loadTimeoutMs !== undefined && (typeof resolvedOptions.loadTimeoutMs !== "number" || !Number.isFinite(resolvedOptions.loadTimeoutMs) || resolvedOptions.loadTimeoutMs <= 0))
      || (resolvedOptions.signal !== undefined && (!resolvedOptions.signal || typeof resolvedOptions.signal !== "object" || typeof resolvedOptions.signal.aborted !== "boolean" || typeof resolvedOptions.signal.addEventListener !== "function"))) {
      throw new Error("Invalid Host rewarded ad options");
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Ad payload must be an object");
    const snapshot = JSON.parse(JSON.stringify(payload)) as Record<string, JsonValue>;
    delete snapshot.trackId;
    if (!validPlacementId && (typeof snapshot.adType !== "string" || !snapshot.adType.trim())) {
      snapshot.adType = "reward";
    }
    if (this.options.elapsed) {
      delete snapshot.adElapsedMs;
      delete snapshot.adElapsedSource;
    }
    const { onClose: gameOnClose, onError: gameOnError, signal } = resolvedOptions;
    const loadTimeoutMs = resolvedOptions.loadTimeoutMs ?? DEFAULT_SHOW_LOAD_TIMEOUT_MS;
    const requestId = ++this.rewardVideoSequence;
    const log = (message: string): void => {
      try { this.options.logger?.(`[GameAlgoSDK] reward ad requestId=${requestId} ${message}`); } catch { /* Optional diagnostics. */ }
    };
    const invoke = (callback: ((...values: unknown[]) => unknown) | undefined, values: unknown[]): void => {
      try {
        void Promise.resolve(callback?.(...values)).catch(() => log("business callback failed"));
      } catch { log("business callback failed"); }
    };
    let ad: NativeRewardVideoAd | undefined;
    let playback: RewardVideoPlayback | undefined;
    let reported = false;
    let failed = false;
    let failReported = false;
    let showStarted = false;
    let showStartedAt: number | undefined;
    const elapsedTime = (): number | undefined => {
      try {
        const value = this.options.elapsed?.now();
        return typeof value === "number" && Number.isFinite(value) ? value : undefined;
      } catch { return undefined; }
    };
    const requestStartedAt = elapsedTime();
    let phase: "begin" | "load" | "show" = "begin";
    const emitFail = (reason: string, source?: unknown): void => {
      if (failReported || reported || this.closed || !this.options.reportFail) return;
      failReported = true;
      const details = extractFailDetails(source);
      const failedAt = elapsedTime();
      const adElapsedMs = requestStartedAt !== undefined && failedAt !== undefined
        ? Math.round(failedAt - requestStartedAt)
        : undefined;
      const failDetails: RewardVideoFailDetails = {
        ...details,
        ...(adElapsedMs !== undefined && Number.isSafeInteger(adElapsedMs) && adElapsedMs >= 0 ? { adElapsedMs } : {}),
      };
      try {
        const failSnapshot = { ...snapshot };
        delete failSnapshot.trackId;
        delete failSnapshot.rewarded;
        delete failSnapshot.adElapsedMs;
        delete failSnapshot.adElapsedSource;
        this.options.reportFail(adPlacementId, failSnapshot, reason, failDetails);
      } catch {
        log("ad_fail enqueue failed");
      }
    };
    let showPending = false;
    let showWaitFailedByOnError = false;
    let pendingShowError: unknown[] | undefined;
    let listenerVersion = 0;
    const listeners: Array<{ close: RewardVideoCallback; error: RewardVideoCallback }> = [];
    let released = false;
    let cleaning = false;
    const cleanup = (prepareNext = false, forceRetire = false): void => {
      if (released) {
        if (prepareNext) this.rewardVideoAds.register(spec);
        return;
      }
      released = true;
      cleaning = true;
      // A retired native instance can still have already-queued callbacks. Its
      // terminal errors must never turn a late close into an exposure or reward.
      if (forceRetire) listenerVersion++;
      this.rewardVideoCleanups.delete(cleanup);
      // Keep the native instance; only this playback's listeners/context end.
      // Hosts without reliable listener removal, or timed-out/aborted/stale playbacks,
      // retire the native instance so the next attempt starts cleanly.
      let reusable = !forceRetire && typeof ad?.offClose === "function" && (!ad.onError || typeof ad.offError === "function");
      for (const listener of listeners) {
        for (const release of [() => ad?.offClose?.(listener.close), () => ad?.offError?.(listener.error)]) {
          try { release(); } catch { reusable = false; log("host cleanup failed"); }
        }
      }
      playback?.finish(reusable, prepareNext);
      cleaning = false;
    };
    const recoverStale = (reason: string): void => {
      if (released) return;
      // Invalidate retained callbacks so a late onClose from an orphaned native ad
      // can never trigger rewards or fabricate ad_view after recovery.
      listenerVersion++;
      failed = true;
      const staleError = {
        errCode: "ad_stale",
        errMsg: "Host rewarded ad closed without callback; recovered for next request",
        reason,
      };
      emitFail("ad_stale", { errorCode: "ad_stale", errorMessage: reason });
      log("stale playback recovered; releasing orphaned ad lock");
      cleanup(false, true);
      // Defer notifying the stale caller until after the triggering begin() finishes acquiring its new slot.
      queueMicrotask(() => {
        if (!this.closed) invoke(gameOnError, [staleError]);
      });
    };
    const onClose: RewardVideoCallback = (...values) => {
      if (this.closed || cleaning || playback?.cleaning || !showStarted) return;
      if (reported) { log("duplicate close ignored"); return; }
      const closedAt = elapsedTime();
      let trackId: string | undefined;
      try { trackId = this.options.closeId?.(values); } catch { log("ad track ID parsing failed"); }
      if (!playback?.acceptClose(trackId)) { log("stale close ignored"); return; }
      reported = true;
      if (showStartedAt !== undefined && closedAt !== undefined) {
        const elapsedMs = Math.round(closedAt - showStartedAt);
        if (Number.isSafeInteger(elapsedMs) && elapsedMs >= 0) {
          snapshot.adElapsedMs = elapsedMs;
          snapshot.adElapsedSource = this.options.elapsed!.source;
        }
      }
      let queued = false;
      try {
        if (trackId) snapshot.trackId = trackId;
        const firstResult = values[0];
        snapshot.rewarded = Boolean(firstResult && typeof firstResult === "object" && (firstResult as RewardVideoCloseResult).isEnded === true);
        queued = this.options.report(adPlacementId, snapshot, values, trackId);
      }
      catch { log("ad_view enqueue failed"); }
      log(`closed queued=${queued} hasTrackId=${trackId !== undefined}`);
      cleanup(true);
      invoke(gameOnClose as RewardVideoCallback | undefined, values);
    };
    const onError: RewardVideoCallback = (...values) => {
      if (this.closed || cleaning || playback?.cleaning || reported || failed) return;
      if ((phase === "begin" || phase === "load") && typeof ad?.onLoad === "function" && isAdAlreadyLoadingError(values)) {
        // Host rejected redundant ad.load() with 2004 ("广告正在加载") while an
        // auto-load is already in flight; let RewardVideoSlot keep waiting for onLoad.
        log("host reported ad already loading (2004); waiting for onLoad");
        return;
      }
      const nativeBusy = isNativeBusyError(values);
      // A host may report the same unsuccessful show via onError and rejection.
      // Only retryable errors wait for show(): 1003 is terminal even when the
      // native Promise hangs, and releasing the lease also settles that wait.
      if (showPending && !nativeBusy) {
        pendingShowError ??= values;
        // If the host reports a retryable 1003 or any error after backgrounding (where the
        // show timeout was paused), wake waitShowPromise immediately so it does not hang forever.
        if (isErrorCode1003(values) || playback?.isBackgroundedDuringShow()) {
          showWaitFailedByOnError = true;
          playback?.failShowWait(values[0] ?? new Error("Host rewarded ad failed"));
        }
        return;
      }
      failed = true;
      emitFail(phase === "load" ? "load_failed" : "show_failed", values);
      log("native onError");
      cleanup(false, nativeBusy);
      invoke(gameOnError, values);
    };
    const listen = (): void => {
      const version = ++listenerVersion;
      const listener = {
        close: (...values: unknown[]) => { if (version === listenerVersion) onClose(...values); },
        error: (...values: unknown[]) => { if (version === listenerVersion) onError(...values); },
      };
      listeners.push(listener);
      ad!.onClose(listener.close);
      if (!reported && !failed) ad!.onError?.(listener.error);
    };
    const finishShowRequest = (): void => {
      showPending = false;
      if (pendingShowError) onError(...pendingShowError);
    };

    try {
      phase = "begin";
      if (signal?.aborted) throw createAbortError(signal);
      playback = this.rewardVideoAds.begin(spec);
      ad = playback.ad;
      this.rewardVideoCleanups.add(cleanup);
      if (typeof ad?.onClose !== "function" || typeof ad.show !== "function") throw new Error("Incomplete Host rewarded ad API");
      listen();
      if (!reported && !failed && !playback.ready) {
        phase = "load";
        const loaded = await playback.load({ timeoutMs: loadTimeoutMs, signal });
        if (!loaded.ok && !reported && !failed) onError(...loaded.values);
      }
      if (this.closed) throw new Error("GameAlgo client is closed");
      for (let attempt = 0; attempt < 2 && !reported && !failed; attempt++) {
        phase = "show";
        if (signal?.aborted) throw createAbortError(signal);
        playback.consume();
        showStarted = true;
        showPending = true;
        showWaitFailedByOnError = false;
        pendingShowError = undefined;
        try {
          showStartedAt = elapsedTime();
          playback.markShowStarted(recoverStale);
          const showResult = ad.show();
          await playback.waitShow(showResult, { timeoutMs: loadTimeoutMs, signal });
          finishShowRequest();
          if (!reported && !failed && !released) {
            playback.markShowResolved(recoverStale);
          }
          break;
        } catch (error) {
          showPending = false;
          const nonRetryable = isAbortError(error) || isLoadTimeoutError(error)
            || isNativeBusyError(error) || isNativeBusyError(pendingShowError);
          if (attempt === 1 || nonRetryable || this.closed || reported || failed) {
            // A queued ordinary onError may otherwise release this as reusable
            // before the outer timeout/abort catch gets a chance to retire it.
            if (nonRetryable || showWaitFailedByOnError || isErrorCode1003(error) || isErrorCode1003(pendingShowError)) {
              cleanup(false, true);
            }
            finishShowRequest();
            throw error;
          }
          const recreateFor1003 = isErrorCode1003(error) || isErrorCode1003(pendingShowError);
          pendingShowError = undefined;
          showWaitFailedByOnError = false;
          log(recreateFor1003 ? "show rejected with retryable 1003; recreating instance for one retry" : "show rejected; reloading for one retry");
          // Keep the host lock while recovering, and invalidate callbacks retained
          // by the failed attempt. Force a new load even if onLoad raced rejection.
          showStarted = false;
          listenerVersion++;
          if (recreateFor1003) {
            listeners.length = 0;
            ad = playback.recreate();
          } else {
            playback.consume();
          }
          phase = "load";
          const loaded = await playback.load({ timeoutMs: loadTimeoutMs, signal });
          if (!loaded.ok) onError(...loaded.values);
          if (this.closed) throw new Error("GameAlgo client is closed");
          if (!reported && !failed) {
            listen();
            log("reload ready; retrying show");
          }
        }
      }
    } catch (error) {
      const retireOnTimeoutOrAbort = (phase === "load" || phase === "show") && (isAbortError(error) || isLoadTimeoutError(error));
      const retireOnNativeBusy = isNativeBusyError(error) || isNativeBusyError(pendingShowError)
        || isErrorCode1003(error) || isErrorCode1003(pendingShowError) || showWaitFailedByOnError;
      const shouldRetire = retireOnTimeoutOrAbort || retireOnNativeBusy;
      failed = true;
      emitFail(classifyFailReason(phase, error), error);
      cleanup(false, shouldRetire);
      log("load/show rejected");
      // Preserve the native Promise failure; do not manufacture an onError event.
      throw error;
    }
  }


  isAdInFlight(): boolean {
    return this.rewardVideoCleanups.size > 0;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rewardVideoAds.close();
    for (const cleanup of this.rewardVideoCleanups) cleanup();
    this.rewardAdSpaces.clear();
  }
}
