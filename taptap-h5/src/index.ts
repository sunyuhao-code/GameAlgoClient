import { GameAlgoApiError } from "../../rest-api/src/core-client.ts";
import { SocialEnabledRestClient } from "../../rest-api/src/social-client.ts";
import { GameAlgoRankedClient, type RankedRequestOptions } from "./ranked.ts";
export * from "./ranked.ts";
import type {
  ConfigResponse,
  CurrencySource,
  CurrencySummaryPayload,
  FetchConfigOptions,
  GameAlgoFetch,
  GameAlgoRestClientOptions,
  GameAlgoStorage,
  GameAlgoHttpRequest,
  GameAlgoHttpResponse,
  GameEvent,
  JsonValue,
  UserAttributionResponse,
} from "../../rest-api/src/types.ts";
import { GameAlgoBrowserStorage, type GameAlgoBrowserStorageOptions } from "./browser-storage.ts";
import { TapTapIdentityBackupStorage, TapTapNativeFileBackup } from "./tap-fs-backup.ts";
import { sha256HexSync } from "../../rest-api/src/sha256.ts";
import type { ManagedCloudSaveNativeBackupAdapter } from "../../rest-api/src/types.ts";
import { GameAlgoMatchmakingClient } from "./multiplayer.ts";
import { TapTapTelemetryRouter, telemetryPath, type TapDbProperties } from "./telemetry-routing.ts";
import { encodeUtf8 } from "../../rest-api/src/utf8.ts";
import { fetchWithDeadline } from "./http-transport.ts";

export const GAMEALGO_WEB_SDK_VERSION = "3.4.0";
const WEB_KEEPALIVE_BODY_LIMIT_BYTES = 60 * 1024;
const WEB_EVENT_BATCH_BODY_BUDGET_BYTES = 48 * 1024;
const TAPDB_CONTEXT_LINK_EVENT = "gamealgo_context_link";
const RUNTIME_IDENTITY_FIELDS = ["runtimeMiniappId", "runtimeProjectId", "runtimeAppId", "runtimeIdentitySource"] as const;
type TapDbEventOptions = {
  name: string;
  properties: TapDbProperties;
  success: (result: unknown) => void;
  fail: (result: unknown) => void;
  complete: (result: unknown) => void;
};
type TapLifecycle = {
  onHide?: (callback: () => void) => void;
  onShow?: (callback: () => void) => void;
  offHide?: (callback: () => void) => void;
  offShow?: (callback: () => void) => void;
};
/** Raw TapTap onClose result. Only the game decides whether to grant rewards. */
export type GameAlgoRewardVideoCloseResult = {
  isEnded?: boolean;
  trackId?: string;
  track_id?: string;
  extra?: unknown;
  [key: string]: unknown;
};

const MAX_REPORTED_AD_TRACK_IDS = 128;
const MAX_AD_FAIL_ERROR_MESSAGE_LENGTH = 256;
const DEFAULT_WEB_ATTRIBUTION_PARAMETERS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "gclid",
  "gbraid",
  "wbraid",
  "fbclid",
  "ttclid",
  "msclkid",
] as const;

export type GameAlgoWebUrlAttributionOptions = {
  url?: string | URL;
  provider?: string;
  status?: string;
  parameterNames?: readonly string[];
  referrer?: string;
};

export type GameAlgoWebClientOptions = Omit<
  GameAlgoRestClientOptions,
  "fetchImpl" | "platform" | "scriptRuntimeBinaryPath" | "storage" | "sdkVersion"
> & {
  fetchImpl?: typeof fetch | GameAlgoFetch;
  sdkVersion?: string;
  storage?: GameAlgoStorage;
  browserStorage?: GameAlgoBrowserStorageOptions;
  autoLifecycle?: boolean;
  autoSessionLifecycle?: boolean;
  autoSessionHeartbeat?: boolean;
  autoUrlAttribution?: boolean | GameAlgoWebUrlAttributionOptions;
  multiplayerControllerUrl?: string;
};

/** TapTap H5 client. The legacy wire platform `web` means TapTap H5. */
export class GameAlgoWebClient extends SocialEnabledRestClient {
  private readonly lifecycleTarget?: Pick<Window, "addEventListener" | "removeEventListener">;
  private readonly documentTarget?: Pick<Document, "addEventListener" | "removeEventListener" | "visibilityState">;
  private readonly deviceOverrides: Record<string, JsonValue>;
  private readonly onVisibilityChange: () => void;
  private readonly onPageHide: () => void;
  private readonly onPageShow: () => void;
  private readonly onTapHide: () => void;
  private readonly onLoad: () => void;
  private readonly onOnline: () => void;
  private readonly autoSessionLifecycle: boolean;
  private readonly reportedAdTrackIds = new Set<string>();
  private endedSessionId?: string;
  private tapLifecycle?: TapLifecycle;
  private tapHideAttached = false;
  private tapShowAttached = false;
  private tapDiscoveryTimer?: ReturnType<typeof setInterval>;
  private closed = false;
  private tapDbContextLinkAttempted = false;
  private tapDbContextLinkProperties?: TapDbEventOptions["properties"];
  private tapDbContextLinkTimer?: ReturnType<typeof setInterval>;
  private readonly webLogger?: (message: string) => void;
  private readonly telemetryRouter = new TapTapTelemetryRouter((name, properties) => this.sendTapDbTelemetry(name, properties));
  private readonly tapDbTelemetryCancels = new Set<() => void>();
  private freshConfigSession?: string;
  private configRecovery?: {
    sessionId: string;
    completed: boolean;
    timer?: ReturnType<typeof setTimeout>;
    wake?: () => void;
  };
  private readonly tapFsNamespace: string;
  private readonly cloudAuthStorage: GameAlgoStorage;
  private readonly cloudAuthStorageKey: string;
  private readonly cloudAuthClockNow: () => number;
  private cloudAuthCache?: { token: string; ownerId: string; expiresAtMs: number; miniappId: string };
  private cloudAuthUnconfiguredMiniappId?: string;
  private cloudAuthInFlight?: Promise<{ headers: Record<string, string>; cacheIdentity?: string }>;
  readonly matchmaking: GameAlgoMatchmakingClient;
  readonly ranked: GameAlgoRankedClient;

