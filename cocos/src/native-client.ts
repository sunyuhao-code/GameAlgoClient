import type * as LiveOps from "../../rest-api/src/liveops.ts";
import { GameAlgoRestClient } from "../../rest-api/src/core-client.ts";
import { CurrencyAggregator, type CurrencyFlushReason } from "../../rest-api/src/currency-tracker.ts";
import { RewardVideoManager, type RewardAdSpace, type RewardAdSpaceOptions } from "../../rest-api/src/reward-video-manager.ts";
import type {
  CloudActionInvokeOptions,
  CloudActionInvokeResult,
  CloudKvGetOptions,
  CloudKvQueryByScoreOptions,
  CloudKvQueryResponse,
  CloudKvReadResult,
  CloudSaveDeleteOptions,
  CloudSaveDeleteResult,
  CloudSaveGetOptions,
  CloudSaveListOptions,
  CloudSaveListResponse,
  CloudSavePutOptions,
  CloudSaveReadResult,
  CloudSaveUpdateOptions,
  CloudSaveUpdater,
  CloudSaveWriteResult,
  CloudShareCreateOptions,
  CloudShareCreateResult,
  CloudShareGetOptions,
  CloudShareReadResult,
  ContextIdentifierResponse,
  CurrencySource,
  ExperimentAssignment,
  FetchConfigOptions,
  GameAlgoDDADecision,
  GameAlgoExecutionResult,
  GameAlgoSetPageOptions,
  GameAlgoSessionStatePatch,
  GameAlgoStorage,
  GameAlgoUserIdentity,
  JsonValue,
  LeaderboardMyRankOptions,
  LeaderboardMyRankResponse,
  LeaderboardQueryOptions,
  LeaderboardResponse,
  LeaderboardSubmitOptions,
  LeaderboardSubmitResponse,
  ManagedCloudSave,
  ManagedCloudSaveOptions,
  TrackEventOptions,
  UserAttributionInput,
  UserAttributionResponse,
} from "../../rest-api/src/types.ts";
import type { NativeRewardVideoAd, RewardVideoHost } from "../../rest-api/src/reward-video-ad.ts";
import { GameAlgoMatchmakingClient, type MultiplayerSocketFactory } from "../../taptap-h5/src/multiplayer.ts";
import { CocosNativeBridge, type CocosNativePlatform, type CocosNativeTransport } from "./native-bridge.ts";
import { buildCocosDeviceMetadata, type CocosEngineContext } from "./runtime.ts";

export type CocosNativeRewardedAdAdapter = RewardVideoHost<{ adUnitId: string }> & {
  createRewardedVideoAd(options: { adUnitId: string }): NativeRewardVideoAd;
};

export interface CocosNativeIdentitySnapshot {
  userId: string;
  sessionId: string;
  isReady: boolean;
  nativeSdkVersion?: string;
}

export interface CocosConfigReaderView {
  value<T extends JsonValue = JsonValue>(path: string, fallback?: T, fileName?: string): T;
  string(path: string, fallback?: string, fileName?: string): string;
  number(path: string, fallback?: number, fileName?: string): number;
  bool(path: string, fallback?: boolean, fileName?: string): boolean;
}

export interface CocosExperimentExecutorView {
  readonly key: string;
  readonly isReady: boolean;
  assignment(): ExperimentAssignment | undefined;
  variant(fallback?: string): string;
  config<T extends JsonValue = JsonValue>(fallback?: T): T | undefined;
  value<T extends JsonValue = JsonValue>(path: string, fallback?: T): T;
  string(path: string, fallback?: string): string;
  number(path: string, fallback?: number): number;
  bool(path: string, fallback?: boolean): boolean;
  execute(state: JsonValue): Promise<GameAlgoExecutionResult | undefined>;
}

export interface CocosDDAControllerView {
  readonly key: string;
  recordBehavior(behavior: string, amount?: number): Promise<void>;
  completeStep(stepId?: string): Promise<void>;
  reset(scope?: "all" | "step" | "session"): Promise<void>;
  decide(context?: JsonValue): Promise<GameAlgoDDADecision>;
}