  constructor(options: GameAlgoWebClientOptions) {
    const tapFsNamespace = sha256HexSync(`${options.baseUrl}\0${options.gameKey}`).slice(0, 16);
    const storage = options.storage ?? new TapTapIdentityBackupStorage(
      new GameAlgoBrowserStorage(options.browserStorage),
      { namespace: tapFsNamespace },
    );
    const browserFetch = options.fetchImpl ?? globalThis.fetch?.bind(globalThis);
    if (!browserFetch) throw new Error("fetch is required");
    const fetchImpl: GameAlgoFetch = (input, init = {}) => {
      const url = typeof input === "string" ? input : typeof URL === "function" && (input as unknown) instanceof URL ? String(input) : (input as Request).url;
      const isEventBatch = /\/v1\/events\/batch(?:\?|$)/.test(url);
      const isConfig = /\/v1\/config(?:\?|$)/.test(url);
      const isPreloadAsset = /\/v1\/(?:config-files|scripts)\//.test(url);
      const keepalive = isEventBatch && requestBodyBytes(init.body) <= WEB_KEEPALIVE_BODY_LIMIT_BYTES;
      const request = isEventBatch ? { ...init, keepalive } : init;
      return isEventBatch || isConfig || isPreloadAsset
        ? fetchWithDeadline(browserFetch, input, request, isEventBatch ? 15_000 : 12_000, isConfig)
        : (browserFetch as GameAlgoFetch)(input, request);
    };
    const sdkVersion = options.sdkVersion ?? GAMEALGO_WEB_SDK_VERSION;
    const scriptRuntime = options.scriptRuntime ?? {
      execute() {
        throw new Error(
          `TapTap H5 SDK ${sdkVersion} does not support remote scripts; use parameter experiments or local defaults`,
        );
      },
    };

    super({
      ...options,
      platform: "web",
      sdkVersion,
      storage,
      fetchImpl,
      scriptRuntime,
      eventFlushIntervalMs: options.eventFlushIntervalMs ?? 5_000,
      eventMaxBatchSize: Math.min(options.eventMaxBatchSize ?? 20, 20),
      eventMaxBatchBytes: Math.min(
        options.eventMaxBatchBytes ?? WEB_EVENT_BATCH_BODY_BUDGET_BYTES,
        WEB_EVENT_BATCH_BODY_BUDGET_BYTES,
      ),
      eventPersistOnEnqueue: options.eventPersistOnEnqueue ?? true,
      autoSessionHeartbeat: options.autoSessionHeartbeat ?? (options.autoLifecycle !== false && options.autoSessionLifecycle !== false),
      logger: options.logger ?? false,
      device: withoutRuntimeIdentity(options.device),
    });

    this.webLogger = typeof options.logger === "function" ? options.logger : undefined;
    this.tapFsNamespace = tapFsNamespace;
    this.cloudAuthStorage = storage;
    this.cloudAuthStorageKey = `gamealgo:v1:cloud-auth:taptap:${tapFsNamespace}`;
    this.cloudAuthClockNow = options.now ?? (() => Date.now());
    this.deviceOverrides = withoutRuntimeIdentity(options.device);
    this.ranked = new GameAlgoRankedClient((path, request) => this.readRanked(path, request));
    this.matchmaking = new GameAlgoMatchmakingClient({
      apiBaseUrl: options.baseUrl,
      gameKey: options.gameKey,
      controllerUrl: options.multiplayerControllerUrl,
      cloudSession: async (refresh) => {
        if (refresh) this.invalidateCloudAuthContext();
        const session = await this.resolveCloudAuthContext();
        const token = session.headers["X-GameAlgo-Cloud-Token"];
        return token && session.cacheIdentity ? { token, ownerId: session.cacheIdentity } : undefined;
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      identity: async (userId, sessionId) => ({
        userId: (await this.userIdentity(userId)).userId,
        sessionId: sessionId?.trim() || this.tracker.currentSessionId(),
      }),
    });
    this.lifecycleTarget = typeof window === "undefined" ? undefined : window;
    this.documentTarget = typeof document === "undefined" ? undefined : document;
    this.tracker.setSessionDurationVisibility(() => this.documentTarget?.visibilityState !== "hidden");
    this.autoSessionLifecycle = options.autoSessionLifecycle !== false;
    this.onVisibilityChange = () => {
      this.attachTapLifecycle();
      if (this.documentTarget?.visibilityState === "hidden") {
        this.endSessionAndFlush("visibility_hidden");
      } else if (this.documentTarget?.visibilityState === "visible") {
        this.resumeSession();
      }
    };
    this.onPageHide = () => {
      this.endSessionAndFlush("pagehide");
    };
    this.onPageShow = () => {
      this.attachTapLifecycle();
      if (!this.documentTarget || this.documentTarget.visibilityState === "visible") {
        this.resumeSession();
      }
    };
    this.onTapHide = () => {
      this.endSessionAndFlush("taptap_hide");
    };
    this.onLoad = () => { this.attachTapLifecycle(); };
    this.onOnline = () => {
      this.flushInBackground();
      void this.flushManagedCloudSaves("online");
    };
    if (options.autoLifecycle !== false) this.attachLifecycle();
    if (options.autoUrlAttribution) {
      const attributionOptions = options.autoUrlAttribution === true ? {} : options.autoUrlAttribution;
      void this.waitForReady().then((ready) => {
        if (ready) return this.syncUrlAttribution(attributionOptions);
        return undefined;
      }).catch(() => undefined);
    }
  }

  static init(options: GameAlgoWebClientOptions): GameAlgoWebClient {
    return new GameAlgoWebClient(options);
  }

  /**
   * Track a TapTap rewarded video ad close event (`ad_view`).
   * Call inside your native `ad.onClose(res)` handler regardless of `res?.isEnded`.
   * Automatically extracts TapTap's internal `trackId`, sets `rewarded = (res?.isEnded === true)`,
   * deduplicates repeated callbacks with the same `trackId`, and flushes immediately.
   */
  trackRewardAdClose(
    adPlacementId: string,
    closeResult?: GameAlgoRewardVideoCloseResult | unknown,
    payload: Record<string, JsonValue> = {},
  ): boolean {
    if (this.closed) return false;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("Ad payload must be an object");
    }
    const merged = JSON.parse(JSON.stringify(payload)) as Record<string, JsonValue>;
    delete merged.trackId;
    const trackId = extractAdTrackId(closeResult);
    if (trackId) {
      if (this.reportedAdTrackIds.has(trackId)) {
        try { this.webLogger?.("[GameAlgoSDK] reward ad duplicate trackId ignored"); } catch { /* Optional diagnostics. */ }
        return false;
      }
      if (this.reportedAdTrackIds.size >= MAX_REPORTED_AD_TRACK_IDS) {
        const oldest = this.reportedAdTrackIds.values().next().value;
        if (oldest !== undefined) this.reportedAdTrackIds.delete(oldest);
      }
      this.reportedAdTrackIds.add(trackId);
      merged.trackId = trackId;
    }
    const validPlacementId = typeof adPlacementId === "string" && /^gap_[a-f0-9]{32}$/.test(adPlacementId);
    if (!validPlacementId && (typeof merged.adType !== "string" || !merged.adType.trim())) {
      merged.adType = "reward";
    }
    const resObj = closeResult && typeof closeResult === "object" && !Array.isArray(closeResult)
      ? (closeResult as Record<string, unknown>)
      : undefined;
    merged.rewarded = Boolean(resObj && (resObj.isEnded === true || resObj.success === true));
    return this.tracker.trackAdPlacement(adPlacementId, 0, "taptap", merged);
  }

  /**
   * Track a pre-exposure rewarded ad failure (`ad_fail`).
   * Call inside your native `ad.onError(err)` or `ad.show().catch(err)` handler.
   * Accepts either an explicit reason string (e.g. `"no_fill"`, `"load_failed"`, `"show_failed"`)
   * or the raw host error object / Error instance.
   */
  trackAdFail(
    adPlacementId: string,
    errorOrReason: unknown = "unknown",
    payload: Record<string, JsonValue> = {},
  ): boolean {
    if (this.closed) return false;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("Ad payload must be an object");
    }
    const merged = JSON.parse(JSON.stringify(payload)) as Record<string, JsonValue>;
    const { reason, errorCode, errorMessage } = normalizeAdFailInput(errorOrReason);
    if (errorCode !== undefined && merged.errorCode === undefined) merged.errorCode = errorCode;
    if (errorMessage && merged.errorMessage === undefined) merged.errorMessage = errorMessage;
    return this.tracker.trackAdFail(adPlacementId, reason, merged);
  }

  /** Cumulative foreground milliseconds since initialization; NewSession does not reset it. */
  getForegroundTimeMs(): number {
    return this.tracker.getForegroundTimeMs();
  }

  override fetchConfig(options: FetchConfigOptions = {}): Promise<ConfigResponse> {
    return super.fetchConfig({ ...options, device: withoutRuntimeIdentity(options.device) });
  }

  protected override recoverInitialConfig(error: unknown, options: FetchConfigOptions & {
    preloadConfigFiles?: boolean | string[];
  }): Promise<void> | undefined {
    const sessionId = options.sessionId!;
    if (this.closed || this.freshConfigSession === sessionId || !retryableConfigError(error)
      || this.tracker.currentSessionId() !== sessionId) return undefined;
    const recovery = { sessionId, completed: false } as NonNullable<GameAlgoWebClient["configRecovery"]>;
    this.configRecovery = recovery;
    return (async () => {
      try {
        for (let failures = 0; ; failures++) {
          await new Promise<void>(resolve => {
            recovery.wake = resolve;
            recovery.timer = setTimeout(resolve, Math.min(30_000, 1000 * 2 ** Math.min(failures, 5)));
            recovery.timer.unref?.();
          });
          if (recovery.timer) clearTimeout(recovery.timer);
          recovery.timer = undefined;
          recovery.wake = undefined;
          if (this.closed || this.tracker.currentSessionId() !== sessionId) throw new Error("Initial config recovery stopped");
          if (recovery.completed) return;
          try {
            await this.refresh(options);
            return;
          } catch (retryError) {
            if (this.closed || this.tracker.currentSessionId() !== sessionId
              || this.freshConfigSession === sessionId || !retryableConfigError(retryError)) throw retryError;
          }
        }
      } finally {
        if (recovery.timer) clearTimeout(recovery.timer);
        if (this.configRecovery === recovery) this.configRecovery = undefined;
      }
    })();
  }

  protected override defaultDeviceContext(): Record<string, JsonValue> {
    const context = super.defaultDeviceContext();
    // Node/browser shims do not identify the OS of an H5 host.
    delete context.os;
    return {
      ...context,
      runtime: "h5",
      ...browserDeviceContext(),
      ...this.deviceOverrides,
      ...tapRuntimeIdentity(),
    };
  }

  protected override onConfigReceived(config: ConfigResponse, identity: { userId: string; sessionId: string; isDebug: boolean }): void {
    if (this.closed || identity.sessionId !== this.tracker.currentSessionId()
      || typeof config.contextId !== "string" || !config.contextId.trim()) return;
    this.freshConfigSession = identity.sessionId;
    if (this.configRecovery?.sessionId === identity.sessionId) {
      this.configRecovery.completed = true;
      this.configRecovery.wake?.();
    }
    this.telemetryRouter.configure(config, identity);
  }

  protected override useAttributionAckCache(): boolean { return !this.telemetryRouter.enabled("tapdb"); }

  private async readRanked<T>(path: string, options: RankedRequestOptions): Promise<T> {
    const read = async (token: string | undefined): Promise<T> => {
      if (!token?.trim()) throw new GameAlgoApiError(401, "Verified cloud session required", "multiplayer_cloud_token_required");
      const response = await this.requestCloudResponse(
        this.cloudUrl("/v1/cloud/ranked/" + path),
        { method: "GET", headers: { "X-GameAlgo-Cloud-Token": token.trim() } },
        options,
      );
      return response.json() as Promise<T>;
    };
    if (options.cloudToken !== undefined) return read(options.cloudToken);
    const session = await this.resolveCloudAuthContext();
    try {
      return await read(session.headers["X-GameAlgo-Cloud-Token"]);
    } catch (error) {
      if (!(error instanceof GameAlgoApiError) || error.status !== 401 || error.code !== "cloud_token_invalid") throw error;
      this.invalidateCloudAuthContext();
      const next = await this.resolveCloudAuthContext();
      if (!session.cacheIdentity || session.cacheIdentity !== next.cacheIdentity) throw error;
      return read(next.headers["X-GameAlgo-Cloud-Token"]);
    }
  }

  protected override invalidateCloudAuthContext(): void {
    this.cloudAuthCache = undefined;
    this.cloudAuthUnconfiguredMiniappId = undefined;
    try {
      void Promise.resolve(this.cloudAuthStorage.removeItem?.(this.cloudAuthStorageKey)).catch(() => undefined);
    } catch {
      // Ignore storage deletion failures.
    }
  }

  protected override async resolveCloudAuthContext(): Promise<{ headers: Record<string, string>; cacheIdentity?: string }> {
    const miniappId = tapRuntimeIdentity().runtimeMiniappId;
    if (typeof miniappId !== "string" || !miniappId) return { headers: {} };
    const tap = (globalThis as { tap?: TapLoginHost }).tap;
    if (typeof tap?.login !== "function") return { headers: {} };
    if (this.cloudAuthUnconfiguredMiniappId === miniappId) return { headers: {} };

    const nowMs = this.cloudAuthClockNow();
    const REFRESH_MARGIN_MS = 5 * 60_000;
    if (
      this.cloudAuthCache
      && this.cloudAuthCache.miniappId === miniappId
      && this.cloudAuthCache.expiresAtMs - nowMs > REFRESH_MARGIN_MS
    ) {
      return {
        headers: { "X-GameAlgo-Cloud-Token": this.cloudAuthCache.token },
        cacheIdentity: this.cloudAuthCache.ownerId,
      };
    }

    if (this.cloudAuthInFlight) return this.cloudAuthInFlight;

    const flight = (async (): Promise<{ headers: Record<string, string>; cacheIdentity?: string }> => {
      try {
        const storedRaw = await Promise.resolve(this.cloudAuthStorage.getItem(this.cloudAuthStorageKey)).catch(() => null);
        if (typeof storedRaw === "string" && storedRaw) {
          try {
            const stored = JSON.parse(storedRaw) as Partial<{
              token: string;
              ownerId: string;
              expiresAtMs: number;
              miniappId: string;
            }>;
            if (
              typeof stored.token === "string"
              && stored.token
              && typeof stored.ownerId === "string"
              && stored.ownerId
              && typeof stored.expiresAtMs === "number"
              && stored.miniappId === miniappId
              && stored.expiresAtMs - this.cloudAuthClockNow() > REFRESH_MARGIN_MS
            ) {
              this.cloudAuthCache = {
                token: stored.token,
                ownerId: stored.ownerId,
                expiresAtMs: stored.expiresAtMs,
                miniappId,
              };
              return {
                headers: { "X-GameAlgo-Cloud-Token": stored.token },
                cacheIdentity: stored.ownerId,
              };
            }
          } catch {
            // Corrupt persisted cache; proceed with fresh login exchange.
          }
        }

        const code = await invokeTapLoginCode(tap, 5_000);
        if (!code) return { headers: {} };

        const response = await this.requestCloudResponse(
          this.cloudUrl("/v1/cloud/auth/taptap"),
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ code, miniappId }),
          },
          { timeoutMs: 8_000 },
        );
        const payload = await response.json() as {
          configured?: boolean;
          cloudToken?: string;
          ownerId?: string;
          expiresAt?: string;
        };
        if (payload.configured === false) {
          this.cloudAuthUnconfiguredMiniappId = miniappId;
          return { headers: {} };
        }
        if (
          payload.configured === true
          && typeof payload.cloudToken === "string"
          && payload.cloudToken
          && typeof payload.ownerId === "string"
          && payload.ownerId
        ) {
          const parsedExp = typeof payload.expiresAt === "string" ? Date.parse(payload.expiresAt) : Number.NaN;
          const expiresAtMs = Number.isFinite(parsedExp) ? parsedExp : this.cloudAuthClockNow() + 23 * 3600_000;
          this.cloudAuthCache = {
            token: payload.cloudToken,
            ownerId: payload.ownerId,
            expiresAtMs,
            miniappId,
          };
          try {
            await Promise.resolve(
              this.cloudAuthStorage.setItem(this.cloudAuthStorageKey, JSON.stringify(this.cloudAuthCache)),
            );
          } catch {
            // Best-effort persistence only.
          }
          return {
            headers: { "X-GameAlgo-Cloud-Token": payload.cloudToken },
            cacheIdentity: payload.ownerId,
          };
        }
        return { headers: {} };
      } catch (error) {
        this.webLogger?.(
          `[GameAlgo] TapTap cloud auth fallback to anonymous userId: ${error instanceof Error ? error.message : String(error)}`,
        );
        return { headers: {} };
      }
    })();

    this.cloudAuthInFlight = flight;
    try {
      return await flight;
    } finally {
      if (this.cloudAuthInFlight === flight) this.cloudAuthInFlight = undefined;
    }
  }

  protected override async request(url: string, init: GameAlgoHttpRequest): Promise<GameAlgoHttpResponse> {
    const path = telemetryPath(url, init.method);
    if (!path) return super.request(url, init);
    const body = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
    const directBody = this.telemetryRouter.directBody(path, body);
    const forwarding = this.telemetryRouter.forward(path, body);
    // Attach immediately: the native callback can fail while HTTP is still pending.
    void forwarding.catch(() => undefined);
    let result: Record<string, unknown> | undefined;
    if (directBody) {
      const subset = path === "/v1/events/batch"
        && (directBody.events as GameEvent[]).length !== (body.events as GameEvent[]).length;
      const response = await super.request(url, subset ? { ...init, body: JSON.stringify(directBody) } : init);
      if (path !== "/v1/events/batch") return response;
      const events = directBody.events as GameEvent[];
      result = await response.json() as Record<string, unknown>;
      this.telemetryRouter.acknowledge(events, result);
      if (!subset) return { ok: true, status: response.status, headers: response.headers,
        json: async () => result, text: async () => JSON.stringify(result) };
      if (Array.isArray(result.rejected)) result.rejected = result.rejected
        .filter(row => row && typeof row === "object" && !Array.isArray(row))
        .slice(0, events.length - Number(result.accepted)).map(row => ({ ...row,
        index: (body.events as GameEvent[]).indexOf(events[row.index]) }));
    }
    const attempted = await forwarding;
    const receipt = result ? { ...result,
      skipped: (body.events as GameEvent[]).length - (directBody!.events as GameEvent[]).length,
      tapdbAttempted: attempted } : this.telemetryRouter.localReceipt(path, body, attempted);
    const content = JSON.stringify(receipt);
    return { ok: true, status: 200, headers: { get: () => null },
      json: async () => receipt, text: async () => content };
  }

  private sendTapDbTelemetry(name: string, properties: TapDbProperties): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let tap: { logEvent?: (options: TapDbEventOptions) => unknown } | undefined;
      let report: ((options: TapDbEventOptions) => unknown) | undefined;
      try {
        tap = (globalThis as { tap?: typeof tap }).tap;
        report = tap?.logEvent;
      } catch { reject(new Error("TapDB bridge is unavailable")); return; }
      if (typeof report !== "function") { reject(new Error("TapDB bridge is unavailable")); return; }
      let settled = false;
      const timer = setTimeout(() => finish(false), 15000);
      timer.unref?.();
      const cancel = () => finish(false);
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.tapDbTelemetryCancels.delete(cancel);
        if (ok) resolve();
        else {
          reject(new Error("TapDB telemetry handoff failed"));
          if (!this.closed) { try { this.webLogger?.("[GameAlgoSDK] TapDB telemetry handoff failed"); } catch { /* Optional diagnostics. */ } }
        }
      };
      const onResult = (result: unknown) => {
        try { finish(!!result && typeof result === "object" && "errno" in result && result.errno === 0); }
        catch { finish(false); }
      };
      this.tapDbTelemetryCancels.add(cancel);
      try {
        const result = report.call(tap, { name, properties, success: onResult, fail: () => finish(false), complete: onResult });
        void Promise.resolve(result).then(value => { if (value === false) finish(false); }, () => finish(false));
      } catch { finish(false); }
      // Only host acceptance is confirmed; it is not a TapDB storage acknowledgement.
    });
  }

  protected override onConfigReady(config: ConfigResponse, identity: { userId: string; sessionId: string; isDebug: boolean }): void {
    if (this.closed || identity.sessionId !== this.tracker.currentSessionId()) return;
    if (config.tapdbContextLinkEnabled !== true || !this.telemetryRouter.enabled("tapdb")) {
      this.stopTapDbContextLinkDiscovery();
      this.tapDbContextLinkProperties = undefined;
      return;
    }
    if (this.tapDbContextLinkAttempted || typeof config.contextId !== "string"
      || !config.contextId.trim() || !identity.userId.trim()) return;
    this.tapDbContextLinkProperties ??= {
      gamealgo_context_id: config.contextId,
      gamealgo_device_id: identity.userId,
      gamealgo_is_debug: identity.isDebug,
    };
    this.reportTapDbContextLink();
    if (!this.closed && !this.tapDbContextLinkAttempted && !this.tapDbContextLinkTimer) {
      let checks = 0;
      this.tapDbContextLinkTimer = setInterval(() => {
        this.reportTapDbContextLink();
        if (this.closed || this.tapDbContextLinkAttempted || ++checks >= 20) this.stopTapDbContextLinkDiscovery();
      }, 500);
      this.tapDbContextLinkTimer.unref?.();
    }
  }

  private stopTapDbContextLinkDiscovery(): void {
    if (this.tapDbContextLinkTimer) clearInterval(this.tapDbContextLinkTimer);
    this.tapDbContextLinkTimer = undefined;
  }

  private reportTapDbContextLink(): void {
    const properties = this.tapDbContextLinkProperties;
    if (this.closed || this.tapDbContextLinkAttempted || !properties) return;
    let tap: { logEvent?: (options: TapDbEventOptions) => unknown } | undefined;
    let logEvent: ((options: TapDbEventOptions) => unknown) | undefined;
    try {
      tap = (globalThis as { tap?: typeof tap }).tap;
      logEvent = tap?.logEvent;
    } catch { return; /* The bridge may not be ready yet. */ }
    if (typeof logEvent !== "function") return;
    // One best-effort host call per client initialization, including rejected calls.
    // Set the guard before entering the bridge: callbacks may run synchronously.
    this.tapDbContextLinkAttempted = true;
    this.tapDbContextLinkProperties = undefined;
    this.stopTapDbContextLinkDiscovery();
    let settled = false;
    const finish = (accepted: boolean) => {
      if (settled || this.closed) return;
      settled = true;
      if (!accepted) {
        try { this.webLogger?.("[GameAlgoSDK] TapDB context link failed"); } catch { /* Logging must not break initialization. */ }
      }
    };
    const onResult = (result: unknown) => {
      try { finish(!!result && typeof result === "object" && "errno" in result && result.errno === 0); }
      catch { finish(false); }
    };
    try {
      // H5 uses one options object. Maker's LogEvent(name, properties) signature
      // is not supported here and can silently drop the event in the H5 bridge.
      const result = logEvent.call(tap, {
        name: TAPDB_CONTEXT_LINK_EVENT,
        properties,
        success: onResult,
        fail: () => finish(false),
        complete: onResult,
      });
      // The tested native bridge returns undefined; only its callbacks confirm
      // acceptance. Tolerate promise-based hosts without waiting for delivery.
      void Promise.resolve(result).then((value) => {
        if (value === false) finish(false);
      }, () => finish(false));
    } catch {
      finish(false);
    }
  }

  async flush(): Promise<void> {
    await this.tracker.flushUrgent();
    await this.tracker.flush();
    await this.flushManagedCloudSaves("manual_flush");
  }

  protected override defaultManagedCloudSaveNativeBackup(slot: string): ManagedCloudSaveNativeBackupAdapter | undefined {
    return new TapTapNativeFileBackup({
      namespace: this.tapFsNamespace,
      slot,
    });
  }

  /** @deprecated Hides now report a session-end snapshot during ads as well.
   * Retained for compatibility with games that already report their ad state. */
  setAdShowing(_showing: boolean): void {}

  /** Capture allow-listed campaign parameters without sending the full URL. */
  async syncUrlAttribution(options: GameAlgoWebUrlAttributionOptions = {}): Promise<UserAttributionResponse> {
    const attribution = webUrlAttribution(options);
    return await this.setAttribution({
      provider: cleanText(options.provider) ?? "web",
      status: cleanText(options.status) ?? (Object.keys(attribution).length > 0 ? "attributed" : "organic"),
      attribution,
      attributedAt: new Date().toISOString(),
    });
  }

  close(): void {
    void this.flushManagedCloudSaves("close");
    this.closed = true;
    if (this.configRecovery?.timer) clearTimeout(this.configRecovery.timer);
    this.configRecovery?.wake?.();
    this.telemetryRouter.close();
    for (const cancel of this.tapDbTelemetryCancels) cancel();
    this.stopTapDbContextLinkDiscovery();
    this.tapDbContextLinkProperties = undefined;
    this.documentTarget?.removeEventListener("visibilitychange", this.onVisibilityChange);
    this.lifecycleTarget?.removeEventListener("pagehide", this.onPageHide);
    this.lifecycleTarget?.removeEventListener("pageshow", this.onPageShow);
    this.lifecycleTarget?.removeEventListener("online", this.onOnline);
    this.lifecycleTarget?.removeEventListener("load", this.onLoad);
    if (this.tapDiscoveryTimer) clearInterval(this.tapDiscoveryTimer);
    // Some hosts provide onHide/onShow without the matching off methods.
    // Closed guards also make retained callbacks inert in those hosts.
    try { if (this.tapHideAttached) this.tapLifecycle?.offHide?.(this.onTapHide); } catch { /* Host API is optional. */ }
    try { if (this.tapShowAttached) this.tapLifecycle?.offShow?.(this.onPageShow); } catch { /* Host API is optional. */ }
    this.tracker.close();
  }

  private attachLifecycle(): void {
    this.documentTarget?.addEventListener("visibilitychange", this.onVisibilityChange);
    this.lifecycleTarget?.addEventListener("pagehide", this.onPageHide);
    this.lifecycleTarget?.addEventListener("pageshow", this.onPageShow);
    this.lifecycleTarget?.addEventListener("online", this.onOnline);
    this.lifecycleTarget?.addEventListener("load", this.onLoad);
    if (!this.attachTapLifecycle() && this.lifecycleTarget) {
      // Tap can be injected after the game's script. Discovery is bounded and
      // page/load events also retry attachment after this initial window.
      let attempts = 0;
      this.tapDiscoveryTimer = setInterval(() => {
        if (this.attachTapLifecycle() || ++attempts >= 20) {
          clearInterval(this.tapDiscoveryTimer);
          this.tapDiscoveryTimer = undefined;
        }
      }, 500);
      this.tapDiscoveryTimer.unref?.();
    }
  }

  private attachTapLifecycle(): boolean {
    if (this.closed) return false;
    const tap = this.tapLifecycle ?? (globalThis as { tap?: TapLifecycle }).tap;
    if (!tap) return false;
    if (!this.tapHideAttached && typeof tap.onHide === "function") {
      this.tapLifecycle = tap;
      this.tapHideAttached = true;
      try {
        tap.onHide(this.onTapHide);
      } catch { this.tapHideAttached = false; /* DOM listeners remain available. */ }
    }
    if (!this.tapShowAttached && typeof tap.onShow === "function") {
      this.tapLifecycle = tap;
      this.tapShowAttached = true;
      try {
        tap.onShow(this.onPageShow);
      } catch { this.tapShowAttached = false; /* DOM listeners remain available. */ }
    }
    return this.tapHideAttached && this.tapShowAttached;
  }

  private flushInBackground(): void {
    if (this.closed) return;
    void this.tracker.flushUrgent().catch(() => undefined);
    void this.tracker.flush().catch(() => undefined);
  }

  private endSessionAndFlush(reason: string): void {
    if (this.closed) return;
    this.tracker.observeSessionDurationVisibility();
    this.tracker.recordBackgroundEntered();
    const session = this.tracker.currentSessionId();
    if (this.autoSessionLifecycle && this.endedSessionId !== session) {
      if (this.tracker.trackSessionEndSnapshot({ reason })) this.endedSessionId = session;
    }
    this.flushInBackground();
    void this.flushManagedCloudSaves(reason);
  }

  private resumeSession(): void {
    if (this.closed) return;
    this.tracker.observeSessionDurationVisibility();
    const rotated = this.autoSessionLifecycle && this.tracker.rotateSessionIfIdle(this.sessionIdleTimeoutMs);
    // Short foreground restoration keeps the current session, context and config;
    // idle background gaps >= sessionIdleTimeoutMs start a fresh session and context.
    this.endedSessionId = undefined;
    if (rotated) {
      void this.refresh({ forceRefresh: true }).catch(() => undefined);
    }
  }
}