export interface CocosTrackerView {
  track(eventType: string, payload?: JsonValue, options?: TrackEventOptions): boolean;
  trackEvent(type: string, payload?: JsonValue, options?: TrackEventOptions): boolean;
  trackLevelStart(payload?: JsonValue): boolean;
  trackLevelEnd(payload?: JsonValue): boolean;
  trackSessionEnd(payload?: JsonValue): boolean;
  trackMilestone(milestoneType: string, milestonePoint: string, payload?: JsonValue): boolean;
  trackAdOffer(adPlacementId: string, payload?: JsonValue): boolean;
  trackAdFail(adPlacementId: string, reason?: string, payload?: JsonValue): boolean;
  trackAdPlacement(adPlacementId: string, revenue: number, networkOrPayload?: string | JsonValue, payload?: JsonValue): boolean;
  trackPurchase(productId: string, revenue: number, currency: string, payload?: JsonValue): boolean;
  trackCurrency(currency: string, delta: number, source?: CurrencySource | string, balanceAfter?: number): boolean;
  trackCurrencyGain(currency: string, amount: number, source?: CurrencySource | string, balanceAfter?: number): boolean;
  trackCurrencySpend(currency: string, amount: number, balanceAfter?: number): boolean;
  setPage(pageName: string, options?: GameAlgoSetPageOptions): void;
  setSessionState(patch: GameAlgoSessionStatePatch): void;
  clearSessionState(keys?: readonly string[]): void;
  setDebug(isDebug: boolean): void;
  currentSessionId(): string;
}

export interface CocosNativeClientOptions {
  baseUrl: string;
  gameKey: string;
  experimentIntegrationVersion: number;
  appVersion?: string;
  accountUserId?: string;
  accountUserCreatedAt?: string;
  isDebug?: boolean;
  isOldUser?: boolean;
  enableLogging?: boolean;
  device?: Record<string, JsonValue>;
  cocos?: CocosEngineContext;
  nativeTransport?: CocosNativeTransport;
  fetchImpl?: typeof fetch;
  multiplayerControllerUrl?: string;
  multiplayerSocketFactory?: MultiplayerSocketFactory;
  nativeAdAdapter?: CocosNativeRewardedAdAdapter;
}

class MemoryStorage implements GameAlgoStorage {
  private readonly store = new Map<string, string>();
  getItem(key: string): string | null { return this.store.get(key) ?? null; }
  setItem(key: string, value: string): void { this.store.set(key, value); }
  removeItem(key: string): void { this.store.delete(key); }
}

function asObjectPayload(payload: JsonValue | undefined): Record<string, JsonValue> {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    return { ...(payload as Record<string, JsonValue>) };
  }
  return {};
}

/**
 * Native Android / iOS adapter for Cocos Creator 3.x.
 *
 * - Owns durable telemetry, hardware device context, remote config, parameter/Rust script
 *   experiments, DDA, and attribution via the official Android / iOS SDK over JSB.
 * - Exposes L1 Cloud Save, Leaderboards, and Multiplayer over JSB HTTP/WebSocket using
 *   the exact identity (userId/sessionId/accountUserId) synchronized from the native SDK.
 */
export class CocosNativeClient {
  readonly platform: CocosNativePlatform;
  readonly bridge: CocosNativeBridge;
  readonly config: CocosConfigReaderView;
  readonly tracker: CocosTrackerView;
  readonly multiplayer: GameAlgoMatchmakingClient;

  private readonly cloudClient: GameAlgoRestClient;
  private readonly currencyAggregator: CurrencyAggregator;
  private readonly accountUserId?: string;
  private readonly ads?: RewardVideoManager;
  private cachedIdentity: CocosNativeIdentitySnapshot;
  private closed = false;

  constructor(platform: CocosNativePlatform, options: CocosNativeClientOptions, sdkVersion: string) {
    this.platform = platform;
    this.accountUserId = options.accountUserId;
    this.bridge = new CocosNativeBridge(platform, {
      cocos: options.cocos,
      transport: options.nativeTransport,
    });

    const device = buildCocosDeviceMetadata(options.device, options.cocos);
    const initResult = this.bridge.initialize({
      baseUrl: options.baseUrl,
      gameKey: options.gameKey,
      appVersion: options.appVersion ?? "",
      experimentIntegrationVersion: options.experimentIntegrationVersion,
      accountUserId: options.accountUserId,
      accountUserCreatedAt: options.accountUserCreatedAt,
      isDebug: options.isDebug === true,
      ...(options.isOldUser !== undefined ? { isOldUser: options.isOldUser } : {}),
      enableLogging: options.enableLogging === true,
      device,
    });

    this.cachedIdentity = {
      userId: typeof initResult.userId === "string" ? initResult.userId : "",
      sessionId: typeof initResult.sessionId === "string" ? initResult.sessionId : "",
      isReady: initResult.isReady === true,
      nativeSdkVersion: typeof initResult.nativeSdkVersion === "string" ? initResult.nativeSdkVersion : undefined,
    };

    // Lightweight auxiliary REST client for Live Ops, Cloud Save, KV, Share, Actions and Leaderboards.
    // Telemetry timers are disabled (eventFlushIntervalMs: 0) so native SDK remains the sole telemetry owner.
    this.cloudClient = new GameAlgoRestClient({
      baseUrl: options.baseUrl,
      gameKey: options.gameKey,
      platform,
      sdkVersion,
      appVersion: options.appVersion,
      ...(this.cachedIdentity.userId ? { userId: this.cachedIdentity.userId } : {}),
      accountUserId: options.accountUserId,
      accountUserCreatedAt: options.accountUserCreatedAt,
      experimentIntegrationVersion: options.experimentIntegrationVersion,
      isDebug: options.isDebug,
      storage: new MemoryStorage(),
      fetchImpl: options.fetchImpl,
      eventFlushIntervalMs: 0,
      logger: false,
      device,
    });

    this.currencyAggregator = new CurrencyAggregator();

    if (options.nativeAdAdapter) {
      const adapter = options.nativeAdAdapter;
      this.ads = new RewardVideoManager({
        host: () => adapter,
        report: (adPlacementId, payload, values) => {
          const result = values[0] as { isEnded?: boolean } | undefined;
          const merged: Record<string, JsonValue> = {
            ...payload,
            ...(typeof result?.isEnded === "boolean" ? { isEnded: result.isEnded } : {}),
          };
          const ok = this.tracker.trackAdPlacement(adPlacementId, 0, platform, merged);
          void this.flush().catch(() => undefined);
          return ok;
        },
        reportFail: (adPlacementId, payload, reason, details) => this.tracker.trackAdFail(adPlacementId, reason, {
          ...payload,
          ...(details.errorCode !== undefined ? { errorCode: details.errorCode } : {}),
          ...(details.errorMessage ? { errorMessage: details.errorMessage } : {}),
        }),
      });
    }

    this.config = {
      value: <T extends JsonValue = JsonValue>(path: string, fallback?: T, fileName?: string): T => (
        this.bridge.read<T>("config", {
          path,
          fallback: fallback === undefined ? null : fallback,
          ...(fileName ? { fileName } : {}),
        })
      ),
      string: (path: string, fallback = "", fileName?: string): string => {
        const value = this.config.value(path, fallback, fileName);
        return typeof value === "string" ? value : fallback;
      },
      number: (path: string, fallback = 0, fileName?: string): number => {
        const value = this.config.value(path, fallback, fileName);
        return typeof value === "number" && Number.isFinite(value) ? value : fallback;
      },
      bool: (path: string, fallback = false, fileName?: string): boolean => {
        const value = this.config.value(path, fallback, fileName);
        return typeof value === "boolean" ? value : fallback;
      },
    };

    const fireAndForget = (method: string, args: Record<string, unknown>): boolean => {
      if (this.closed) return false;
      void this.bridge.send(method, args).catch(() => undefined);
      return true;
    };

    this.tracker = {
      track: (eventType, payload) => fireAndForget("event", { name: eventType, payload: asObjectPayload(payload) }),
      trackEvent: (type, payload) => fireAndForget("event", { name: type, payload: asObjectPayload(payload) }),
      trackLevelStart: (payload) => fireAndForget("levelStart", { payload: asObjectPayload(payload) }),
      trackLevelEnd: (payload) => fireAndForget("levelEnd", { payload: asObjectPayload(payload) }),
      trackSessionEnd: (payload) => {
        this.flushCurrency("session_end");
        return fireAndForget("sessionEnd", { payload: asObjectPayload(payload) });
      },
      trackMilestone: (type, point, payload) => fireAndForget("milestone", {
        type,
        point,
        payload: asObjectPayload(payload),
      }),
      trackAdOffer: (adPlacementId, payload) => fireAndForget("event", {
        name: "ad_offer",
        payload: { ...asObjectPayload(payload), ad_placement_id: adPlacementId },
      }),
      trackAdFail: (adPlacementId, reason = "unknown", payload) => fireAndForget("event", {
        name: "ad_fail",
        payload: { ...asObjectPayload(payload), ad_placement_id: adPlacementId, reason },
      }),
      trackAdPlacement: (adPlacementId, revenue, networkOrPayload, payload) => {
        const isNetwork = typeof networkOrPayload === "string";
        return fireAndForget("ad", {
          adPlacementId,
          revenue,
          network: isNetwork ? networkOrPayload : undefined,
          payload: asObjectPayload(isNetwork ? payload : networkOrPayload),
        });
      },
      trackPurchase: (productId, revenue, currency, payload) => fireAndForget("purchase", {
        productId,
        revenue,
        currency,
        payload: asObjectPayload(payload),
      }),
      trackCurrency: (currency, delta, source, balanceAfter) => (
        !this.closed && this.currencyAggregator.track(currency, delta, source, balanceAfter, this.getForegroundTimeMs())
      ),
      trackCurrencyGain: (currency, amount, source, balanceAfter) => (
        !this.closed && typeof amount === "number" && Number.isFinite(amount) && amount > 0
        && this.currencyAggregator.track(currency, amount, source, balanceAfter, this.getForegroundTimeMs())
      ),
      trackCurrencySpend: (currency, amount, balanceAfter) => (
        !this.closed && typeof amount === "number" && Number.isFinite(amount) && amount > 0
        && this.currencyAggregator.track(currency, -amount, "gameplay", balanceAfter, this.getForegroundTimeMs())
      ),
      setPage: (pageName, pageOptions) => {
        const phaseProvided = Boolean(pageOptions && Object.prototype.hasOwnProperty.call(pageOptions, "phase"));
        void fireAndForget("setPage", {
          pageId: pageName,
          phaseProvided,
          ...(phaseProvided ? { phase: pageOptions?.phase ?? null } : {}),
        });
      },
      setSessionState: (patch) => {
        void fireAndForget("setSessionState", { patch });
      },
      clearSessionState: (keys) => {
        void fireAndForget("clearSessionState", { ...(keys ? { keys: [...keys] } : {}) });
      },
      setDebug: (isDebug) => {
        void fireAndForget("setDebug", { isDebug: Boolean(isDebug) });
      },
      currentSessionId: () => this.refreshIdentitySync().sessionId,
    };

    this.multiplayer = new GameAlgoMatchmakingClient({
      apiBaseUrl: options.baseUrl,
      gameKey: options.gameKey,
      controllerUrl: options.multiplayerControllerUrl,
      fetchImpl: options.fetchImpl ?? fetch.bind(globalThis),
      socketFactory: options.multiplayerSocketFactory,
      identity: async () => {
        const id = this.refreshIdentitySync();
        if (!id.userId) {
          await this.waitForReady(3_000).catch(() => false);
        }
        const resolved = this.refreshIdentitySync();
        return { userId: resolved.userId, sessionId: resolved.sessionId };
      },
    });
  }