function retryableConfigError(error: unknown): boolean {
  if (!(error instanceof GameAlgoApiError)) return true;
  return error.status === 0 || error.status === 408 || error.status === 425
    || error.status === 429 || error.status >= 500;
}

export function initGameAlgoWeb(options: GameAlgoWebClientOptions): GameAlgoWebClient {
  return GameAlgoWebClient.init(options);
}

/** Extract an original TapTap ad track ID from an onClose callback result. */
export function extractAdTrackId(result: unknown): string | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const callback = result as Record<string, unknown>;
  for (const value of [callback, callback.extra, callback.msg, callback.message]) {
    let data = value;
    if (typeof data === "string") {
      try { data = JSON.parse(data); } catch { continue; }
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) continue;
    const fields = data as Record<string, unknown>;
    for (const id of [fields.trackId, fields.track_id]) {
      if (typeof id === "string" && id.trim()) return id;
    }
  }
  return undefined;
}

function classifyAdFailReason(errorCode: string | number | undefined, message: string): string {
  const lower = message.toLowerCase();
  if (errorCode === 1004 || errorCode === "1004" || lower.includes("no fill") || lower.includes("no ad") || lower.includes("无广告") || lower.includes("无合适广告")) {
    return "no_fill";
  }
  if (lower.includes("timeout") || lower.includes("timed out") || lower.includes("超时")) return "load_timeout";
  if (lower.includes("abort") || lower.includes("cancel")) return "cancelled";
  if (lower.includes("unavailable") || lower.includes("not supported") || lower.includes("不支持")) return "host_unavailable";
  if (lower.includes("busy") || lower.includes("already showing")) return "busy";
  return "show_failed";
}