  refreshIdentitySync(): CocosNativeIdentitySnapshot {
    if (this.closed) return this.cachedIdentity;
    try {
      const raw = this.bridge.read<Record<string, JsonValue>>("identity");
      if (raw && typeof raw === "object") {
        this.cachedIdentity = {
          userId: typeof raw.userId === "string" ? raw.userId : this.cachedIdentity.userId,
          sessionId: typeof raw.sessionId === "string" ? raw.sessionId : this.cachedIdentity.sessionId,
          isReady: raw.isReady === true,
          nativeSdkVersion: typeof raw.nativeSdkVersion === "string"
            ? raw.nativeSdkVersion
            : this.cachedIdentity.nativeSdkVersion,
        };
      }
    } catch {
      // Keep last known snapshot if native read temporarily fails.
    }
    return this.cachedIdentity;
  }

  async waitForReady(timeoutMs = 5_000): Promise<boolean> {
    const ready = await this.bridge.send<boolean>("ready", { timeoutMs }, Math.max(timeoutMs + 5_000, 10_000));
    this.refreshIdentitySync();
    return Boolean(ready);
  }

  async refresh(options: FetchConfigOptions = {}): Promise<void> {
    await this.bridge.send("refresh", { forceRefresh: options.forceRefresh === true });
    this.refreshIdentitySync();
  }