function normalizeAdFailInput(source: unknown): {
  reason: string;
  errorCode?: string | number;
  errorMessage?: string;
} {
  if (source === undefined || source === null) return { reason: "unknown" };
  if (typeof source === "string") {
    const trimmed = source.trim();
    if (!trimmed) return { reason: "unknown" };
    if (/^[a-z][a-z0-9_]{0,63}$/.test(trimmed)) return { reason: trimmed };
    const message = trimmed.slice(0, MAX_AD_FAIL_ERROR_MESSAGE_LENGTH);
    return { reason: classifyAdFailReason(undefined, message), errorMessage: message };
  }
  if (source instanceof Error) {
    const rawCode = (source as { errCode?: unknown; code?: unknown; errorCode?: unknown }).errCode
      ?? (source as { code?: unknown }).code
      ?? (source as { errorCode?: unknown }).errorCode;
    const errorCode = typeof rawCode === "string" || typeof rawCode === "number" ? rawCode : undefined;
    const errorMessage = source.message.trim().slice(0, MAX_AD_FAIL_ERROR_MESSAGE_LENGTH) || undefined;
    const reason = source.name === "AbortError"
      ? "cancelled"
      : source.name === "TimeoutError"
        ? "load_timeout"
        : classifyAdFailReason(errorCode, errorMessage ?? "");
    return { reason, ...(errorCode !== undefined ? { errorCode } : {}), ...(errorMessage ? { errorMessage } : {}) };
  }
  if (typeof source === "object" && !Array.isArray(source)) {
    const obj = source as Record<string, unknown>;
    const rawCode = obj.errorCode ?? obj.errCode ?? obj.code ?? obj.errno;
    const errorCode = typeof rawCode === "string" || typeof rawCode === "number" ? rawCode : undefined;
    const rawMsg = obj.errorMessage ?? obj.errMsg ?? obj.message ?? obj.msg;
    const errorMessage = typeof rawMsg === "string" && rawMsg.trim()
      ? rawMsg.trim().slice(0, MAX_AD_FAIL_ERROR_MESSAGE_LENGTH)
      : undefined;
    const explicitReason = typeof obj.reason === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(obj.reason.trim())
      ? obj.reason.trim()
      : undefined;
    return {
      reason: explicitReason ?? classifyAdFailReason(errorCode, errorMessage ?? ""),
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(errorMessage ? { errorMessage } : {}),
    };
  }
  return { reason: "show_failed", errorMessage: String(source).slice(0, MAX_AD_FAIL_ERROR_MESSAGE_LENGTH) };
}

function browserDeviceContext(): Record<string, JsonValue> {
  const context: Record<string, JsonValue> = {};
  const os = browserOperatingSystem();
  if (os) context.os = os;
  Object.assign(context, tapDeviceContext());
  if (typeof window === "undefined") return context;
  return {
    ...context,
    viewportWidth: Math.max(0, Math.round(window.innerWidth || 0)),
    viewportHeight: Math.max(0, Math.round(window.innerHeight || 0)),
    devicePixelRatio: Number.isFinite(window.devicePixelRatio) ? window.devicePixelRatio : 1,
    touchPoints: typeof navigator === "undefined" ? 0 : navigator.maxTouchPoints || 0,
    standalone: typeof matchMedia === "function" ? matchMedia("(display-mode: standalone)").matches : false,
  };
}

function normalizeOperatingSystem(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.trim().toLowerCase().replace(/[\s_-]+/g, "");
  const names: Record<string, string> = {
    ios: "ios", ipados: "ios", iphoneos: "ios", android: "android",
    mac: "macos", macos: "macos", macosx: "macos", darwin: "macos",
    windows: "windows", windowsnt: "windows", win32: "windows", win64: "windows",
    linux: "linux", harmonyos: "harmonyos", openharmony: "harmonyos", ohos: "harmonyos",
  };
  return Object.prototype.hasOwnProperty.call(names, name) ? names[name] : undefined;
}