  private flushCurrency(reason: CurrencyFlushReason): void {
    const summaries = this.currencyAggregator.drainForLifecycle(reason, {
      totalForegroundMs: this.getForegroundTimeMs(),
      nowMs: Date.now(),
      force: true,
    });
    for (const summary of summaries) {
      void this.bridge.send("event", { name: "currency_summary", payload: summary }).catch(() => undefined);
    }
  }

  async newSession(sessionId?: string): Promise<void> {
    this.flushCurrency("new_session");
    this.currencyAggregator.resetSession();
    await this.bridge.send("newSession", { ...(sessionId ? { sessionId } : {}) });
    this.refreshIdentitySync();
  }

  async flush(): Promise<void> {
    this.flushCurrency("background");
    await this.bridge.send("flush");
  }

  getForegroundTimeMs(): number {
    return this.bridge.getForegroundTimeMs();
  }

  async userIdentity(): Promise<GameAlgoUserIdentity> {
    const id = this.refreshIdentitySync();
    const epoch = new Date(0).toISOString();
    return {
      userId: id.userId,
      userCreatedAt: epoch,
      userCreatedLocalAt: epoch,
      ...(this.accountUserId ? { accountUserId: this.accountUserId } : {}),
    };
  }

  executor(key: string): CocosExperimentExecutorView {
    const getAssignment = (): ExperimentAssignment | undefined => {
      const raw = this.bridge.read<JsonValue>("assignment", { strategy: key });
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
      return raw as unknown as ExperimentAssignment;
    };
    const readValue = <T extends JsonValue = JsonValue>(path: string, fallback?: T): T => (
      this.bridge.read<T>("strategyConfig", {
        strategy: key,
        path,
        fallback: fallback === undefined ? null : fallback,
      })
    );
    return {
      key,
      get isReady(): boolean { return getAssignment() !== undefined; },
      assignment: getAssignment,
      variant: (fallback = "control"): string => getAssignment()?.variant ?? fallback,
      config: <T extends JsonValue = JsonValue>(fallback?: T): T | undefined => {
        const assignment = getAssignment();
        return (assignment ? assignment.config : fallback) as T | undefined;
      },
      value: readValue,
      string: (path: string, fallback = ""): string => {
        const v = readValue(path, fallback);
        return typeof v === "string" ? v : fallback;
      },
      number: (path: string, fallback = 0): number => {
        const v = readValue(path, fallback);
        return typeof v === "number" && Number.isFinite(v) ? v : fallback;
      },
      bool: (path: string, fallback = false): boolean => {
        const v = readValue(path, fallback);
        return typeof v === "boolean" ? v : fallback;
      },
      execute: async (state: JsonValue): Promise<GameAlgoExecutionResult | undefined> => {
        const raw = await this.bridge.send<JsonValue>("execute", { strategy: key, state });
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
        return raw as unknown as GameAlgoExecutionResult;
      },
    };
  }

  dda(key: string): CocosDDAControllerView {
    return {
      key,
      recordBehavior: async (behavior: string, amount = 1): Promise<void> => {
        await this.bridge.send("ddaRecord", { strategy: key, behavior, amount });
      },
      completeStep: async (stepId?: string): Promise<void> => {
        await this.bridge.send("ddaComplete", { strategy: key, ...(stepId ? { stepId } : {}) });
      },
      reset: async (scope: "all" | "step" | "session" = "all"): Promise<void> => {
        await this.bridge.send("ddaReset", { strategy: key, scope });
      },
      decide: async (context: JsonValue = {}): Promise<GameAlgoDDADecision> => (
        await this.bridge.send("ddaDecide", { strategy: key, context }) as unknown as GameAlgoDDADecision
      ),
    };
  }

  createAdSpace(options: RewardAdSpaceOptions): RewardAdSpace {
    if (!this.ads) {
      throw new Error(
        `No nativeAdAdapter configured for Cocos ${this.platform}; pass options.nativeAdAdapter or call tracker.trackAdPlacement() from your native ad mediation callback`,
      );
    }
    return this.ads.createAdSpace(options);
  }

  async setAttribution(input: UserAttributionInput): Promise<UserAttributionResponse> {
    return await this.bridge.send("attribution", {
      provider: input.provider,
      attribution: input.attribution,
    }) as unknown as UserAttributionResponse;
  }

  async configureAdjustServerCallbackParams(setter: (key: string, value: string) => void): Promise<void> {
    const params = await this.bridge.send<Record<string, JsonValue>>("adjustParams");
    if (params && typeof params === "object") {
      for (const [k, v] of Object.entries(params)) {
        if (typeof v === "string") setter(k, v);
      }
    }
  }

  async setAdjustAdid(value: string | null, observedAt?: string): Promise<ContextIdentifierResponse> {
    return await this.bridge.send("identifier", { type: "adjustAdid", value: value ?? "", observedAt }) as unknown as ContextIdentifierResponse;
  }

  async setFirebaseAppInstanceId(value: string | null, observedAt?: string): Promise<ContextIdentifierResponse> {
    return await this.bridge.send("identifier", { type: "firebaseAppInstanceId", value: value ?? "", observedAt }) as unknown as ContextIdentifierResponse;
  }

  async setGoogleAdvertisingId(value: string | null, observedAt?: string): Promise<ContextIdentifierResponse> {
    return await this.bridge.send("identifier", { type: "googleAdvertisingId", value: value ?? "", observedAt }) as unknown as ContextIdentifierResponse;
  }

  async setIdfa(value: string | null, observedAt?: string): Promise<ContextIdentifierResponse> {
    return await this.bridge.send("identifier", { type: "idfa", value: value ?? "", observedAt }) as unknown as ContextIdentifierResponse;
  }

  async setIdfv(value: string | null, observedAt?: string): Promise<ContextIdentifierResponse> {
    return await this.bridge.send("identifier", { type: "idfv", value: value ?? "", observedAt }) as unknown as ContextIdentifierResponse;
  }

  async setCaid(values: Array<{ caid: string; version: string }>, observedAt?: string): Promise<ContextIdentifierResponse> {
    return await this.bridge.send("caid", { values, observedAt }) as unknown as ContextIdentifierResponse;
  }

  private async syncCloudIdentity(): Promise<{ client: GameAlgoRestClient; userId?: string }> {
    const id = this.refreshIdentitySync();
    if (!id.userId) {
      await this.waitForReady(3_000).catch(() => false);
    }
    const resolved = this.refreshIdentitySync();
    if (resolved.userId) {
      this.cloudClient.tracker.identify(resolved.userId, resolved.sessionId || undefined, undefined, this.accountUserId);
    }
    return { client: this.cloudClient, userId: resolved.userId || undefined };
  }

  // --- Live Ops ---
  getLiveOpsState(options: LiveOps.LiveOpsStateOptions = {}): Promise<LiveOps.LiveOpsState> {
    return this.cloudClient.getLiveOpsState(options);
  }

  syncLiveOpsPlayer(input: LiveOps.LiveOpsPlayerInput = {}, options?: LiveOps.LiveOpsRequestOptions): Promise<LiveOps.LiveOpsSyncResult> {
    return this.cloudClient.syncLiveOpsPlayer(input, options);
  }

  listLiveOpsMail(options?: LiveOps.LiveOpsRequestOptions): Promise<LiveOps.LiveOpsInbox> {
    return this.cloudClient.listLiveOpsMail(options);
  }

  claimLiveOpsMail(mailId: string, options?: LiveOps.LiveOpsRequestOptions): Promise<LiveOps.LiveOpsClaimResult> {
    return this.cloudClient.claimLiveOpsMail(mailId, options);
  }

  redeemLiveOpsCode(code: string, options?: LiveOps.LiveOpsRequestOptions): Promise<LiveOps.LiveOpsRedeemResult> {
    return this.cloudClient.redeemLiveOpsCode(code, options);
  }

  submitLiveOpsFeedback(input: LiveOps.LiveOpsFeedbackInput, options?: LiveOps.LiveOpsRequestOptions): Promise<LiveOps.LiveOpsFeedbackResult> {
    return this.cloudClient.submitLiveOpsFeedback(input, options);
  }

  recordLiveOpsLedger(input: LiveOps.LiveOpsLedgerInput, options?: LiveOps.LiveOpsRequestOptions): Promise<LiveOps.LiveOpsLedgerResult> {
    return this.cloudClient.recordLiveOpsLedger(input, options);
  }

  reportLiveOpsCrash(input: LiveOps.LiveOpsCrashInput, options?: Omit<LiveOps.LiveOpsRequestOptions, "cloudToken">): Promise<LiveOps.LiveOpsCrashResult> {
    return this.cloudClient.reportLiveOpsCrash(input, options);
  }