function browserOperatingSystem(): string | undefined {
  if (typeof navigator === "undefined") return undefined;
  const ua = navigator.userAgent || "";
  const platform = navigator.platform || "";
  if (/HarmonyOS|OpenHarmony/i.test(ua)) return "harmonyos";
  if (/Android/i.test(ua)) return "android";
  if (/iPhone|iPad|iPod/i.test(ua) || (/Mac/i.test(platform) && navigator.maxTouchPoints > 1)) return "ios";
  if (/Windows/i.test(ua)) return "windows";
  if (/Macintosh|Mac OS X/i.test(ua)) return "macos";
  if (/Linux/i.test(ua) || /^Linux/i.test(platform)) return "linux";
  return normalizeOperatingSystem(platform);
}

function withoutRuntimeIdentity(device?: Record<string, JsonValue>): Record<string, JsonValue> {
  const result = { ...device };
  for (const key of RUNTIME_IDENTITY_FIELDS) delete result[key];
  return result;
}

function runtimeMiniappId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text.length <= 128 && /^tapmc[a-z0-9]+$/.test(text) ? text : undefined;
}

type TapLoginHost = {
  login?: (options: {
    success?: (result: unknown) => void;
    fail?: (error: unknown) => void;
    complete?: (result: unknown) => void;
  }) => void;
};