  // --- L1 Cloud Save & Managed Cloud Save ---
  async getCloudSave<T = JsonValue>(slot: string, options?: CloudSaveGetOptions): Promise<CloudSaveReadResult<T>> {
    const { client, userId } = await this.syncCloudIdentity();
    return client.getCloudSave<T>(slot, { ...options, userId: options?.userId ?? userId });
  }
  async putCloudSave<T = JsonValue>(slot: string, data: T, options?: CloudSavePutOptions): Promise<CloudSaveWriteResult> {
    const { client, userId } = await this.syncCloudIdentity();
    return client.putCloudSave<T>(slot, data, { ...options, userId: options?.userId ?? userId });
  }
  async updateCloudSave<T = JsonValue>(slot: string, updater: CloudSaveUpdater<T>, options?: CloudSaveUpdateOptions): Promise<CloudSaveWriteResult> {
    const { client, userId } = await this.syncCloudIdentity();
    return client.updateCloudSave<T>(slot, updater, { ...options, userId: options?.userId ?? userId });
  }
  async listCloudSaves(options?: CloudSaveListOptions): Promise<CloudSaveListResponse> {
    const { client, userId } = await this.syncCloudIdentity();
    return client.listCloudSaves({ ...options, userId: options?.userId ?? userId });
  }
  async deleteCloudSave(slot: string, options?: CloudSaveDeleteOptions): Promise<CloudSaveDeleteResult> {
    const { client, userId } = await this.syncCloudIdentity();
    return client.deleteCloudSave(slot, { ...options, userId: options?.userId ?? userId });
  }
  createCloudSave<T = JsonValue>(slot: string, options: ManagedCloudSaveOptions<T>): ManagedCloudSave<T> {
    const id = this.refreshIdentitySync();
    if (id.userId) {
      this.cloudClient.tracker.identify(id.userId, id.sessionId || undefined, undefined, this.accountUserId);
    }
    return this.cloudClient.createCloudSave<T>(slot, { ...options, userId: options.userId ?? (id.userId || undefined) });
  }

  // --- Cloud KV / Shares / Actions ---
  async getCloudKv<T = JsonValue>(namespace: string, key: string, options?: CloudKvGetOptions): Promise<CloudKvReadResult<T>> {
    const { client } = await this.syncCloudIdentity();
    return client.getCloudKv<T>(namespace, key, options);
  }
  async queryCloudKvByScore<T = JsonValue>(namespace: string, options?: CloudKvQueryByScoreOptions): Promise<CloudKvQueryResponse<T>> {
    const { client } = await this.syncCloudIdentity();
    return client.queryCloudKvByScore<T>(namespace, options);
  }
  async createCloudShare<T = JsonValue>(data: T, options?: CloudShareCreateOptions): Promise<CloudShareCreateResult> {
    const { client, userId } = await this.syncCloudIdentity();
    return client.createCloudShare<T>(data, { ...options, userId: options?.userId ?? userId });
  }
  async getCloudShare<T = JsonValue>(code: string, options?: CloudShareGetOptions): Promise<CloudShareReadResult<T>> {
    const { client } = await this.syncCloudIdentity();
    return client.getCloudShare<T>(code, options);
  }
  async invokeCloudAction<T = JsonValue>(
    action: string,
    payload?: Record<string, unknown> | JsonValue,
    options?: CloudActionInvokeOptions,
  ): Promise<CloudActionInvokeResult<T>> {
    const { client, userId } = await this.syncCloudIdentity();
    return client.invokeCloudAction<T>(action, payload, { ...options, userId: options?.userId ?? userId });
  }

  // --- Leaderboards ---
  async submitScore(boardKey: string, score: number, options?: LeaderboardSubmitOptions): Promise<LeaderboardSubmitResponse> {
    const { client, userId } = await this.syncCloudIdentity();
    return client.submitScore(boardKey, score, { ...options, userId: options?.userId ?? userId });
  }
  async getLeaderboard(boardKey: string, options?: LeaderboardQueryOptions): Promise<LeaderboardResponse> {
    const { client, userId } = await this.syncCloudIdentity();
    return client.getLeaderboard(boardKey, { ...options, userId: options?.userId ?? userId });
  }
  async getMyRank(boardKey: string, options?: LeaderboardMyRankOptions): Promise<LeaderboardMyRankResponse> {
    const { client, userId } = await this.syncCloudIdentity();
    return client.getMyRank(boardKey, { ...options, userId: options?.userId ?? userId });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.flushCurrency("close");
    this.cloudClient.tracker.close();
    this.bridge.close();
  }
}