function invokeTapLoginCode(tap: TapLoginHost, timeoutMs = 5_000): Promise<string | undefined> {
  if (typeof tap.login !== "function") return Promise.resolve(undefined);
  return new Promise<string | undefined>((resolve) => {
    let settled = false;
    const finish = (code?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(code);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    timer.unref?.();
    try {
      tap.login!({
        success: (res: unknown) => {
          const code = res && typeof res === "object" && typeof (res as { code?: unknown }).code === "string"
            ? (res as { code: string }).code.trim()
            : "";
          finish(code || undefined);
        },
        fail: () => finish(undefined),
      });
    } catch {
      finish(undefined);
    }
  });
}

function tapRuntimeIdentity(): Record<string, JsonValue> {
  try {
    const tap = (globalThis as { tap?: { getAccountInfoSync?: () => unknown } }).tap;
    if (typeof tap?.getAccountInfoSync !== "function") return {};
    const value = tap.getAccountInfoSync();
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    if (typeof (value as { then?: unknown }).then === "function") {
      void Promise.resolve(value).catch(() => undefined);
      return {};
    }
    const miniProgram = (value as { miniProgram?: unknown }).miniProgram;
    if (!miniProgram || typeof miniProgram !== "object" || Array.isArray(miniProgram)) return {};
    const miniappId = runtimeMiniappId((miniProgram as { appId?: unknown }).appId);
    // Do not use host.appId (the TapTap container), plugin IDs, URLs or game options.
    return miniappId ? { runtimeMiniappId: miniappId } : {};
  } catch {
    return {};
  }
}

function tapDeviceContext(): Record<string, JsonValue> {
  try {
    const tap = (globalThis as { tap?: { getDeviceInfo?: () => unknown } }).tap;
    if (typeof tap?.getDeviceInfo !== "function") return {};
    const value = tap.getDeviceInfo();
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const info = value as Record<string, unknown>;
    if (typeof info.then === "function") {
      void Promise.resolve(value).catch(() => undefined);
      return {};
    }
    const system = typeof info.system === "string" ? info.system.trim() : "";
    const systemName = system.match(/^(iOS|iPadOS|iPhone OS|Android|Windows(?: NT)?|macOS|Mac OS X|HarmonyOS|OpenHarmony|Linux)\b/i)?.[1];
    const os = normalizeOperatingSystem(info.platform) ?? normalizeOperatingSystem(systemName);
    if (!os) return {};
    const context: Record<string, JsonValue> = { os };
    // TapTap iOS returns "26.5"; some hosts include the OS name. UA versions
    // may be frozen for compatibility and are deliberately not used here.
    const version = systemName ? system.slice(systemName.length).trim() : system;
    if ((!systemName || normalizeOperatingSystem(systemName) === os) && /^\d+(?:[._]\d+){0,5}$/.test(version)) {
      context.osVersion = version.replace(/_/g, ".");
    }
    return context;
  } catch {
    return {};
  }
}

function webUrlAttribution(options: GameAlgoWebUrlAttributionOptions): Record<string, JsonValue> {
  const rawUrl = options.url ?? (typeof location === "undefined" ? undefined : location.href);
  if (!rawUrl) return {};
  let url: URL;
  try {
    url = rawUrl instanceof URL ? rawUrl : new URL(rawUrl);
  } catch {
    return {};
  }
  const names = (options.parameterNames ?? DEFAULT_WEB_ATTRIBUTION_PARAMETERS)
    .map((name) => name.trim())
    .filter((name, index, values) => /^[A-Za-z0-9_.-]{1,64}$/.test(name) && values.indexOf(name) === index)
    .slice(0, 32);
  const attribution: Record<string, JsonValue> = {};
  for (const name of names) {
    const value = cleanText(url.searchParams.get(name));
    if (value) attribution[name] = value.slice(0, 512);
  }
  const referrer = cleanText(options.referrer ?? (typeof document === "undefined" ? undefined : document.referrer));
  if (referrer) {
    try {
      attribution.referrerHost = new URL(referrer).host.slice(0, 255);
    } catch {
      // Do not upload malformed or full referrer values.
    }
  }
  return attribution;
}

function cleanText(value: string | null | undefined): string | undefined {
  const cleaned = value?.trim();
  return cleaned || undefined;
}

function requestBodyBytes(body: BodyInit | null | undefined): number {
  return typeof body === "string" ? encodeUtf8(body).byteLength : Number.POSITIVE_INFINITY;
}

export { GameAlgoBrowserStorage } from "./browser-storage.ts";
export { defineJsonRoomProtocol, defineMultiplayerProtocol } from "./multiplayer-protocol.ts";
export { SERVER_HOST_SEAT } from "./multiplayer-wire.ts";
export { BinaryReader, BinaryWriter } from "./binary-codec.ts";
export {
  defineEntityDeltaCodec,
  ENTITY_DELTA_MAGIC,
  type EntityCollection,
  type EntityDeltaApplyResult,
  type EntityDeltaCodec,
  type EntityDeltaCodecOptions,
  type EntityDeltaEncodeInput,
  type EntityDeltaPacket,
  type EntityDeltaPeek,
  type EntityDeltaTracker,
  type EntityFieldSpec,
  type EntityFieldType,
} from "./entity-delta.ts";
export { gunzipBytes, inflateRawBytes } from "./gzip-inflate.ts";
export {
  connectRoom,
  GameAlgoMatchmakingClient,
  GameAlgoMultiplayerError,
  LobbyHandle,
  MatchHandle,
  MultiplayerInputQueue,
  MultiplayerRoom,
} from "./multiplayer.ts";
export type { GameAlgoBrowserStorageOptions } from "./browser-storage.ts";
export type { JsonRoomProtocolDefinition, MultiplayerFieldSchema, MultiplayerPrimitive, MultiplayerProtocol, MultiplayerProtocolDefinition, MultiplayerStructSchema } from "./multiplayer-protocol.ts";
export type {
  ConnectRoomOptions,
  CreateLobbyOptions,
  GameAlgoMatchmakingClientOptions,
  InputQueueOptions,
  JoinLobbyOptions,
  LobbyListOptions,
  LobbyMetadata,
  LobbyPage,
  LobbySnapshot,
  LobbySummary,
  MatchedRoom,
  MatchJoinOptions,
  MultiplayerAuthority,
  MultiplayerChunkEvent,
  MultiplayerErrorPhase,
  MultiplayerEventSendOptions,
  MultiplayerJoinRequestEvent,
  MultiplayerMemberAdmittedEvent,
  MultiplayerPresenceEvent,
  MultiplayerPresenceOptions,
  MultiplayerRawMessage,
  MultiplayerRawSendOptions,
  MultiplayerRoomMember,
  MultiplayerRoomState,
  MultiplayerRoomStats,
  MultiplayerSnapshotDownloadResult,
  MultiplayerSnapshotReadyEvent,
  MultiplayerSnapshotUploadOptions,
  MultiplayerSnapshotUploadResult,
  MultiplayerSocketFactory,
  PlayerProfile,
} from "./multiplayer.ts";
export type {
  CloudActionInvokeOptions,
  CloudActionInvokeResult,
  CloudKvBatchResponse,
  CloudKvGetOptions,
  CloudKvItem,
  CloudKvMgetOptions,
  CloudKvQueryByScoreOptions,
  CloudKvQueryItem,
  CloudKvQueryResponse,
  CloudKvReadResult,
  CloudKvSortOrder,
  CloudPayloadEncoding,
  CloudRequestOptions,
  CloudSaveConflictCurrent,
  CloudSaveDeleteOptions,
  CloudSaveDeleteResult,
  CloudSaveGetOptions,
  CloudSaveListOptions,
  CloudSaveListResponse,
  CloudSavePutOptions,
  CloudSaveReadResult,
  CloudSaveScope,
  CloudSaveSlotSummary,
  CloudSaveUpdateOptions,
  CloudSaveUpdater,
  CloudSaveUpdaterMeta,
  CloudSaveWriteResult,
  ManagedCloudSave,
  ManagedCloudSaveCloudStatus,
  ManagedCloudSaveConflict,
  ManagedCloudSaveDiagnostics,
  ManagedCloudSaveFlushResult,
  ManagedCloudSaveLoadResult,
  ManagedCloudSaveMergeContext,
  ManagedCloudSaveMergeDecision,
  ManagedCloudSaveNativeBackupAdapter,
  ManagedCloudSaveOptions,
  ManagedCloudSavePayloadFieldSize,
  ManagedCloudSavePayloadWarning,
  ManagedCloudSaveSetResult,
  ManagedCloudSaveSource,
  ManagedCloudSaveSourceMeta,
  ManagedCloudSaveSyncState,
  CloudShareCreateOptions,
  CloudShareCreateResult,
  CloudShareGetOptions,
  CloudShareReadResult,
  CloudStorageEnv,
  CloudUserRequestOptions,
  ConfigResponse,
  CurrencySource,
  CurrencySummaryPayload,
  EventBatchResponse,
  EventPayload,
  FetchConfigOptions,
  GameAlgoExecutionResult,
  GameAlgoPlayerPhase,
  GameAlgoScriptInput,
  GameAlgoScriptRuntime,
  GameAlgoSessionCounters,
  GameAlgoSessionStatePatch,
  GameAlgoSessionStateSnapshot,
  GameAlgoSessionStateValue,
  GameAlgoSetPageOptions,
  GameAlgoStorage,
  GameAlgoUserIdentity,
  JsonValue,
  LeaderboardEntry,
  LeaderboardMeView,
  LeaderboardMyRankOptions,
  LeaderboardMyRankResponse,
  LeaderboardPeriodInfo,
  LeaderboardPeriodType,
  LeaderboardQueryOptions,
  LeaderboardResponse,
  LeaderboardSortOrder,
  LeaderboardSubmitOptions,
  LeaderboardSubmitPeriodResult,
  LeaderboardSubmitResponse,
  LeaderboardUpdateStrategy,
  TrackEventOptions,
  UserAttributionResponse,
} from "../../rest-api/src/types.ts";

/** Preferred names for TapTap H5; legacy Web names remain aliases to the same implementation. */
export { GameAlgoWebClient as GameAlgoTapTapH5Client };
export type GameAlgoTapTapH5ClientOptions = GameAlgoWebClientOptions;
export type GameAlgoTapTapH5UrlAttributionOptions = GameAlgoWebUrlAttributionOptions;
export const GAMEALGO_TAPTAP_H5_SDK_VERSION = GAMEALGO_WEB_SDK_VERSION;

/** GamePropel is the current brand; aliases preserve one runtime and storage namespace. */
export { GameAlgoWebClient as GamePropelTapTapH5Client };
export { GameAlgoBrowserStorage as GamePropelBrowserStorage } from "./browser-storage.ts";
export type GamePropelTapTapH5ClientOptions = GameAlgoWebClientOptions;
export type GamePropelTapTapH5UrlAttributionOptions = GameAlgoWebUrlAttributionOptions;
export const initGamePropelTapTapH5 = initGameAlgoWeb;
export const GAMEPROPEL_TAPTAP_H5_SDK_VERSION = GAMEALGO_TAPTAP_H5_SDK_VERSION;

export type * from "../../rest-api/src/liveops.ts";
export type * from "../../rest-api/src/social.ts";
