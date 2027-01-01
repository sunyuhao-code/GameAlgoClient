import type * as LiveOps from "./liveops.ts";
import type {
  CloudActionInvokeOptions,
  CloudActionInvokeResult,
  CloudKvBatchResponse,
  CloudKvGetOptions,
  CloudKvMgetOptions,
  CloudKvQueryByScoreOptions,
  CloudKvQueryResponse,
  CloudKvReadResult,
  CloudSaveConflictCurrent,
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
  ConfigFileRef,
  ConfigFileResponse,
  ConfigResponse,
  ContextIdentifierResponse,
  ContextIdentifierType,
  CurrencySource,
  CurrencySummaryPayload,
  EventBatchResponse,
  EventQuotaConfig,
  EventPayload,
  EventPayloadValue,
  ExperimentAssignment,
  FetchConfigOptions,
  GameAlgoExecutionResult,
  GameAlgoLogger,
  GameAlgoFetch,
  GameAlgoHttpRequest,
  GameAlgoHttpResponse,
  GameAlgoRestClientOptions,
  GameAlgoScriptInput,
  GameAlgoScriptRuntime,
  GameAlgoSessionStatePatch,
  GameAlgoSessionStateSnapshot,
  GameAlgoSetPageOptions,
  GameAlgoSnapshot,
  GameAlgoStorage,
  GameAlgoUserIdentity,
  GameEvent,
  JsonValue,
  LeaderboardMyRankOptions,
  LeaderboardMyRankResponse,
  LeaderboardQueryOptions,
  LeaderboardResponse,
  LeaderboardSortOrder,
  LeaderboardSubmitOptions,
  LeaderboardSubmitPeriodResult,
  LeaderboardSubmitResponse,
  ManagedCloudSave,
  ManagedCloudSaveNativeBackupAdapter,
  ManagedCloudSaveOptions,
  Platform,
  TrackEventOptions,
  UserAttributionInput,
  UserAttributionResponse,
} from "./types.ts";
import { createManagedCloudSave } from "./managed-cloud-save.ts";
import { sha256HexSync } from "./sha256.ts";
import { SocialClient, type SocialOptions, type SocialProfile } from "./social.ts";
import { encodeUtf8 } from "./utf8.ts";
import { parseHttpBaseUrl, resolveHttpUrl, type HttpBaseUrl } from "./http-url.ts";
import type { GameAlgoDDAOptions } from "./types.ts";
import { GameAlgoDDAController } from "./dda.ts";
import { IncrementalEventQueue } from "./event-queue-store.ts";
import { CurrencyAggregator, type CurrencyFlushReason } from "./currency-tracker.ts";
import {
  GameAlgoSessionStateStore,
  sanitizeRestoredSessionStateSnapshot,
  sanitizeStructuredSessionEndField,
} from "./session-state.ts";

type RefreshOptions = FetchConfigOptions & {
  preloadConfigFiles?: boolean | string[];
};

type InternalClientOptions = GameAlgoRestClientOptions & {
  autoStart?: boolean;
  autoSessionHeartbeat?: boolean;
};

type SyncBackupStorage = GameAlgoStorage & {
  getSyncItem?(key: string): string | undefined;
  setSyncItem?(key: string, value: string): boolean;
  removeSyncItem?(key: string): void;
};

type ActiveSessionCheckpoint = {
  sessionId: string;
  contextId: string;
  userId: string;
  accountUserId?: string;
  isDebug: boolean;
  sessionDurationMs: number;
  snapshotSeq?: number;
  sessionSeq?: number;
  timestamp: string;
  createdLocalAt: string;
  ended: boolean;
  sessionState?: GameAlgoSessionStateSnapshot;
};

export const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const WEB_SESSION_CHECKPOINT_MIN_MS = 15_000;
const WEB_SESSION_CHECKPOINT_INTERVAL_MS = 15_000;
const WEB_SESSION_STATE_CHECKPOINT_THROTTLE_MS = 1_500;
const WEB_SESSION_HEARTBEAT_INITIAL_MS = 30_000;
const WEB_SESSION_HEARTBEAT_INTERVAL_MS = 120_000;
const MAX_SYNC_SESSION_END_MIRROR = 5;
const SNAPSHOT_PERSIST_TIMEOUT_MS = 1_000;

const STANDARD_EVENT_TYPES = new Set([
  "_sdk_perf_environment", "_sdk_perf_window", "_sdk_perf_loading", "_sdk_perf_fault",
  "session_end", "level_start", "level_end", "ad_view", "ad_offer", "ad_fail", "purchase", "milestone",
  "currency_summary",
]);
const AD_OFFER_DEBOUNCE_MS = 1_000;
const AD_OFFER_AGGREGATE_WINDOW_MS = 120_000;
const MAX_AD_OFFER_COUNT = 10_000;
const MAX_PENDING_AD_OFFERS = 128;
const MAX_AD_FAIL_ERROR_MESSAGE_LENGTH = 256;

export class GameAlgoApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryAfterMs?: number;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    message: string,
    code?: string,
    retryAfterMs?: number,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
    this.details = details;
  }
}

export class GameAlgoRestClient {
  private readonly baseUrl: HttpBaseUrl;
  private readonly cloudBaseUrl: HttpBaseUrl;
  private readonly gameKey: string;
  private readonly sdkVersion: string;
  private readonly appVersion?: string;
  private readonly configuredUserId?: string;
  private accountUserId?: string;
  private readonly accountUserCreatedAt?: string;
  private readonly experimentIntegrationVersion: number;
  private readonly platform: Platform;
  private readonly timezone: string;
  private readonly isDebug: boolean;
  private readonly fetchImpl: GameAlgoFetch;
  private readonly now: () => number;
  private readonly storage?: GameAlgoStorage;
  private readonly scriptRuntime: GameAlgoScriptRuntime;
  private readonly logger?: (message: string) => void;
  private readonly snapshotCacheKey: string;
  private readonly legacySnapshotCacheKey: string;
  private readonly attributionAckCacheKey: string;
  private readonly userIdKey: string;
  private readonly userCreatedAtKey: string;
  private readonly userCreatedLocalAtKey: string;
  private readonly initialIsOldUser?: boolean;
  private readonly oldUserStates = new Map<string, Promise<boolean | undefined>>();
  private readonly sessionSeqStates = new Map<string, Promise<number>>();
  private readonly sessionSeqValues = new Map<string, number>();
  protected readonly sessionIdleTimeoutMs: number;
  private cachedConfig: { value: ConfigResponse; expiresAt: number; cacheKey: string } | null = null;
  private snapshot: GameAlgoSnapshot = { configFiles: new Map(), updatedAt: 0 };
  private currentIdentity: GameAlgoUserIdentity | null = null;
  private pendingAnonymousIdentity: Promise<GameAlgoUserIdentity> | null = null;
  private readyPromise: Promise<void> | null = null;
  private readyState: "idle" | "pending" | "resolved" | "rejected" = "idle";
  private didLogUserId = false;
  private legacyMigrationPromise: Promise<void> | null = null;
  private readonly ddaControllers = new Map<string, GameAlgoDDAController>();
  private leaderboardSubmitSeq = 0;
  private readonly leaderboardBestCache = new Map<string, {
    score: number;
    sortOrder: LeaderboardSortOrder;
    env: "live" | "test";
    playerId: string;
    primaryPeriod: NonNullable<LeaderboardSubmitResponse["primaryPeriod"]>;
    periods: LeaderboardSubmitPeriodResult[];
    expiresAtMs: number;
    reqSeq: number;
    requestedReturnPeriod?: string;
    defaultPrimaryPeriodType?: string;
  }>();
  private readonly cloudEtagCache = new Map<string, { etag: string; value: unknown }>();
  private readonly cloudSaveMetaCache = new Map<string, {
    exists: boolean;
    revision: number;
    data: unknown;
    deletedAt: string | null;
    updatedAt: string | null;
    etag?: string;
  }>();
  private readonly managedCloudSaves = new Set<ManagedCloudSave<unknown>>();
  private readonly cloudSaveNamespaceHash: string;
  readonly config: GameAlgoConfigReader;
  readonly tracker: GameAlgoEventTracker;

  constructor(options: GameAlgoRestClientOptions) {
    if (!options.baseUrl) throw new Error("baseUrl is required");
    if (!options.gameKey) throw new Error("gameKey is required");
    if (options.isOldUser !== undefined && typeof options.isOldUser !== "boolean") {
      throw new Error("isOldUser must be a boolean");
    }
    this.initialIsOldUser = options.isOldUser;

    this.baseUrl = parseHttpBaseUrl(options.baseUrl);
    this.cloudBaseUrl = options.cloudBaseUrl ? parseHttpBaseUrl(options.cloudBaseUrl) : this.baseUrl;
    this.gameKey = options.gameKey;
    this.sdkVersion = options.sdkVersion ?? "1.0.0";
    this.appVersion = options.appVersion;
    this.configuredUserId = clean(options.userId);
    this.accountUserId = clean(options.accountUserId);
    this.accountUserCreatedAt = clean(options.accountUserCreatedAt);
    this.experimentIntegrationVersion = normalizeExperimentIntegrationVersion(options.experimentIntegrationVersion);
    // `rest` was the historical Maker platform value. JavaScript callers can
    // still pass it at runtime even though it is no longer in the public type.
    this.platform = (options.platform as unknown) === "rest" ? "maker" : (options.platform ?? "maker");
    this.timezone = clean(options.timezone) ?? defaultTimezone();
    this.isDebug = options.isDebug ?? false;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch?.bind(globalThis);
    if (!this.fetchImpl) throw new Error("An HTTP transport is required");
    this.now = options.now ?? Date.now;
    this.sessionIdleTimeoutMs = options.sessionIdleTimeoutMs !== undefined
      && Number.isFinite(options.sessionIdleTimeoutMs)
      && options.sessionIdleTimeoutMs > 0
      ? Math.floor(options.sessionIdleTimeoutMs)
      : DEFAULT_SESSION_IDLE_TIMEOUT_MS;
    this.storage = options.storage;
    this.scriptRuntime = options.scriptRuntime ?? { execute() { throw new Error("Remote scripts are unavailable in this host"); } };
    this.logger = resolveLogger(options.logger);
    const baseCacheNamespace = normalizedBaseUrl(this.baseUrl);
    const gameKeyHash = sha256HexSync(this.gameKey);
    const userScope = clean(options.userId) ?? "anonymous";
    this.legacySnapshotCacheKey = `gamealgo:v1:snapshot:${baseCacheNamespace}:${this.gameKey.slice(0, 16)}`;
    this.snapshotCacheKey = options.cacheKey ?? `gamealgo:v1:snapshot:${baseCacheNamespace}:${gameKeyHash}:${userScope}`;
    this.attributionAckCacheKey = `gamealgo:v1:attribution:${baseCacheNamespace}:${gameKeyHash}:${userScope}`;
    this.userIdKey = `gamealgo:v1:identity:${baseCacheNamespace}:${gameKeyHash}:user-id`;
    this.userCreatedAtKey = `gamealgo:v1:identity:${baseCacheNamespace}:${gameKeyHash}:created-at`;
    this.userCreatedLocalAtKey = `gamealgo:v1:identity:${baseCacheNamespace}:${gameKeyHash}:created-local-at`;
    this.cloudSaveNamespaceHash = sha256HexSync(`${baseCacheNamespace}:${gameKeyHash}`).slice(0, 16);
    this.config = new GameAlgoConfigReader(() => this.snapshot);
    const internalOptions = options as InternalClientOptions;
    this.tracker = new GameAlgoEventTracker({
      uploadEvents: (events) => this.uploadEvents(events),
      reportDiagnostic: (diagnostic) => this.reportSdkDiagnostic(diagnostic),
      platform: this.platform,
      sdkVersion: this.sdkVersion,
      appVersion: this.appVersion,
      timezone: this.timezone,
      isDebug: this.isDebug,
      flushIntervalMs: options.eventFlushIntervalMs ?? 30000,
      maxBatchSize: options.eventMaxBatchSize ?? 100,
      maxBatchBytes: options.eventMaxBatchBytes,
      queueLimit: options.eventQueueLimit ?? 1000,
      persistOnEnqueue: options.eventPersistOnEnqueue ?? false,
      autoSessionHeartbeat: internalOptions.autoSessionHeartbeat,
      now: this.now,
      storage: this.storage,
      logger: this.logger,
      persistenceKey: `gamealgo:v1:event-queue:${baseCacheNamespace}:${gameKeyHash}:${userScope}`,
      onAdIdentityState: (state, count) => {
        try { this.log(`ad_view identity ${state}: count=${count}`); } catch { /* Diagnostics cannot block telemetry. */ }
      },
      onSessionRotated: (userId, nextSeq) => {
        this.persistRotatedSessionSeq(userId, nextSeq);
      },
      onClose: () => {
        for (const social of Array.from(this.socialClients)) social.close();
        this.leaderboardBestCache.clear();
        this.cloudEtagCache.clear();
        this.cloudSaveMetaCache.clear();
        for (const handle of Array.from(this.managedCloudSaves)) {
          handle.dispose();
        }
        this.managedCloudSaves.clear();
      },
    });
    if (internalOptions.autoStart !== false) {
      this.readyState = "pending";
      this.readyPromise = this.initialize(options).then(
        () => { this.readyState = "resolved"; },
        (error) => { this.readyState = "rejected"; throw error; },
      );
      // Games may read local defaults without awaiting startup; keep an offline
      // initialization failure observable through waitForReady, not unhandled.
      void this.readyPromise.catch(() => undefined);
    }
  }

  async waitForReady(timeoutMs = 5000): Promise<boolean> {
    if (!this.readyPromise || this.readyState === "rejected") {
      return this.snapshot.config !== undefined;
    }
    if (this.readyState === "resolved") return true;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.readyPromise,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("GameAlgo ready timeout")), timeoutMs);
          timeout.unref?.();
        }),
      ]);
      return true;
    } catch {
      // If initial startup failed before a later explicit/resume fetchConfig
      // populated a usable config, surface the recovered ready state.
      return this.currentReadyState() === "rejected" && this.snapshot.config !== undefined;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  private currentReadyState(): "idle" | "pending" | "resolved" | "rejected" {
    return this.readyState;
  }

  executor(key: string): GameAlgoExperimentExecutor {
    return new GameAlgoExperimentExecutor(key, () => this.snapshot, this.scriptRuntime, this.logger);
  }

  dda(key: string, options: GameAlgoDDAOptions = {}): GameAlgoDDAController {
    const strategy = clean(key);
    if (!strategy) throw new Error("DDA strategy key is required");
    const existing = this.ddaControllers.get(strategy);
    if (existing) return existing;
    const identityScope = this.currentIdentity?.userId ?? "anonymous";
    const storageKey = `gamealgo:v1:dda:${normalizedBaseUrl(this.baseUrl)}:${sha256HexSync(this.gameKey)}:${identityScope}:${strategy}`;
    const controller = new GameAlgoDDAController(this.executor(strategy), this.storage, storageKey, options, this.logger);
    this.ddaControllers.set(strategy, controller);
    return controller;
  }

  async userIdentity(explicitUserId?: string): Promise<GameAlgoUserIdentity> {
    await this.migrateLegacyIdentity();
    const cleanExplicit = clean(explicitUserId);

    if (cleanExplicit) {
      if (this.currentIdentity?.userId === cleanExplicit) return this.currentIdentity;
      const existing = clean(await this.storage?.getItem(this.userIdKey));
      const sameUser = existing === cleanExplicit;
      const existingCreatedAt = sameUser ? clean(await this.storage?.getItem(this.userCreatedAtKey)) : undefined;
      const existingCreatedLocalAt = sameUser ? clean(await this.storage?.getItem(this.userCreatedLocalAtKey)) : undefined;
      const createdAt = existingCreatedAt ?? "";
      const createdLocalAt = createdAt
        ? (existingCreatedLocalAt ?? localTimestamp(Date.parse(createdAt)))
        : "";
      this.currentIdentity = {
        userId: cleanExplicit,
        userCreatedAt: createdAt,
        userCreatedLocalAt: createdLocalAt,
      };
      await this.storage?.setItem(this.userIdKey, this.currentIdentity.userId);
      if (createdAt) {
        await this.storage?.setItem(this.userCreatedAtKey, createdAt);
        await this.storage?.setItem(this.userCreatedLocalAtKey, createdLocalAt);
      } else if (!sameUser) {
        await this.storage?.removeItem?.(this.userCreatedAtKey);
        await this.storage?.removeItem?.(this.userCreatedLocalAtKey);
      }
      return this.currentIdentity;
    }
    if (this.currentIdentity) return this.currentIdentity;

    if (!this.pendingAnonymousIdentity) {
      this.pendingAnonymousIdentity = (async () => {
        const existing = clean(await this.storage?.getItem(this.userIdKey));
        if (existing) {
          const existingCreatedAt = clean(await this.storage?.getItem(this.userCreatedAtKey));
          if (existingCreatedAt) {
            const existingCreatedLocalAt = clean(await this.storage?.getItem(this.userCreatedLocalAtKey))
              ?? localTimestamp(Date.parse(existingCreatedAt));
            this.currentIdentity = {
              userId: existing,
              userCreatedAt: existingCreatedAt,
              userCreatedLocalAt: existingCreatedLocalAt,
            };
            await this.storage?.setItem(this.userCreatedAtKey, existingCreatedAt);
            await this.storage?.setItem(this.userCreatedLocalAtKey, existingCreatedLocalAt);
            return this.currentIdentity;
          }
          this.currentIdentity = {
            userId: existing,
            userCreatedAt: "",
            userCreatedLocalAt: "",
          };
          return this.currentIdentity;
        }

        const created: GameAlgoUserIdentity = {
          userId: randomId(),
          userCreatedAt: "",
          userCreatedLocalAt: "",
        };
        await this.storage?.setItem(this.userIdKey, created.userId);
        this.currentIdentity = created;
        return created;
      })().finally(() => {
        this.pendingAnonymousIdentity = null;
      });
    }
    return this.pendingAnonymousIdentity;
  }

  async configureAdjustServerCallbackParams(
    setCallbackParam: (key: string, value: string) => void | Promise<void>,
    explicitUserId?: string,
  ): Promise<void> {
    if (typeof setCallbackParam !== "function") {
      throw new Error("callback parameter setter is required");
    }
    const identity = await this.userIdentity(explicitUserId);
    await setCallbackParam("gamealgo_user_id", identity.userId);
    if (clean(identity.userCreatedAt)) {
      await setCallbackParam("gamealgo_user_created_at", identity.userCreatedAt);
    }
  }

  protected defaultDeviceContext(): Record<string, JsonValue> {
    return defaultDeviceContext();
  }

  /** Platform hook for a fresh server context, with the identity that created it. */
  protected onConfigReady(_config: ConfigResponse, _identity: { userId: string; sessionId: string; isDebug: boolean }): void {}

  /** Apply live delivery controls before binding a context can start an urgent upload. */
  protected onConfigReceived(_config: ConfigResponse, _identity: { userId: string; sessionId: string; isDebug: boolean }): void {}

  protected serverTimeRegistration(config: ConfigResponse): { userCreatedAt: string; userCreatedLocalAt: string } | null {
    const serverTime = clean(config.serverTime);
    if (!serverTime) return null;
    const parsed = Date.parse(serverTime);
    if (!Number.isFinite(parsed)) return null;
    return { userCreatedAt: serverTime, userCreatedLocalAt: localTimestamp(parsed) };
  }

  /** Resolve a first-install identity before any Context is attached to events. */
  protected async resolveConfigIdentity(
    config: ConfigResponse,
    identity: GameAlgoUserIdentity,
    hasExplicitUserCreatedAt = false,
  ): Promise<GameAlgoUserIdentity> {
    if (hasExplicitUserCreatedAt || clean(identity.userCreatedAt)) return identity;
    const registration = this.serverTimeRegistration(config);
    if (!registration) return identity;
    const next: GameAlgoUserIdentity = {
      userId: identity.userId,
      userCreatedAt: registration.userCreatedAt,
      userCreatedLocalAt: registration.userCreatedLocalAt,
    };
    await this.persistResolvedIdentity(next);
    this.tracker.identify(next.userId, undefined, next.userCreatedAt, this.accountUserId);
    return next;
  }

  protected async persistResolvedIdentity(identity: GameAlgoUserIdentity): Promise<void> {
    if (this.currentIdentity && this.currentIdentity.userId !== identity.userId) {
      const first = await this.oldUserState(this.currentIdentity.userId);
      await this.oldUserState(identity.userId, first);
      await this.migrateSessionSeq(this.currentIdentity.userId, identity.userId);
    }
    await this.storage?.setItem(this.userIdKey, identity.userId);
    if (clean(identity.userCreatedAt)) {
      await this.storage?.setItem(this.userCreatedAtKey, identity.userCreatedAt);
      if (clean(identity.userCreatedLocalAt)) {
        await this.storage?.setItem(this.userCreatedLocalAtKey, identity.userCreatedLocalAt);
      }
    }
    this.currentIdentity = identity;
  }

  /** A second delivery channel may still need data already acknowledged by HTTP. */
  protected useAttributionAckCache(): boolean { return true; }

  /** Hosts may recover a failed initial request without refreshing on resume. */
  protected recoverInitialConfig(_error: unknown, _options: RefreshOptions): Promise<void> | undefined { return undefined; }

  private oldUserState(userId: string, initialValue = this.initialIsOldUser): Promise<boolean | undefined> {
    let pending = this.oldUserStates.get(userId);
    if (!pending) {
      pending = (async () => {
        const key = `${this.userIdKey}:is-old-user:${userId}`;
        const stored = await this.storage?.getItem(key);
        if (stored === "true" || stored === "false") return stored === "true";
        if (initialValue !== undefined) {
          await this.storage?.setItem(key, String(initialValue));
        }
        return initialValue;
      })();
      this.oldUserStates.set(userId, pending);
    }
    return pending;
  }

  private sessionSeqKey(userId: string): string {
    return `${this.userIdKey}:session-seq:${userId}`;
  }

  private claimInitialSessionSeq(userId: string): Promise<number> {
    let pending = this.sessionSeqStates.get(userId);
    if (!pending) {
      pending = (async () => {
        const key = this.sessionSeqKey(userId);
        const stored = parsePositiveInteger(await this.storage?.getItem(key)) ?? 0;
        const rotatedCount = this.tracker.sessionRotationCount();
        const next = Math.max(1, stored + 1 + rotatedCount);
        this.sessionSeqValues.set(userId, next);
        await this.storage?.setItem(key, String(next));
        return next;
      })();
      this.sessionSeqStates.set(userId, pending);
    }
    return pending;
  }

  private persistRotatedSessionSeq(userId: string | undefined, nextSeq: number): void {
    const cleanUserId = clean(userId);
    if (!cleanUserId || !Number.isSafeInteger(nextSeq) || nextSeq < 1) return;
    const prev = this.sessionSeqValues.get(cleanUserId) ?? 0;
    const resolved = Math.max(prev, nextSeq);
    this.sessionSeqValues.set(cleanUserId, resolved);
    this.sessionSeqStates.set(cleanUserId, Promise.resolve(resolved));
    const key = this.sessionSeqKey(cleanUserId);
    const sync = this.storage as SyncBackupStorage | undefined;
    sync?.setSyncItem?.(key, String(resolved));
    void Promise.resolve(this.storage?.setItem(key, String(resolved))).catch(() => undefined);
  }

  private async migrateSessionSeq(previousUserId: string, nextUserId: string): Promise<void> {
    const currentSeq = this.sessionSeqValues.get(previousUserId) ?? this.tracker.currentSessionSeq();
    const existingNext = parsePositiveInteger(await this.storage?.getItem(this.sessionSeqKey(nextUserId))) ?? 0;
    const resolved = Math.max(1, currentSeq, existingNext > 0 ? existingNext + 1 : 0);
    this.sessionSeqValues.set(nextUserId, resolved);
    this.sessionSeqStates.set(nextUserId, Promise.resolve(resolved));
    this.tracker.setSessionSeq(resolved);
    const key = this.sessionSeqKey(nextUserId);
    const sync = this.storage as SyncBackupStorage | undefined;
    sync?.setSyncItem?.(key, String(resolved));
    await this.storage?.setItem(key, String(resolved));
  }

  async fetchConfig(options: FetchConfigOptions = {}): Promise<ConfigResponse> {
    const identity = await this.userIdentity(options.userId);
    const isOldUser = await this.oldUserState(identity.userId);
    const sessionSeq = await this.claimInitialSessionSeq(identity.userId);
    const explicitUserCreatedAt = clean(options.userCreatedAt);
    const userCreatedAt = explicitUserCreatedAt ?? clean(identity.userCreatedAt);
    const userCreatedLocalAt = clean(options.userCreatedLocalAt)
      ?? (explicitUserCreatedAt
        ? localTimestamp(Date.parse(explicitUserCreatedAt))
        : clean(identity.userCreatedLocalAt));
    const createdLocalAt = localTimestamp(this.now());
    const explicitAccountUserId = clean(options.accountUserId);
    const accountUserId = explicitAccountUserId ?? this.accountUserId;
    if (explicitAccountUserId && explicitAccountUserId !== this.accountUserId) {
      this.accountUserId = explicitAccountUserId;
      this.leaderboardBestCache.clear();
    }
    const accountUserCreatedAt = clean(options.accountUserCreatedAt) ?? this.accountUserCreatedAt;
    this.logUserId(identity.userId);
    this.tracker.setSessionSeq(sessionSeq);
    this.tracker.identify(identity.userId, options.sessionId, userCreatedAt, accountUserId);
    const platform = options.platform ?? this.platform;
    const sdkVersion = options.sdkVersion ?? this.sdkVersion;
    const appVersion = options.appVersion ?? this.appVersion;
    const experimentIntegrationVersion = options.experimentIntegrationVersion !== undefined
      ? normalizeExperimentIntegrationVersion(options.experimentIntegrationVersion)
      : this.experimentIntegrationVersion;
    const sessionId = clean(options.sessionId) ?? this.tracker.currentSessionId();
    const isDebug = options.isDebug ?? this.isDebug;
    const device = {
      ...this.defaultDeviceContext(),
      ...(options.device ?? {}),
      ...(options.deviceId ? { deviceId: options.deviceId } : {}),
    };
    const cacheKey = JSON.stringify({
      userId: identity.userId,
      isOldUser,
      userCreatedAt,
      userCreatedLocalAt,
      accountUserId,
      accountUserCreatedAt,
      sessionId,
      platform,
      sdkVersion,
      appVersion,
      experimentIntegrationVersion,
      deviceId: options.deviceId,
      timezone: options.timezone ?? this.timezone,
      device,
      isDebug,
    });

    if (!options.forceRefresh && this.cachedConfig && this.cachedConfig.cacheKey === cacheKey && this.cachedConfig.expiresAt > this.now()) {
      this.log(`config cache hit: ${this.cachedConfig.value.configVersion}`);
      return this.cachedConfig.value;
    }

    this.log(`fetching config: userId=${identity.userId}, platform=${platform}`);

    try {
      const config = await this.requestJson<ConfigResponse>(this.url("/v1/config"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          userId: identity.userId,
          isOldUser,
          userCreatedAt,
          userCreatedLocalAt,
          accountUserId,
          accountUserCreatedAt,
          createdLocalAt,
          sessionId,
          platform,
          sdkVersion,
          appVersion,
          experimentIntegrationVersion,
          timezone: options.timezone ?? this.timezone,
          device,
          isDebug,
          ...(this.platform === "wechat" && clean(options.wechatLoginCode)
            ? { wechatLoginCode: clean(options.wechatLoginCode) } : {}),
        }),
      });
      const resolvedIdentity = await this.resolveConfigIdentity(config, identity, Boolean(explicitUserCreatedAt));
      if (sessionId === this.tracker.currentSessionId()) {
        this.onConfigReceived(config, { userId: resolvedIdentity.userId, sessionId, isDebug });
      }
      this.tracker.bindSessionContext(sessionId, config.contextId);
      if (isBrowserHost(this.platform) && clean(config.contextId)) {
        try { this.log("context ready"); } catch { /* Optional diagnostics. */ }
      }
      if (sessionId !== this.tracker.currentSessionId()) return config;
      const resolvedUserCreatedAt = explicitUserCreatedAt ?? clean(resolvedIdentity.userCreatedAt);
      const resolvedUserCreatedLocalAt = clean(options.userCreatedLocalAt)
        ?? (explicitUserCreatedAt
          ? localTimestamp(Date.parse(explicitUserCreatedAt))
          : clean(resolvedIdentity.userCreatedLocalAt));
      const resolvedCacheKey = resolvedIdentity.userId === identity.userId
        && resolvedUserCreatedAt === userCreatedAt
        && resolvedUserCreatedLocalAt === userCreatedLocalAt
        ? cacheKey
        : JSON.stringify({
            userId: resolvedIdentity.userId,
            isOldUser,
            userCreatedAt: resolvedUserCreatedAt,
            userCreatedLocalAt: resolvedUserCreatedLocalAt,
            accountUserId,
            accountUserCreatedAt,
            sessionId,
            platform,
            sdkVersion,
            appVersion,
            experimentIntegrationVersion,
            deviceId: options.deviceId,
            timezone: options.timezone ?? this.timezone,
            device,
            isDebug,
          });
      this.cachedConfig = {
        value: config,
        cacheKey: resolvedCacheKey,
        expiresAt: this.now() + Math.max(Number(config.ttlSeconds) || 0, 0) * 1000,
      };
      this.tracker.setEventQuota(config.eventQuota);
      this.tracker.setAssignments(config.experiments);
      this.snapshot = {
        ...this.snapshot,
        config,
        updatedAt: this.now(),
        userId: resolvedIdentity.userId,
      };
      // Apply live operational controls before optional cache I/O: a delayed or
      // failed snapshot write must not leave a disabled native bridge active.
      this.onConfigReady(config, { userId: resolvedIdentity.userId, sessionId, isDebug });
      await this.persistSnapshot();
      this.log(`config fetched: version=${config.configVersion}, experiments=${config.experiments.length}, configFiles=${config.configFiles.length}, ttl=${config.ttlSeconds}s`);
      this.logAssignments(config.experiments, "config ready");
      return config;
    } catch (error) {
      if (this.cachedConfig?.cacheKey === cacheKey) {
        this.log(`config fetch failed, using cached config: ${errorMessage(error)}`);
        return this.cachedConfig.value;
      }
      this.log(`config fetch failed: ${errorMessage(error)}`);
      throw error;
    }
  }

  async fetchConfigFile(name: string, options?: { expectedHash?: string; persist?: boolean }): Promise<ConfigFileResponse> {
    const safeName = normalizeFileName(name);
    const existing = this.snapshot.configFiles.get(safeName);
    if (options?.expectedHash && existing && etagMatchesHash(existing.etag, options.expectedHash)) {
      this.log(`config file cache hit: ${existing.name}`);
      return existing;
    }
    const headers: Record<string, string> = {};
    if (existing?.etag) headers["If-None-Match"] = existing.etag;
    let response: GameAlgoHttpResponse;
    try {
      response = await this.request(this.url(`/v1/config-files/${encodeURIComponent(safeName)}`), {
        method: "GET",
        ...(Object.keys(headers).length ? { headers } : {}),
      });
    } catch (error) {
      if (error instanceof GameAlgoApiError && error.status === 304 && existing) {
        this.log(`config file not modified: ${existing.name}`);
        return existing;
      }
      throw error;
    }
    const file = {
      name: safeName,
      content: await response.text(),
      contentType: response.headers.get("content-type") ?? "application/octet-stream",
      etag: response.headers.get("etag") ?? undefined,
    };
    const configFiles = new Map(this.snapshot.configFiles);
    configFiles.set(safeName, file);
    this.snapshot = {
      ...this.snapshot,
      configFiles,
      updatedAt: this.now(),
    };
    if (options?.persist !== false) {
      await this.persistSnapshot();
    }
    this.log(`config file loaded: ${file.name} (${file.contentType})`);
    return file;
  }

  private async fetchScriptFile(script: ConfigFileRef, options?: { persist?: boolean }): Promise<ConfigFileResponse> {
    const versionId = clean(script.versionId);
    if (!versionId) throw new Error(`script versionId is required: ${script.name}`);
    if (!clean(script.url)) throw new Error(`script url is required: ${script.name}@${versionId}`);
    if (!/^sha256:[a-f0-9]{64}$/i.test(script.hash)) throw new Error(`script hash is invalid: ${script.name}@${versionId}`);
    const key = scriptCacheKey(script);
    const existing = this.snapshot.configFiles.get(key);
    if (existing) {
      try {
        await verifyScriptHash(existing.content, script.hash);
        await this.scriptRuntime.prepare?.(existing.content);
        this.log(`script cache hit: ${script.name} (${versionId})`);
        return existing;
      } catch {
        // Cached content does not match expected hash; re-fetch below.
      }
    }
    const scriptUrl = resolveHttpUrl(script.url, this.baseUrl);
    const response = await this.request(scriptUrl, { method: "GET" });
    const content = await response.text();
    await verifyScriptHash(content, script.hash);
    await this.scriptRuntime.prepare?.(content);
    const file = {
      name: key,
      content,
      contentType: response.headers.get("content-type") ?? script.contentType ?? "application/octet-stream",
      etag: response.headers.get("etag") ?? undefined,
    };
    const configFiles = new Map(this.snapshot.configFiles);
    configFiles.set(file.name, file);
    this.snapshot = {
      ...this.snapshot,
      configFiles,
      updatedAt: this.now(),
    };
    if (options?.persist !== false) {
      await this.persistSnapshot();
    }
    this.log(`script loaded: ${script.name}${script.versionId ? ` (${script.versionId})` : ""}`);
    return file;
  }

  async uploadEvents(events: GameEvent[]): Promise<EventBatchResponse> {
    if (!Array.isArray(events) || events.length === 0) {
      throw new Error("events must be a non-empty array");
    }
    if (events.length > 100) {
      throw new Error("Maximum 100 events per batch");
    }

    const normalizedEvents = events.map((event) => ({
      ...event,
      eventId: event.eventId ?? randomId(),
      isDebug: Boolean(event.isDebug),
      timestamp: event.timestamp ?? new Date(this.now()).toISOString(),
      createdLocalAt: event.createdLocalAt ?? localTimestamp(event.timestamp ? Date.parse(event.timestamp) : this.now()),
      payload: normalizePayload(event.payload ?? {}, event.eventType),
    }));

    const response = await this.requestJson<EventBatchResponse>(this.url("/v1/events/batch"), {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({ events: normalizedEvents }),
    });
    if (normalizedEvents.some(event => event.eventType === "ad_view")) {
      const stored = (response as EventBatchResponse & { stored?: number }).stored;
      try {
        if (response.skipped) this.log(`ad_view direct upload skipped: count=${response.skipped} tapdbAttempted=${response.tapdbAttempted ?? 0}`);
        else this.log(`ad_view upload ack: accepted=${response.accepted} stored=${typeof stored === "number" ? stored : "unknown"} rejected=${response.rejected?.length ?? 0}`);
      } catch { /* A logger failure must not turn an HTTP ACK into a retry. */ }
    }
    return response;
  }

  private async reportSdkDiagnostic(diagnostic: Record<string, unknown>): Promise<void> {
    await this.requestJson(this.url("/v1/diagnostics/sdk"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(diagnostic),
    });
  }

  async setAttribution(input: UserAttributionInput): Promise<UserAttributionResponse> {
    const provider = clean(input.provider);
    if (!provider) throw new Error("provider is required");
    const identity = await this.userIdentity(input.userId);
    const platform = input.platform ?? this.platform;
    const attribution = normalizeAttribution(input.attribution);
    const status = normalizeAttributionStatus(provider, clean(input.status), attribution);
    const attributedAt = clean(input.attributedAt);
    const attributionHash = clean(input.attributionHash) ?? await sha256(stableStringify({
      platform,
      provider,
      status,
      attribution,
      attributedAt: attributedAt ?? "",
    }));
    const ackKey = `${this.attributionAckCacheKey}:${provider}`;
    if (this.useAttributionAckCache() && attributionHash && await this.storage?.getItem(ackKey) === attributionHash) {
      this.log(`attribution already synced: provider=${provider}`);
      return { ok: true, accepted: 0, attributionHash };
    }

    const response = await this.requestJson<UserAttributionResponse>(this.url("/v1/attribution"), {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        userId: identity.userId,
        userCreatedAt: clean(input.userCreatedAt) ?? clean(identity.userCreatedAt),
        sessionId: clean(input.sessionId) ?? this.tracker.currentSessionId(),
        contextId: clean(input.contextId) ?? this.snapshot.config?.contextId,
        platform,
        provider,
        status,
        attribution,
        attributedAt,
        attributionHash,
      }),
    });
    if (response.attributionHash && !response.skipped) {
      await this.storage?.setItem(ackKey, response.attributionHash);
    }
    this.log(`attribution synced: provider=${provider}, accepted=${response.accepted}`);
    return response;
  }

  async setAdjustAdid(value: string | null, observedAt?: string): Promise<ContextIdentifierResponse> {
    return this.setContextIdentifier("adjust_adid", value, observedAt);
  }

  async setFirebaseAppInstanceId(value: string | null, observedAt?: string): Promise<ContextIdentifierResponse> {
    return this.setContextIdentifier("firebase_app_instance_id", value, observedAt);
  }

  async setGoogleAdvertisingId(value: string | null, observedAt?: string): Promise<ContextIdentifierResponse> {
    return this.setContextIdentifier("gaid", value, observedAt);
  }

  async setIdfa(value: string | null, observedAt?: string): Promise<ContextIdentifierResponse> {
    return this.setContextIdentifier("idfa", value, observedAt);
  }

  async setIdfv(value: string | null, observedAt?: string): Promise<ContextIdentifierResponse> {
    return this.setContextIdentifier("idfv", value, observedAt);
  }

  private async setContextIdentifier(
    identifierType: ContextIdentifierType,
    value: string | null,
    observedAt?: string,
  ): Promise<ContextIdentifierResponse> {
    if (!this.snapshot.config && this.readyPromise) await this.readyPromise;
    const contextId = clean(this.snapshot.config?.contextId);
    if (!contextId) throw new Error("config context is not ready");

    const identity = await this.userIdentity();
    const identifierValue = normalizeContextIdentifier(identifierType, value);
    const identifierHash = await sha256(JSON.stringify({ identifierType, identifierValue }));

    const response = await this.requestJson<ContextIdentifierResponse>(this.url("/v1/context-identifiers"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        userId: identity.userId,
        sessionId: this.tracker.currentSessionId(),
        contextId,
        platform: this.platform,
        identifierType,
        identifierValue,
        observedAt: clean(observedAt) ?? new Date(this.now()).toISOString(),
        identifierHash,
      }),
    });
    this.log(`context identifier synced: type=${identifierType}, accepted=${response.accepted}`);
    return response;
  }

  clearConfigCache(): void {
    this.cachedConfig = null;
  }

  /** Record a visible, currently triggerable ad placement entry (debounced & aggregated per flush). */
  trackAdOffer(adPlacementId: string, payload: JsonValue = {}): boolean {
    return this.tracker.trackAdOffer(adPlacementId, payload);
  }

  /** Record a currency gain (delta > 0) or spend (delta < 0) into the windowed currency aggregator. */
  trackCurrency(
    currency: string,
    delta: number,
    source?: CurrencySource | string,
    balanceAfter?: number,
  ): boolean {
    return this.tracker.trackCurrency(currency, delta, source, balanceAfter);
  }

  /** Convenience wrapper for positive currency gain. */
  trackCurrencyGain(
    currency: string,
    amount: number,
    source?: CurrencySource | string,
    balanceAfter?: number,
  ): boolean {
    return this.tracker.trackCurrencyGain(currency, amount, source, balanceAfter);
  }

  /** Convenience wrapper for positive currency spend amount. */
  trackCurrencySpend(
    currency: string,
    amount: number,
    balanceAfter?: number,
  ): boolean {
    return this.tracker.trackCurrencySpend(currency, amount, balanceAfter);
  }

  snapshotValue(): GameAlgoSnapshot {
    return {
      config: this.snapshot.config,
      configFiles: new Map(this.snapshot.configFiles),
      updatedAt: this.snapshot.updatedAt,
    };
  }

  private async initialize(options: RefreshOptions): Promise<void> {
    let stage = "identity";
    try {
      const identityStartedAt = this.now();
      if (isBrowserHost(this.platform)) {
        try { this.log("identity restore started"); } catch { /* Optional diagnostics. */ }
      }
      const identity = await this.userIdentity(options.userId);
      const explicitUserCreatedAt = clean(options.userCreatedAt);
      const userCreatedAt = explicitUserCreatedAt ?? clean(identity.userCreatedAt);
      this.logUserId(identity.userId);
      this.tracker.identify(identity.userId, options.sessionId, userCreatedAt, clean(options.accountUserId) ?? this.accountUserId);
      if (isBrowserHost(this.platform)) {
        try { this.log(`identity ready: elapsedMs=${Math.max(0, this.now() - identityStartedAt)}`); } catch { /* Optional diagnostics. */ }
      }
      this.tracker.markSessionStarted();
      stage = "event-queue-restore";
      await this.tracker.waitForRestore();
      stage = "snapshot-restore";
      await this.loadPersistedSnapshot();
      const refreshOptions = {
        ...options,
        userId: identity.userId,
        ...(explicitUserCreatedAt ? { userCreatedAt: explicitUserCreatedAt } : {}),
        sessionId: this.tracker.currentSessionId(),
        forceRefresh: true,
      };
      try {
        stage = "config";
        await this.refresh(refreshOptions);
      } catch (error) {
        const recovery = this.recoverInitialConfig(error, refreshOptions);
        if (!this.snapshot.config) {
          if (recovery) await recovery;
          else {
            this.log(`config fetch failed: ${errorMessage(error)}`);
            throw error;
          }
        } else {
          this.log(`config fetch failed, using cached snapshot: ${errorMessage(error)}`);
          void recovery?.catch(() => undefined);
        }
      }
    } catch (error) {
      if (isBrowserHost(this.platform)) {
        try { this.log(`initialization failed: stage=${stage} errorType=${error instanceof Error ? error.name : typeof error}`); } catch { /* Optional diagnostics. */ }
      }
      throw error;
    }
  }

  protected async refresh(options: RefreshOptions): Promise<void> {
    const config = await this.fetchConfig(options);
    const preload = options.preloadConfigFiles ?? true;
    if (!preload) {
      this.log("config file preload skipped");
      return;
    }

    const configFileNames = Array.isArray(preload) ? preload : config.configFiles.map((file) => file.name);
    const scriptRefs = Array.isArray(preload)
      ? []
      : Array.from(new Map(config.experiments.flatMap((experiment) => experiment.script ? [[scriptCacheKey(experiment.script), experiment.script] as const] : [])).values());
    const preloadLabels = Array.from(
      new Set([
        ...configFileNames,
        ...scriptRefs.map((script) => script.versionId ? `${script.name}@${script.versionId}` : script.name),
      ]),
    );
    if (preloadLabels.length === 0) {
      this.log("no config files to preload");
    } else {
      this.log(`preloading config files: ${preloadLabels.sort().join(", ")}`);
    }
    const configFileHashes = new Map(config.configFiles.map((file) => [file.name, file.hash]));
    const uniqueFileNames = Array.from(new Set(configFileNames));
    if (uniqueFileNames.length > 0 || scriptRefs.length > 0) {
      await Promise.all([
        ...uniqueFileNames.map((name) => this.fetchConfigFile(name, { expectedHash: configFileHashes.get(name), persist: false })),
        ...scriptRefs.map((script) => this.fetchScriptFile(script, { persist: false })),
      ]);
      await this.persistSnapshot();
    }
    for (const experiment of config.experiments) {
      const script = experiment.script;
      if (script && this.snapshot.configFiles.has(scriptCacheKey(script))) {
        this.log(`script ready: ${experiment.key} -> ${script.name}${script.versionId ? ` (${script.versionId})` : ""}`);
      }
    }
    if (preloadLabels.length > 0) {
      this.log("all config files loaded");
    }
    this.tracker.setAssignments(config.experiments);
    this.logAssignments(config.experiments, "experiment");
  }

  private async loadPersistedSnapshot(): Promise<void> {
    if (!this.storage) return;
    let raw = await this.storage.getItem(this.snapshotCacheKey);
    if (!raw && this.legacySnapshotCacheKey !== this.snapshotCacheKey) {
      raw = await this.storage.getItem(this.legacySnapshotCacheKey);
      if (raw) {
        await this.storage.setItem(this.snapshotCacheKey, raw);
        await this.storage.removeItem?.(this.legacySnapshotCacheKey);
      }
    }
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as {
        config?: ConfigResponse;
        configFiles?: ConfigFileResponse[];
        updatedAt?: number;
        userId?: string;
      };
      this.snapshot = {
        config: parsed.config,
        configFiles: new Map((parsed.configFiles ?? []).map((file) => [file.name, file])),
        updatedAt: Number(parsed.updatedAt || 0),
        userId: parsed.userId,
      };
      this.log("cached snapshot loaded");
    } catch {
      await this.storage.removeItem?.(this.snapshotCacheKey);
    }
  }

  protected async persistSnapshot(): Promise<void> {
    if (!this.storage) return;
    const serialized = JSON.stringify({
      config: this.snapshot.config,
      configFiles: Array.from(this.snapshot.configFiles.values()),
      updatedAt: this.snapshot.updatedAt,
      userId: this.snapshot.userId,
    });
    // Optional snapshot caching must not fail or indefinitely block readiness
    // if browser storage (e.g. an IndexedDB transaction) stalls or errors.
    const write = Promise.resolve()
      .then(() => this.storage!.setItem(this.snapshotCacheKey, serialized))
      .catch((error) => {
        try { this.log(`snapshot persist failed: ${errorMessage(error)}`); } catch { /* Optional diagnostics. */ }
      });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        write,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, SNAPSHOT_PERSIST_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private migrateLegacyIdentity(): Promise<void> {
    if (!this.storage) return Promise.resolve();
    if (!this.legacyMigrationPromise) {
      this.legacyMigrationPromise = (async () => {
        const current = await this.storage!.getItem(this.userIdKey);
        if (clean(current)) return;
        const legacyUserId = clean(await this.storage!.getItem("gamealgo_user_id"));
        if (!legacyUserId) return;
        const legacyCreatedAt = clean(await this.storage!.getItem("gamealgo_user_created_at"));
        const legacyCreatedLocalAt = clean(await this.storage!.getItem("gamealgo_user_created_local_at"));
        await this.storage!.setItem(this.userIdKey, legacyUserId);
        if (legacyCreatedAt) await this.storage!.setItem(this.userCreatedAtKey, legacyCreatedAt);
        if (legacyCreatedLocalAt) await this.storage!.setItem(this.userCreatedLocalAtKey, legacyCreatedLocalAt);
        await this.storage!.removeItem?.("gamealgo_user_id");
        await this.storage!.removeItem?.("gamealgo_user_created_at");
        await this.storage!.removeItem?.("gamealgo_user_created_local_at");
      })().catch((error) => {
        this.legacyMigrationPromise = null;
        throw error;
      });
    }
    return this.legacyMigrationPromise;
  }

  private async resolveLeaderboardUserId(explicitUserId?: string): Promise<string> {
    const explicit = clean(explicitUserId) ?? this.configuredUserId;
    if (explicit) return explicit;
    return (await this.userIdentity()).userId;
  }

  private async requestLeaderboardJson<T>(
    url: string,
    init: GameAlgoHttpRequest,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    if (this.tracker.isClosed()) {
      throw new GameAlgoApiError(0, "GameAlgo client is closed", "client_closed");
    }
    if (options.signal?.aborted) {
      throw new GameAlgoApiError(0, "Leaderboard request aborted", "request_aborted");
    }
    const timeoutMs = options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : 10_000;
    const controller = typeof AbortController === "function" ? new AbortController() : undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new GameAlgoApiError(0, `HTTP request timed out after ${timeoutMs}ms`, "request_timeout"));
        controller?.abort();
      }, timeoutMs);
      timer.unref?.();
      if (options.signal) {
        onAbort = () => {
          reject(new GameAlgoApiError(0, "Leaderboard request aborted", "request_aborted"));
          controller?.abort();
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    });

    const request = this.requestJson<T>(url, {
      ...init,
      ...(controller ? { signal: controller.signal } : options.signal ? { signal: options.signal } : {}),
    });
    // Prevent unhandled rejection if deadline wins before the underlying fetch settles.
    void request.catch(() => undefined);
    try {
      return await Promise.race([request, deadline]);
    } finally {
      if (timer) clearTimeout(timer);
      if (options.signal && onAbort) {
        options.signal.removeEventListener("abort", onAbort);
      }
    }
  }

  async submitScore(
    boardKey: string,
    score: number,
    options: LeaderboardSubmitOptions = {},
  ): Promise<LeaderboardSubmitResponse> {
    if (this.tracker.isClosed()) {
      throw new GameAlgoApiError(0, "GameAlgo client is closed", "client_closed");
    }
    const key = clean(boardKey);
    if (!key) throw new Error("boardKey is required");
    if (typeof score !== "number" || !Number.isFinite(score)) {
      throw new Error("score must be a finite number");
    }
    const userId = await this.resolveLeaderboardUserId(options.userId);
    const accountUserId = options.accountUserId !== undefined
      ? clean(options.accountUserId)
      : (this.tracker.currentAccountUserId() ?? this.accountUserId);
    const isDebug = options.isDebug ?? this.tracker.isDebugEnabled();
    const env: "live" | "test" = isDebug ? "test" : "live";
    const cacheKey = `${key}\0${env}\0${userId}\0${accountUserId ?? ""}`;

    const explicitReturnPeriod = clean(options.returnPeriod);
    if (options.force !== true && options.displayName === undefined && options.metadata === undefined) {
      const cached = this.leaderboardBestCache.get(cacheKey);
      if (cached) {
        const now = this.now();
        const validWindow = now < cached.expiresAtMs;
        const periodMatches = explicitReturnPeriod
          ? explicitReturnPeriod === cached.primaryPeriod.periodType
          : (cached.requestedReturnPeriod === undefined
            || cached.primaryPeriod.periodType === cached.defaultPrimaryPeriodType);
        const improved = cached.sortOrder === "asc" ? score < cached.score : score > cached.score;
        if (validWindow && periodMatches && !improved) {
          return {
            ok: true,
            boardKey: key,
            env: cached.env,
            playerId: cached.playerId,
            sortOrder: cached.sortOrder,
            updateStrategy: "best",
            accepted: true,
            updated: false,
            deduped: true,
            primaryPeriod: { ...cached.primaryPeriod, updated: false },
            periods: cached.periods.map((item) => ({ ...item, updated: false })),
          };
        }
      }
    }

    const body: Record<string, unknown> = {
      userId,
      isDebug,
      score,
    };
    if (accountUserId) body.accountUserId = accountUserId;
    if (options.displayName !== undefined) body.displayName = options.displayName;
    if (options.metadata !== undefined) body.metadata = options.metadata;
    if (explicitReturnPeriod) body.returnPeriod = explicitReturnPeriod;

    const sentAtMs = this.now();
    const reqSeq = ++this.leaderboardSubmitSeq;
    const result = await this.requestLeaderboardJson<LeaderboardSubmitResponse>(
      this.url(`/v1/leaderboards/${encodeURIComponent(key)}/submit`),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      { timeoutMs: options.timeoutMs, signal: options.signal },
    );

    if (this.tracker.isClosed()) {
      return result;
    }

    const existing = this.leaderboardBestCache.get(cacheKey);
    if (existing && existing.reqSeq > reqSeq) {
      return result;
    }

    if (result.updateStrategy === "best" && result.primaryPeriod && Number.isFinite(result.primaryPeriod.score)) {
      const nowAfter = this.now();
      let hasTimed = false;
      let minEndsAtMs: number | null = null;
      // Use the worst (lowest for desc, highest for asc) score across ALL active periods as the
      // local dedup threshold so a score that beats a shorter period (e.g. daily < all_time) is never dropped.
      let dedupScore = result.primaryPeriod.score;
      for (const item of result.periods ?? []) {
        if (Number.isFinite(item.score)) {
          dedupScore = result.sortOrder === "asc"
            ? Math.max(dedupScore, item.score)
            : Math.min(dedupScore, item.score);
        }
        if (item.endsAt) {
          hasTimed = true;
          const parsed = Date.parse(item.endsAt);
          if (Number.isFinite(parsed) && (minEndsAtMs === null || parsed < minEndsAtMs)) {
            minEndsAtMs = parsed;
          }
        }
      }
      let expiresAtMs: number | null = null;
      if (typeof result.dedupTtlMs === "number" && Number.isFinite(result.dedupTtlMs)) {
        expiresAtMs = result.dedupTtlMs > 0 ? sentAtMs + Math.min(result.dedupTtlMs, 300_000) : null;
      } else if (hasTimed && sentAtMs >= 1_577_836_800_000 && minEndsAtMs !== null && minEndsAtMs > sentAtMs) {
        expiresAtMs = Math.min(minEndsAtMs, sentAtMs + 60_000);
      }
      if (expiresAtMs !== null && expiresAtMs > nowAfter) {
        const defaultPrimaryPeriodType = explicitReturnPeriod
          ? result.periods?.[0]?.periodType
          : result.primaryPeriod.periodType;
        this.leaderboardBestCache.set(cacheKey, {
          score: dedupScore,
          sortOrder: result.sortOrder,
          env: result.env,
          playerId: result.playerId,
          primaryPeriod: { ...result.primaryPeriod },
          periods: (result.periods ?? []).map((item) => ({ ...item })),
          expiresAtMs,
          reqSeq,
          requestedReturnPeriod: explicitReturnPeriod,
          defaultPrimaryPeriodType,
        });
      } else {
        this.leaderboardBestCache.delete(cacheKey);
      }
    } else {
      this.leaderboardBestCache.delete(cacheKey);
    }

    return result;
  }

  async getLeaderboard(
    boardKey: string,
    options: LeaderboardQueryOptions = {},
  ): Promise<LeaderboardResponse> {
    if (this.tracker.isClosed()) {
      throw new GameAlgoApiError(0, "GameAlgo client is closed", "client_closed");
    }
    const key = clean(boardKey);
    if (!key) throw new Error("boardKey is required");
    const includeMe = options.includeMe !== false;
    const isDebug = options.isDebug ?? this.tracker.isDebugEnabled();
    const pairs: Array<[string, string | number | undefined | null]> = [
      ["period", options.period],
      ["periodKey", options.periodKey],
      ["limit", options.limit],
      ["offset", options.offset],
      ["aroundMe", options.aroundMe],
    ];
    if (includeMe) {
      const userId = await this.resolveLeaderboardUserId(options.userId);
      pairs.push(["userId", userId]);
      const accountUserId = options.accountUserId !== undefined
        ? clean(options.accountUserId)
        : (this.tracker.currentAccountUserId() ?? this.accountUserId);
      if (accountUserId) pairs.push(["accountUserId", accountUserId]);
    }
    pairs.push(["isDebug", isDebug ? "true" : "false"]);
    const qs = buildQueryString(pairs);
    return this.requestLeaderboardJson<LeaderboardResponse>(
      this.url(`/v1/leaderboards/${encodeURIComponent(key)}${qs ? `?${qs}` : ""}`),
      { method: "GET" },
      { timeoutMs: options.timeoutMs, signal: options.signal },
    );
  }

  async getMyRank(
    boardKey: string,
    options: LeaderboardMyRankOptions = {},
  ): Promise<LeaderboardMyRankResponse> {
    if (this.tracker.isClosed()) {
      throw new GameAlgoApiError(0, "GameAlgo client is closed", "client_closed");
    }
    const key = clean(boardKey);
    if (!key) throw new Error("boardKey is required");
    const userId = await this.resolveLeaderboardUserId(options.userId);
    const accountUserId = options.accountUserId !== undefined
      ? clean(options.accountUserId)
      : (this.tracker.currentAccountUserId() ?? this.accountUserId);
    const isDebug = options.isDebug ?? this.tracker.isDebugEnabled();
    const qs = buildQueryString([
      ["period", options.period],
      ["periodKey", options.periodKey],
      ["userId", userId],
      ["accountUserId", accountUserId],
      ["isDebug", isDebug ? "true" : "false"],
    ]);
    return this.requestLeaderboardJson<LeaderboardMyRankResponse>(
      this.url(`/v1/leaderboards/${encodeURIComponent(key)}/me?${qs}`),
      { method: "GET" },
      { timeoutMs: options.timeoutMs, signal: options.signal },
    );
  }

  private readonly socialClients = new Set<SocialClient>();

  async openSocial(options: SocialOptions = {}): Promise<SocialClient> {
    const { name, ...auth } = options;
    const call = <T>(action: string, body: Record<string,unknown>) =>
      this.requestVerifiedResponse<T>(action, body, "required", auth, true);
    const profile = await call<SocialProfile>("profile",{name});
    this.ensureClientOpen();
    const client: SocialClient = new SocialClient(profile, call, this.cloudUrl("/v1/cloud/social/stream"),
      this.storage, () => this.socialClients.delete(client));
    this.socialClients.add(client);
    return client;
  }

  // ---------- Live Ops ----------

  private async requestVerifiedResponse<T>(
    path: string,
    body: Record<string, unknown> | undefined,
    auth: "public" | "optional" | "required",
    options: LiveOps.LiveOpsRequestOptions = {},
    social = false,
  ): Promise<T> {
    this.ensureClientOpen();
    if (options.signal?.aborted) throw new GameAlgoApiError(0, social ? "Social request aborted" : "Live Ops request aborted", "request_aborted");
    const url = social ? this.cloudUrl("/v1/cloud/social/" + path + (this.isDebug ? "?isDebug=1" : "")) : this.url("/v1/liveops/" + path);
    const token = auth === "public" ? undefined : clean(options.cloudToken);
    // A caller supplying an empty credential must not silently switch to the host account.
    const managed = auth !== "public" && options.cloudToken === undefined;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const session = managed ? await this.resolveCloudAuthContext() : undefined;
    const header = "X-GameAlgo-Cloud-Token";
    const firstToken = token ?? session?.headers[header];
    if ((auth === "required" || (auth === "optional" && !managed)) && !firstToken) {
      throw new GameAlgoApiError(401, social ? "Social requires a verified cloud session" : "Live Ops requires a verified cloud session", "unauthorized");
    }
    const send = (credential?: string) => this.requestCloudResponse(url, {
      method: payload === undefined ? "GET" : "POST",
      headers: {
        ...(credential ? { [header]: credential } : {}),
        ...(payload === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: payload,
    }, options);
    let response: GameAlgoHttpResponse;
    try {
      response = await send(firstToken);
    } catch (error) {
      // Only a rejected managed credential is safe to refresh. Never replay an
      // ambiguous write after a timeout, server error, or change of account.
      if (!session?.cacheIdentity || !firstToken || options.signal?.aborted ||
          !(error instanceof GameAlgoApiError) || error.status !== 401 ||
          (error.code !== "unauthorized" && error.code !== "cloud_token_invalid")) throw error;
      this.invalidateCloudAuthContext();
      const next = await this.resolveCloudAuthContext();
      const nextToken = next.headers[header];
      if (!nextToken || next.cacheIdentity !== session.cacheIdentity) throw error;
      response = await send(nextToken);
    }
    return response.json() as Promise<T>;
  }

  getLiveOpsState(options: LiveOps.LiveOpsStateOptions = {}): Promise<LiveOps.LiveOpsState> {
    const query = buildQueryString([
      ["platform", options.platform ?? this.platform],
      ["clientBuild", options.clientBuild ?? this.appVersion],
    ]);
    return this.requestVerifiedResponse(query ? "state?" + query : "state", undefined, options.publicOnly ? "public" : "optional", options);
  }

  syncLiveOpsPlayer(input: LiveOps.LiveOpsPlayerInput = {}, options?: LiveOps.LiveOpsRequestOptions): Promise<LiveOps.LiveOpsSyncResult> {
    return this.requestVerifiedResponse("players/sync", {
      nickname: input.nickname, metadata: input.metadata,
      platform: input.platform ?? this.platform, clientBuild: input.clientBuild ?? this.appVersion,
    }, "required", options);
  }

  listLiveOpsMail(options?: LiveOps.LiveOpsRequestOptions): Promise<LiveOps.LiveOpsInbox> {
    return this.requestVerifiedResponse("mail", undefined, "required", options);
  }

  async claimLiveOpsMail(mailId: string, options?: LiveOps.LiveOpsRequestOptions): Promise<LiveOps.LiveOpsClaimResult> {
    const id = clean(mailId);
    if (!id || id === "." || id === "..") throw new Error("Invalid mailId");
    return this.requestVerifiedResponse("mail/" + encodeURIComponent(id) + "/claim", {}, "required", options);
  }

  async redeemLiveOpsCode(code: string, options?: LiveOps.LiveOpsRequestOptions): Promise<LiveOps.LiveOpsRedeemResult> {
    const value = clean(code);
    if (!value) throw new Error("code is required");
    return this.requestVerifiedResponse("redeem", { code: value }, "required", options);
  }

  submitLiveOpsFeedback(input: LiveOps.LiveOpsFeedbackInput, options?: LiveOps.LiveOpsRequestOptions): Promise<LiveOps.LiveOpsFeedbackResult> {
    const { kind, source, nickname, targetPlayerId, matchId, reason, content } = input;
    return this.requestVerifiedResponse("feedback", { kind, source, nickname, targetPlayerId, matchId, reason, content }, "required", options);
  }

  async recordLiveOpsLedger(input: LiveOps.LiveOpsLedgerInput, options?: LiveOps.LiveOpsRequestOptions): Promise<LiveOps.LiveOpsLedgerResult> {
    const { currencyKey, delta, balanceAfter, source } = input;
    if (!Number.isFinite(delta) || (balanceAfter !== undefined && !Number.isFinite(balanceAfter))) {
      throw new Error("Live Ops ledger amounts must be finite");
    }
    return this.requestVerifiedResponse("ledger", { currencyKey, delta, balanceAfter, source }, "required", options);
  }

  reportLiveOpsCrash(input: LiveOps.LiveOpsCrashInput, options?: Omit<LiveOps.LiveOpsRequestOptions, "cloudToken">): Promise<LiveOps.LiveOpsCrashResult> {
    const { build, kind, lastPage, signature, message, stack } = input;
    return this.requestVerifiedResponse("crashes", { build, kind, lastPage, signature, message, stack }, "public", options);
  }

  // ---------- Cloud Backend V1 (L1 Storage, Shared KV, Short-Code Shares, L2 Actions) ----------

  protected async resolveCloudAuthContext(): Promise<{ headers: Record<string, string>; cacheIdentity?: string }> {
    return { headers: {} };
  }

  protected invalidateCloudAuthContext(): void {
    // Platform subclasses (e.g. TapTap H5) override to clear cached cloud session tokens.
  }

  private async requestAuthedCloudResponse(
    explicitUserId: string | undefined,
    buildRequest: (authHeaders: Record<string, string>) => { url: string; init: GameAlgoHttpRequest },
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<{ response: GameAlgoHttpResponse; cacheIdentity?: string }> {
    const authCtx = clean(explicitUserId) ? { headers: {} } : await this.resolveCloudAuthContext();
    const first = buildRequest(authCtx.headers);
    try {
      const response = await this.requestCloudResponse(first.url, first.init, options);
      return { response, cacheIdentity: authCtx.cacheIdentity };
    } catch (error) {
      if (
        !clean(explicitUserId)
        && Object.keys(authCtx.headers).length > 0
        && error instanceof GameAlgoApiError
        && error.status === 401
        && error.code === "cloud_token_invalid"
      ) {
        this.invalidateCloudAuthContext();
        const refreshed = await this.resolveCloudAuthContext();
        const retry = buildRequest(refreshed.headers);
        const response = await this.requestCloudResponse(retry.url, retry.init, options);
        return { response, cacheIdentity: refreshed.cacheIdentity };
      }
      throw error;
    }
  }

  async listCloudSaves(options: CloudSaveListOptions = {}): Promise<CloudSaveListResponse> {
    this.ensureClientOpen();
    const userId = await this.resolveLeaderboardUserId(options.userId);
    const isDebug = options.isDebug ?? this.tracker.isDebugEnabled();
    const qs = buildQueryString([
      ["scope", options.scope],
      ["isDebug", isDebug ? "true" : undefined],
    ]);
    const { response } = await this.requestAuthedCloudResponse(
      options.userId,
      (authHeaders) => ({
        url: this.cloudUrl(`/v1/cloud/saves${qs ? `?${qs}` : ""}`),
        init: { method: "GET", headers: { ...authHeaders, "X-GameAlgo-User-Id": userId } },
      }),
      { timeoutMs: options.timeoutMs, signal: options.signal },
    );
    return response.json() as Promise<CloudSaveListResponse>;
  }

  async getCloudSave<T = JsonValue>(
    slot: string,
    options: CloudSaveGetOptions = {},
  ): Promise<CloudSaveReadResult<T>> {
    this.ensureClientOpen();
    const cleanSlot = clean(slot);
    if (!cleanSlot) throw new Error("slot is required");
    const userId = await this.resolveLeaderboardUserId(options.userId);
    const scope = options.scope ?? "public";
    const isDebug = options.isDebug ?? this.tracker.isDebugEnabled();
    const authCtx = clean(options.userId) ? { headers: {} } : await this.resolveCloudAuthContext();
    let cacheKey = this.cloudSaveCacheKey(isDebug, authCtx.cacheIdentity ?? userId, scope, cleanSlot);
    let cached = options.bypassCache ? undefined : this.cloudEtagCache.get(cacheKey);
    const buildReq = (authHeaders: Record<string, string>, currentCached: typeof cached) => {
      const headers: Record<string, string> = { ...authHeaders, "X-GameAlgo-User-Id": userId };
      if (currentCached?.etag) headers["If-None-Match"] = currentCached.etag;
      return {
        url: this.cloudUrl(`/v1/cloud/saves/${encodeURIComponent(cleanSlot)}${qs ? `?${qs}` : ""}`),
        init: { method: "GET", headers },
      };
    };
    const qs = buildQueryString([
      ["scope", options.scope],
      ["isDebug", isDebug ? "true" : undefined],
    ]);
    try {
      let response: GameAlgoHttpResponse;
      try {
        const req = buildReq(authCtx.headers, cached);
        response = await this.requestCloudResponse(
          req.url,
          req.init,
          { timeoutMs: options.timeoutMs, signal: options.signal },
        );
      } catch (error) {
        if (
          !clean(options.userId)
          && Object.keys(authCtx.headers).length > 0
          && error instanceof GameAlgoApiError
          && error.status === 401
          && error.code === "cloud_token_invalid"
        ) {
          this.invalidateCloudAuthContext();
          const refreshed = await this.resolveCloudAuthContext();
          cacheKey = this.cloudSaveCacheKey(isDebug, refreshed.cacheIdentity ?? userId, scope, cleanSlot);
          cached = options.bypassCache ? undefined : this.cloudEtagCache.get(cacheKey);
          const retryReq = buildReq(refreshed.headers, cached);
          response = await this.requestCloudResponse(
            retryReq.url,
            retryReq.init,
            { timeoutMs: options.timeoutMs, signal: options.signal },
          );
        } else {
          throw error;
        }
      }
      const body = await response.json() as CloudSaveReadResult<T>;
      const etag = clean(response.headers?.get?.("etag")) ?? undefined;
      if (body.exists && etag) {
        this.setCloudEtagCache(cacheKey, etag, body);
        this.setCloudSaveMetaCache(cacheKey, {
          exists: true,
          revision: body.revision,
          data: body.data,
          deletedAt: null,
          updatedAt: body.updatedAt,
          etag,
        });
        return { ...body, etag, notModified: false };
      }
      if (body.exists) {
        this.setCloudSaveMetaCache(cacheKey, {
          exists: true,
          revision: body.revision,
          data: body.data,
          deletedAt: null,
          updatedAt: body.updatedAt,
        });
      } else {
        this.cloudEtagCache.delete(cacheKey);
        this.setCloudSaveMetaCache(cacheKey, {
          exists: false,
          revision: body.revision,
          data: null,
          deletedAt: body.deletedAt,
          updatedAt: body.updatedAt,
        });
      }
      return { ...body, notModified: false } as CloudSaveReadResult<T>;
    } catch (error) {
      if (error instanceof GameAlgoApiError && error.status === 304 && cached) {
        const cloned = cloneJsonValue(cached.value) as Extract<CloudSaveReadResult<T>, { exists: true }>;
        this.setCloudSaveMetaCache(cacheKey, {
          exists: true,
          revision: cloned.revision,
          data: cloned.data,
          deletedAt: null,
          updatedAt: cloned.updatedAt,
          etag: cached.etag,
        });
        return { ...cloned, etag: cached.etag, notModified: true };
      }
      throw error;
    }
  }

  async putCloudSave<T = JsonValue>(
    slot: string,
    data: T,
    options: CloudSavePutOptions = {},
  ): Promise<CloudSaveWriteResult> {
    this.ensureClientOpen();
    const cleanSlot = clean(slot);
    if (!cleanSlot) throw new Error("slot is required");
    if (data === undefined) throw new Error("data is required");
    if (
      options.expectedRevision !== undefined
      && (!Number.isInteger(options.expectedRevision) || options.expectedRevision < 0)
    ) {
      throw new Error("expectedRevision must be a non-negative integer");
    }
    const userId = await this.resolveLeaderboardUserId(options.userId);
    const scope = options.scope ?? "public";
    const isDebug = options.isDebug ?? this.tracker.isDebugEnabled();
    const body: Record<string, unknown> = { data, userId };
    if (options.scope !== undefined) body.scope = options.scope;
    if (options.expectedRevision !== undefined) body.expectedRevision = options.expectedRevision;
    if (isDebug) body.isDebug = true;
    const { response, cacheIdentity } = await this.requestAuthedCloudResponse(
      options.userId,
      (authHeaders) => ({
        url: this.cloudUrl(`/v1/cloud/saves/${encodeURIComponent(cleanSlot)}`),
        init: {
          method: "PUT",
          headers: {
            ...authHeaders,
            "Content-Type": "application/json",
            "X-GameAlgo-User-Id": userId,
          },
          body: JSON.stringify(body),
        },
      }),
      { timeoutMs: options.timeoutMs, signal: options.signal },
    );
    const result = await response.json() as CloudSaveWriteResult;
    const etag = clean(response.headers?.get?.("etag")) ?? undefined;
    const cacheKey = this.cloudSaveCacheKey(isDebug, cacheIdentity ?? userId, scope, cleanSlot);
    if (etag) {
      const readSnapshot: CloudSaveReadResult<T> = {
        scope: result.scope,
        slot: result.slot,
        exists: true,
        data: cloneJsonValue(data),
        revision: result.revision,
        rawBytes: result.rawBytes,
        encoding: result.encoding,
        deletedAt: null,
        updatedAt: result.updatedAt,
        etag,
      };
      this.setCloudEtagCache(cacheKey, etag, readSnapshot);
    } else {
      this.cloudEtagCache.delete(cacheKey);
    }
    this.setCloudSaveMetaCache(cacheKey, {
      exists: true,
      revision: result.revision,
      data,
      deletedAt: null,
      updatedAt: result.updatedAt,
      ...(etag ? { etag } : {}),
    });
    return etag ? { ...result, etag } : result;
  }

  /**
   * Read-modify-write helper with built-in CAS optimistic-lock conflict retry.
   * When local revision/data is already cached and `bypassCache` is not set, attempts
   * an optimistic direct PUT first (0 GETs on single-device updates); on HTTP 409
   * `revision_conflict`, uses `error.details.current` directly to re-run `updater`.
   */
  async updateCloudSave<T = JsonValue>(
    slot: string,
    updater: CloudSaveUpdater<T>,
    options: CloudSaveUpdateOptions = {},
  ): Promise<CloudSaveWriteResult> {
    this.ensureClientOpen();
    if (typeof updater !== "function") throw new Error("updater must be a function");
    const cleanSlot = clean(slot);
    if (!cleanSlot) throw new Error("slot is required");
    const maxRetries = options.maxRetries !== undefined && Number.isInteger(options.maxRetries)
      ? Math.max(0, Math.min(10, options.maxRetries))
      : 3;

    const userId = await this.resolveLeaderboardUserId(options.userId);
    const isDebug = options.isDebug ?? this.tracker.isDebugEnabled();
    const authCtx = clean(options.userId) ? { headers: {} } : await this.resolveCloudAuthContext();
    const cacheKey = this.cloudSaveCacheKey(isDebug, authCtx.cacheIdentity ?? userId, "public", cleanSlot);
    const cachedMeta = options.bypassCache ? undefined : this.cloudSaveMetaCache.get(cacheKey);

    let currentData: T | null;
    let currentMeta: {
      exists: boolean;
      revision: number;
      deletedAt: string | null;
      updatedAt: string | null;
    };

    if (cachedMeta) {
      currentData = cachedMeta.exists ? cloneJsonValue(cachedMeta.data) as T : null;
      currentMeta = {
        exists: cachedMeta.exists,
        revision: cachedMeta.revision,
        deletedAt: cachedMeta.deletedAt,
        updatedAt: cachedMeta.updatedAt,
      };
    } else {
      const initial = await this.getCloudSave<T>(cleanSlot, {
        userId,
        isDebug,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        bypassCache: options.bypassCache,
      });
      currentData = initial.exists ? initial.data : null;
      currentMeta = {
        exists: initial.exists,
        revision: initial.revision,
        deletedAt: initial.deletedAt,
        updatedAt: initial.updatedAt,
      };
    }

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const nextData = await updater(currentData, currentMeta);
      try {
        return await this.putCloudSave<T>(cleanSlot, nextData, {
          userId,
          isDebug,
          expectedRevision: currentMeta.revision,
          timeoutMs: options.timeoutMs,
          signal: options.signal,
        });
      } catch (error) {
        if (
          attempt < maxRetries
          && error instanceof GameAlgoApiError
          && error.status === 409
          && error.code === "revision_conflict"
        ) {
          const latest = error.details?.current as CloudSaveConflictCurrent<T> | undefined;
          if (latest && typeof latest === "object" && typeof latest.revision === "number") {
            currentData = latest.deletedAt ? null : (latest.data ?? null);
            currentMeta = {
              exists: latest.revision > 0 && latest.deletedAt === null,
              revision: latest.revision,
              deletedAt: latest.deletedAt ?? null,
              updatedAt: latest.updatedAt ?? null,
            };
            continue;
          }
        }
        throw error;
      }
    }
    throw new GameAlgoApiError(409, "Cloud save update exceeded max CAS retries", "revision_conflict");
  }

  /**
   * Recommended high-level cloud save manager for games.
   * Handles local-first persistence, optional TapTap native FS A/B backup,
   * throttled cloud sync, optimistic direct PUT (0 extra GETs), persisted ETag/304,
   * content-hash dedup, anti-empty-overwrite guard, and large-payload warnings.
   */
  createCloudSave<T = JsonValue>(
    slot: string,
    options: ManagedCloudSaveOptions<T>,
  ): ManagedCloudSave<T> {
    this.ensureClientOpen();
    const resolvedNativeBackup = options.nativeBackup === undefined
      ? this.defaultManagedCloudSaveNativeBackup(slot)
      : options.nativeBackup;
    const mergedOptions: ManagedCloudSaveOptions<T> = {
      ...options,
      nativeBackup: resolvedNativeBackup,
    };
    let handle!: ManagedCloudSave<T>;
    handle = createManagedCloudSave<T>(slot, mergedOptions, {
      storage: this.storage,
      now: this.now,
      logger: (message) => this.log(message),
      defaultLocalStorageKey: (cleanSlot) => `gamealgo:v1:cloud-save:${this.cloudSaveNamespaceHash}:${cleanSlot}`,
      defaultDeviceIdKey: () => `gamealgo:v1:cloud-save:${this.cloudSaveNamespaceHash}:device-id`,
      isClientClosed: () => this.tracker.isClosed(),
      getCloudSave: (s, opts) => this.getCloudSave(s, opts),
      putCloudSave: (s, data, opts) => this.putCloudSave(s, data, opts),
      seedCloudSaveEtagCache: async (s, seed, opts) => {
        const userId = await this.resolveLeaderboardUserId(opts?.userId);
        const isDebug = opts?.isDebug ?? this.tracker.isDebugEnabled();
        const authCtx = clean(opts?.userId) ? { headers: {} } : await this.resolveCloudAuthContext();
        const cacheKey = this.cloudSaveCacheKey(isDebug, authCtx.cacheIdentity ?? userId, "public", s);
        if (!this.cloudEtagCache.has(cacheKey)) {
          this.setCloudEtagCache(cacheKey, seed.etag, {
            scope: "public",
            slot: s,
            exists: true,
            data: seed.data,
            revision: seed.revision,
            rawBytes: 0,
            encoding: "json",
            deletedAt: null,
            updatedAt: seed.updatedAt ?? new Date(this.now()).toISOString(),
            etag: seed.etag,
          });
        }
      },
      isApiError: (error): error is { status: number; code: string; message: string; details?: Record<string, unknown> } =>
        error instanceof GameAlgoApiError,
      onDispose: () => {
        this.managedCloudSaves.delete(handle as ManagedCloudSave<unknown>);
      },
    });
    this.managedCloudSaves.add(handle as ManagedCloudSave<unknown>);
    return handle;
  }

  protected defaultManagedCloudSaveNativeBackup(_slot: string): ManagedCloudSaveNativeBackupAdapter | undefined {
    return undefined;
  }

  protected async flushManagedCloudSaves(reason: string): Promise<void> {
    if (this.managedCloudSaves.size === 0) return;
    await Promise.all(
      Array.from(this.managedCloudSaves).map((handle) =>
        handle.flush({ reason }).catch(() => undefined),
      ),
    );
  }

  async deleteCloudSave(
    slot: string,
    options: CloudSaveDeleteOptions = {},
  ): Promise<CloudSaveDeleteResult> {
    this.ensureClientOpen();
    const cleanSlot = clean(slot);
    if (!cleanSlot) throw new Error("slot is required");
    if (
      options.expectedRevision !== undefined
      && (!Number.isInteger(options.expectedRevision) || options.expectedRevision < 0)
    ) {
      throw new Error("expectedRevision must be a non-negative integer");
    }
    const userId = await this.resolveLeaderboardUserId(options.userId);
    const scope = options.scope ?? "public";
    const isDebug = options.isDebug ?? this.tracker.isDebugEnabled();
    const qs = buildQueryString([
      ["scope", options.scope],
      ["expectedRevision", options.expectedRevision],
      ["isDebug", isDebug ? "true" : undefined],
    ]);
    const { response, cacheIdentity } = await this.requestAuthedCloudResponse(
      options.userId,
      (authHeaders) => ({
        url: this.cloudUrl(`/v1/cloud/saves/${encodeURIComponent(cleanSlot)}${qs ? `?${qs}` : ""}`),
        init: { method: "DELETE", headers: { ...authHeaders, "X-GameAlgo-User-Id": userId } },
      }),
      { timeoutMs: options.timeoutMs, signal: options.signal },
    );
    const result = await response.json() as CloudSaveDeleteResult;
    const cacheKey = this.cloudSaveCacheKey(isDebug, cacheIdentity ?? userId, scope, cleanSlot);
    this.cloudEtagCache.delete(cacheKey);
    this.setCloudSaveMetaCache(cacheKey, {
      exists: false,
      revision: result.revision,
      data: null,
      deletedAt: result.deletedAt,
      updatedAt: result.deletedAt,
    });
    return result;
  }

  async getCloudKv<T = JsonValue>(
    namespace: string,
    key: string,
    options: CloudKvGetOptions = {},
  ): Promise<CloudKvReadResult<T>> {
    this.ensureClientOpen();
    const cleanNs = clean(namespace);
    const cleanKey = clean(key);
    if (!cleanNs) throw new Error("namespace is required");
    if (!cleanKey) throw new Error("key is required");
    const isDebug = options.isDebug ?? this.tracker.isDebugEnabled();
    const cacheKey = `kv\0${isDebug ? "test" : "prod"}\0${cleanNs}\0${cleanKey}`;
    const cached = options.bypassCache ? undefined : this.cloudEtagCache.get(cacheKey);
    const headers: Record<string, string> = {};
    if (cached?.etag) headers["If-None-Match"] = cached.etag;
    const qs = buildQueryString([["isDebug", isDebug ? "true" : undefined]]);
    try {
      const response = await this.requestCloudResponse(
        this.cloudUrl(`/v1/cloud/kv/${encodeURIComponent(cleanNs)}/${encodeURIComponent(cleanKey)}${qs ? `?${qs}` : ""}`),
        { method: "GET", ...(Object.keys(headers).length ? { headers } : {}) },
        { timeoutMs: options.timeoutMs, signal: options.signal },
      );
      const body = await response.json() as CloudKvReadResult<T>;
      const etag = clean(response.headers?.get?.("etag")) ?? undefined;
      if (etag) this.setCloudEtagCache(cacheKey, etag, body);
      return { ...body, ...(etag ? { etag } : {}), notModified: false };
    } catch (error) {
      if (error instanceof GameAlgoApiError && error.status === 304 && cached) {
        const cloned = cloneJsonValue(cached.value) as CloudKvReadResult<T>;
        return { ...cloned, etag: cached.etag, notModified: true };
      }
      throw error;
    }
  }

  async mgetCloudKv<T = JsonValue>(
    namespace: string,
    keys: readonly string[],
    options: CloudKvMgetOptions = {},
  ): Promise<CloudKvBatchResponse<T>> {
    this.ensureClientOpen();
    const cleanNs = clean(namespace);
    if (!cleanNs) throw new Error("namespace is required");
    if (!Array.isArray(keys) || keys.length === 0) throw new Error("keys must contain at least one key");
    if (keys.length > 20) throw new Error("mgetCloudKv supports at most 20 keys");
    const normalizedKeys = keys.map((k) => {
      const cleaned = clean(k);
      if (!cleaned) throw new Error("keys must not contain empty strings");
      return cleaned;
    });
    const isDebug = options.isDebug ?? this.tracker.isDebugEnabled();
    const qs = buildQueryString([
      ["keys", normalizedKeys.join(",")],
      ["isDebug", isDebug ? "true" : undefined],
    ]);
    const response = await this.requestCloudResponse(
      this.cloudUrl(`/v1/cloud/kv/${encodeURIComponent(cleanNs)}?${qs}`),
      { method: "GET" },
      { timeoutMs: options.timeoutMs, signal: options.signal },
    );
    return response.json() as Promise<CloudKvBatchResponse<T>>;
  }

  async queryCloudKvByScore<T = JsonValue>(
    namespace: string,
    options: CloudKvQueryByScoreOptions = {},
  ): Promise<CloudKvQueryResponse<T>> {
    this.ensureClientOpen();
    const cleanNs = clean(namespace);
    if (!cleanNs) throw new Error("namespace is required");
    const isDebug = options.isDebug ?? this.tracker.isDebugEnabled();
    const qs = buildQueryString([
      ["minScore", options.minScore],
      ["maxScore", options.maxScore],
      ["order", options.order],
      ["limit", options.limit],
      ["isDebug", isDebug ? "true" : undefined],
    ]);
    const response = await this.requestCloudResponse(
      this.cloudUrl(`/v1/cloud/kv/${encodeURIComponent(cleanNs)}${qs ? `?${qs}` : ""}`),
      { method: "GET" },
      { timeoutMs: options.timeoutMs, signal: options.signal },
    );
    return response.json() as Promise<CloudKvQueryResponse<T>>;
  }

  async createCloudShare<T = JsonValue>(
    data: T,
    options: CloudShareCreateOptions = {},
  ): Promise<CloudShareCreateResult> {
    this.ensureClientOpen();
    if (data === undefined) throw new Error("data is required");
    const userId = await this.resolveLeaderboardUserId(options.userId);
    const isDebug = options.isDebug ?? this.tracker.isDebugEnabled();
    const body: Record<string, unknown> = { data, userId };
    if (options.category !== undefined) body.category = options.category;
    if (options.ttlSeconds !== undefined) body.ttlSeconds = options.ttlSeconds;
    if (isDebug) body.isDebug = true;
    const { response } = await this.requestAuthedCloudResponse(
      options.userId,
      (authHeaders) => ({
        url: this.cloudUrl("/v1/cloud/shares"),
        init: {
          method: "POST",
          headers: {
            ...authHeaders,
            "Content-Type": "application/json",
            "X-GameAlgo-User-Id": userId,
          },
          body: JSON.stringify(body),
        },
      }),
      { timeoutMs: options.timeoutMs, signal: options.signal },
    );
    return response.json() as Promise<CloudShareCreateResult>;
  }

  async getCloudShare<T = JsonValue>(
    code: string,
    options: CloudShareGetOptions = {},
  ): Promise<CloudShareReadResult<T>> {
    this.ensureClientOpen();
    const cleanCode = clean(code);
    if (!cleanCode) throw new Error("code is required");
    const isDebug = options.isDebug ?? this.tracker.isDebugEnabled();
    const cacheKey = `share\0${isDebug ? "test" : "prod"}\0${cleanCode.toUpperCase()}`;
    const cached = options.bypassCache ? undefined : this.cloudEtagCache.get(cacheKey);
    const headers: Record<string, string> = {};
    if (cached?.etag) headers["If-None-Match"] = cached.etag;
    const qs = buildQueryString([["isDebug", isDebug ? "true" : undefined]]);
    try {
      const response = await this.requestCloudResponse(
        this.cloudUrl(`/v1/cloud/shares/${encodeURIComponent(cleanCode)}${qs ? `?${qs}` : ""}`),
        { method: "GET", ...(Object.keys(headers).length ? { headers } : {}) },
        { timeoutMs: options.timeoutMs, signal: options.signal },
      );
      const body = await response.json() as CloudShareReadResult<T>;
      const etag = clean(response.headers?.get?.("etag")) ?? undefined;
      if (etag) this.setCloudEtagCache(cacheKey, etag, body);
      return { ...body, ...(etag ? { etag } : {}), notModified: false };
    } catch (error) {
      if (error instanceof GameAlgoApiError && error.status === 304 && cached) {
        const cloned = cloneJsonValue(cached.value) as CloudShareReadResult<T>;
        return { ...cloned, etag: cached.etag, notModified: true };
      }
      throw error;
    }
  }

  async invokeCloudAction<T = JsonValue>(
    actionName: string,
    input?: Record<string, unknown> | JsonValue,
    options: CloudActionInvokeOptions = {},
  ): Promise<CloudActionInvokeResult<T>> {
    this.ensureClientOpen();
    const cleanAction = clean(actionName);
    if (!cleanAction) throw new Error("actionName is required");
    const userId = await this.resolveLeaderboardUserId(options.userId);
    const isDebug = options.isDebug ?? this.tracker.isDebugEnabled();
    const requestId = clean(options.requestId);
    const body: Record<string, unknown> = { userId };
    if (input !== undefined) body.input = input;
    if (requestId) body.requestId = requestId;
    if (isDebug) body.isDebug = true;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-GameAlgo-User-Id": userId,
    };
    if (requestId) headers["X-GameAlgo-Idempotency-Key"] = requestId;

    const maxRetries = requestId && options.retryOnInProgress !== false
      ? Math.max(0, Math.min(5, Number.isInteger(options.inProgressRetries) ? options.inProgressRetries! : 2))
      : 0;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const { response } = await this.requestAuthedCloudResponse(
          options.userId,
          (authHeaders) => ({
            url: this.cloudUrl(`/v1/cloud/actions/${encodeURIComponent(cleanAction)}`),
            init: { method: "POST", headers: { ...authHeaders, ...headers }, body: JSON.stringify(body) },
          }),
          { timeoutMs: options.timeoutMs, signal: options.signal },
        );
        return response.json() as Promise<CloudActionInvokeResult<T>>;
      } catch (error) {
        if (
          attempt < maxRetries
          && error instanceof GameAlgoApiError
          && error.status === 409
          && error.code === "action_in_progress"
        ) {
          await sleepWithAbort(150 * (attempt + 1), options.signal);
          continue;
        }
        throw error;
      }
    }
    throw new GameAlgoApiError(409, "Cloud action still in progress", "action_in_progress");
  }

  private ensureClientOpen(): void {
    if (this.tracker.isClosed()) {
      throw new GameAlgoApiError(0, "GameAlgo client is closed", "client_closed");
    }
  }

  private cloudSaveCacheKey(isDebug: boolean, userId: string, scope: string, slot: string): string {
    return `save\0${isDebug ? "test" : "prod"}\0${userId}\0${scope}\0${slot}`;
  }

  private setCloudEtagCache(key: string, etag: string, value: unknown): void {
    this.cloudEtagCache.delete(key);
    this.cloudEtagCache.set(key, { etag, value: cloneJsonValue(value) });
    if (this.cloudEtagCache.size > 256) {
      const oldestKey = this.cloudEtagCache.keys().next().value;
      if (oldestKey !== undefined) this.cloudEtagCache.delete(oldestKey);
    }
  }

  private setCloudSaveMetaCache(
    key: string,
    entry: {
      exists: boolean;
      revision: number;
      data: unknown;
      deletedAt: string | null;
      updatedAt: string | null;
      etag?: string;
    },
  ): void {
    this.cloudSaveMetaCache.delete(key);
    this.cloudSaveMetaCache.set(key, {
      ...entry,
      data: entry.data === null || entry.data === undefined ? null : cloneJsonValue(entry.data),
    });
    if (this.cloudSaveMetaCache.size > 256) {
      const oldestKey = this.cloudSaveMetaCache.keys().next().value;
      if (oldestKey !== undefined) this.cloudSaveMetaCache.delete(oldestKey);
    }
  }

  protected async requestCloudResponse(
    url: string,
    init: GameAlgoHttpRequest,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<GameAlgoHttpResponse> {
    this.ensureClientOpen();
    if (options.signal?.aborted) {
      throw new GameAlgoApiError(0, "Cloud request aborted", "request_aborted");
    }
    const timeoutMs = options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : 10_000;
    const controller = typeof AbortController === "function" ? new AbortController() : undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new GameAlgoApiError(0, `HTTP request timed out after ${timeoutMs}ms`, "request_timeout"));
        controller?.abort();
      }, timeoutMs);
      timer.unref?.();
      if (options.signal) {
        onAbort = () => {
          reject(new GameAlgoApiError(0, "Cloud request aborted", "request_aborted"));
          controller?.abort();
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    });

    const request = this.request(url, {
      ...init,
      ...(controller ? { signal: controller.signal } : options.signal ? { signal: options.signal } : {}),
    });
    void request.catch(() => undefined);
    try {
      return await Promise.race([request, deadline]);
    } finally {
      if (timer) clearTimeout(timer);
      if (options.signal && onAbort) {
        options.signal.removeEventListener("abort", onAbort);
      }
    }
  }

  private url(path: string): string {
    return `${normalizedBaseUrl(this.baseUrl)}/${path.replace(/^\/+/, "")}`;
  }

  protected cloudUrl(path: string): string {
    return `${normalizedBaseUrl(this.cloudBaseUrl)}/${path.replace(/^\/+/, "")}`;
  }

  private async requestJson<T>(url: string, init: GameAlgoHttpRequest): Promise<T> {
    const response = await this.request(url, init);
    return response.json() as Promise<T>;
  }

  protected async request(url: string, init: GameAlgoHttpRequest): Promise<GameAlgoHttpResponse> {
    const response = await this.fetchImpl(url, {
      ...init,
      headers: { ...init.headers, "X-GameAlgo-Key": this.gameKey },
    });

    if (!response.ok) {
      throw await apiError(response);
    }

    return response;
  }

  private logUserId(userId: string): void {
    if (this.didLogUserId) return;
    this.didLogUserId = true;
    this.log(`userId: ${userId}`);
  }

  private logAssignments(assignments: ExperimentAssignment[], prefix: string): void {
    for (const assignment of assignments) {
      this.log(`${prefix}: ${assignment.key} -> ${assignment.variant}`);
    }
  }

  private log(message: string): void {
    this.logger?.(`[GameAlgoSDK] ${message}`);
  }
}

export class GameAlgoEventTracker {
  private readonly uploadEvents: (events: GameEvent[]) => Promise<EventBatchResponse>;
  private readonly reportDiagnostic?: (diagnostic: Record<string, unknown>) => Promise<void>;
  private readonly platform: Platform;
  private readonly sdkVersion: string;
  private readonly appVersion?: string;
  private readonly maxBatchSize: number;
  private readonly maxBatchBytes?: number;
  private readonly queueLimit: number;
  private readonly persistOnEnqueue: boolean;
  private readonly sessionHeartbeatEnabled: boolean;
  private readonly flushIntervalMs: number;
  private readonly now: () => number;
  private readonly storage?: GameAlgoStorage;
  private readonly persistenceKey?: string;
  private readonly syncSessionEndKey?: string;
  private readonly sessionCheckpointKey?: string;
  private readonly milestonePersistenceKey?: string;
  private readonly milestoneRestorePromise: Promise<void>;
  private readonly restorePromise: Promise<void>;
  private sessionCheckpointForegroundMs = 0;
  private sessionCheckpointWritten = false;
  private sessionCheckpointEnded = false;
  private sessionHeartbeatEmitted = false;
  private sessionHeartbeatLastForegroundMs = 0;
  private readonly sessionState: GameAlgoSessionStateStore;
  private sessionStateDirtyForCheckpoint = false;
  private sessionStateLastCheckpointAt = 0;
  private sessionSnapshotSeq = 0;
  private sessionSeq = 1;
  private sessionRotations = 0;
  private backgroundEnteredAt?: number;
  private readonly onSessionRotated?: (userId: string | undefined, nextSeq: number) => void;
  private readonly onClose?: () => void;
  private closed = false;

  private userId?: string;
  private sessionId = randomId();
  private contextId?: string;
  private timezone?: string;
  private userCreatedAt?: string;
  private accountUserId?: string;
  private isDebug: boolean;
  private currentExperiments: Record<string, string> = {};
  private queue: GameEvent[] = [];
  private retryBatch: GameEvent[] = [];
  private inflightBatch: GameEvent[] = [];
  private readonly urgentEventIds = new Set<string>();
  private readonly urgentFlushes = new Map<string, Promise<EventBatchResponse[]>>();
  // Browser storage restores identity asynchronously on cold start. Hold early
  // envelopes with their original timestamps/sessions; never invent a temp ID.
  // Keep ad_view in its own bounded queue so ordinary events cannot evict it.
  private readonly pendingIdentityAds: Array<{ payload: JsonValue; options: TrackEventOptions }> = [];
  private readonly pendingIdentityEvents: Array<{ eventType: string; payload: JsonValue; options: TrackEventOptions }> = [];
  private readonly pendingIdentitySessionEnds: Array<Omit<GameEvent, "userId">> = [];
  private readonly pendingIdentityCurrencySummaries: Array<Omit<GameEvent, "userId">> = [];
  private readonly currencyAggregator: CurrencyAggregator;
  private currencyTotalsPersistPromise: Promise<void> = Promise.resolve();
  private currencyTotalsRestorePromise: Promise<void> = Promise.resolve();
  private currencyTotalsLoadedKey?: string;
  private adInFlightCheck?: () => boolean;
  private timersStopped = false;
  private readonly onAdIdentityState?: (state: "buffered" | "released", count: number) => void;
  private restored = false;
  private flushTimer?: ReturnType<typeof setInterval>;
  private activeFlush?: Promise<EventBatchResponse[]>;
  private sessionStartMs?: number;
  private sessionDurationTimer?: ReturnType<typeof setInterval>;
  private sampledForegroundTimeMs = 0;
  private sessionForegroundStartMs = 0;
  private sessionDurationSampleAt = 0;
  private sessionDurationVisible?: () => boolean;
  private sessionDurationWasVisible = true;
  private sessionHasEnd = false;
  private sessionHasSnapshot = false;
  private consecutiveFailures = 0;
  private nextAutoFlushAt = 0;
  private hasPersistedQueue = false;
  private queueRestorePending = false;
  private incrementalQueue?: IncrementalEventQueue;
  private queuePersistActive?: Promise<void>;
  private queuePersistRevision = 0;
  private readonly customCounts = new Map<string, { total: number; byType: Map<string, number> }>();
  private readonly ordinaryCounts = new Map<string, number>();
  private readonly pendingAdOffers = new Map<string, { payload: Record<string, JsonValue>; count: number; firstAtMs: number }>();
  private readonly adOfferLastSeenAt = new Map<string, number>();
  private eventQuota?: EventQuotaConfig;
  private readonly diagnosticKeys = new Set<string>();
  private diagnosticCount = 0;
  private readonly reachedMilestoneKeys = new Set<string>();
  private readonly pendingMilestoneKeys = new Set<string>();
  private milestonePersistPromise: Promise<void> = Promise.resolve();
  private queuePersistPromise: Promise<void> = Promise.resolve();

  constructor(options: {
    uploadEvents: (events: GameEvent[]) => Promise<EventBatchResponse>;
    reportDiagnostic?: (diagnostic: Record<string, unknown>) => Promise<void>;
    platform: Platform;
    sdkVersion: string;
    appVersion?: string;
    timezone?: string;
    isDebug: boolean;
    flushIntervalMs: number;
    maxBatchSize: number;
    maxBatchBytes?: number;
    queueLimit: number;
    persistOnEnqueue?: boolean;
    autoSessionHeartbeat?: boolean;
    now: () => number;
    storage?: GameAlgoStorage;
    logger?: (message: string) => void;
    persistenceKey?: string;
    onAdIdentityState?: (state: "buffered" | "released", count: number) => void;
    onSessionRotated?: (userId: string | undefined, nextSeq: number) => void;
    onClose?: () => void;
  }) {
    this.uploadEvents = options.uploadEvents;
    this.reportDiagnostic = options.reportDiagnostic;
    this.platform = options.platform;
    this.sdkVersion = options.sdkVersion;
    this.appVersion = options.appVersion;
    this.timezone = clean(options.timezone) ?? defaultTimezone();
    this.isDebug = options.isDebug;
    this.flushIntervalMs = options.flushIntervalMs;
    this.maxBatchSize = Math.max(1, Math.min(options.maxBatchSize, 100));
    this.maxBatchBytes = Number.isFinite(options.maxBatchBytes) && Number(options.maxBatchBytes) > 0
      ? Math.floor(Number(options.maxBatchBytes))
      : undefined;
    this.queueLimit = Math.max(options.queueLimit, this.maxBatchSize);
    this.persistOnEnqueue = options.persistOnEnqueue ?? false;
    this.sessionHeartbeatEnabled = isBrowserHost(this.platform) && options.autoSessionHeartbeat !== false;
    this.now = options.now;
    this.onAdIdentityState = options.onAdIdentityState;
    this.onSessionRotated = options.onSessionRotated;
    this.onClose = options.onClose;
    this.sessionState = new GameAlgoSessionStateStore(
      options.logger ? (message) => options.logger!(`[GameAlgoSDK] ${message}`) : undefined,
    );
    this.currencyAggregator = new CurrencyAggregator(
      options.logger ? (message) => options.logger!(`[GameAlgoSDK] ${message}`) : undefined,
    );
    this.sessionStartMs = this.now();
    this.sessionDurationSampleAt = this.sessionStartMs;
    if (isBrowserHost(this.platform)) {
      this.sessionDurationTimer = setInterval(() => this.sampleSessionDuration(), 1000);
      this.sessionDurationTimer.unref?.();
    }
    this.storage = options.storage;
    this.persistenceKey = clean(options.persistenceKey);
    this.syncSessionEndKey = this.persistenceKey && isBrowserHost(this.platform)
      ? `${this.persistenceKey}:sync-session-ends` : undefined;
    this.sessionCheckpointKey = this.persistenceKey && isBrowserHost(this.platform)
      ? `${this.persistenceKey}:session-checkpoint` : undefined;
    if (this.persistOnEnqueue && this.storage && this.persistenceKey) {
      this.incrementalQueue = new IncrementalEventQueue(this.storage, this.persistenceKey);
    }
    this.milestonePersistenceKey = this.persistenceKey ? `${this.persistenceKey}:milestones` : undefined;
    this.milestoneRestorePromise = this.restorePersistedMilestones();
    this.restorePromise = Promise.all([
      this.restorePersistedQueue().then(() => this.restoreSyncSessionEndsAndCheckpoint()),
      this.milestoneRestorePromise,
      this.restorePersistedCurrencyTotals(),
    ]).then(() => { this.restored = true; });
  }

  /** @internal Register a callback indicating whether a fullscreen rewarded ad is currently in flight. */
  setAdInFlightCheck(check: () => boolean): void {
    this.adInFlightCheck = check;
  }

  private currencyTotalsStorageKey(userId = this.userId, isDebug = this.isDebug): string | undefined {
    if (!this.persistenceKey) return undefined;
    const normalizedUser = clean(userId);
    if (!normalizedUser) return undefined;
    return `${this.persistenceKey}:currency_totals:${sha256HexSync(normalizedUser)}:${isDebug ? "debug" : "live"}`;
  }

  private async restorePersistedCurrencyTotals(targetKey = this.currencyTotalsStorageKey()): Promise<void> {
    if (!this.storage || !targetKey) return;
    if (this.currencyTotalsLoadedKey === targetKey) return;
    this.currencyTotalsLoadedKey = targetKey;
    try {
      const raw = await this.storage.getItem(targetKey);
      if (this.currencyTotalsStorageKey() !== targetKey) return;
      this.currencyAggregator.mergeRestoredTotalsJson(raw);
    } catch { /* Storage unavailability must never disrupt gameplay. */ }
  }

  private persistCurrencyTotals(targetKey = this.currencyTotalsStorageKey()): void {
    if (!this.storage || !targetKey || !this.currencyAggregator.isTotalsDirty()) return;
    const serialized = this.currencyAggregator.exportTotalsJson();
    this.currencyAggregator.markTotalsClean();
    const storage = this.storage;
    this.currencyTotalsPersistPromise = this.currencyTotalsPersistPromise
      .catch(() => undefined)
      .then(async () => {
        await storage.setItem(targetKey, serialized);
      })
      .catch(() => undefined);
  }

  private currentTotalForegroundMs(now = this.now()): number {
    if (isBrowserHost(this.platform)) return this.getForegroundTimeMs();
    return Math.max(0, now - (this.sessionStartMs ?? now));
  }

  private enqueueCurrencySummaries(payloads: CurrencySummaryPayload[]): void {
    if (payloads.length === 0) return;
    const now = this.now();
    const userId = clean(this.userId);
    for (const payload of payloads) {
      if (!userId) {
        this.pendingIdentityCurrencySummaries.push({
          eventId: randomId(),
          contextId: this.contextId ?? "",
          sessionId: this.sessionId,
          eventType: "currency_summary",
          isDebug: this.isDebug,
          timestamp: new Date(now).toISOString(),
          createdLocalAt: localTimestamp(now),
          accountUserId: this.accountUserId,
          payload: payload as unknown as Record<string, JsonValue>,
        });
        if (this.pendingIdentityCurrencySummaries.length > this.queueLimit) {
          this.pendingIdentityCurrencySummaries.shift();
        }
      } else {
        this.track("currency_summary", payload as unknown as Record<string, JsonValue>);
      }
    }
    this.persistCurrencyTotals();
  }

  private flushScheduledCurrencyBuckets(sessionForegroundMs: number): void {
    try {
      const payloads = this.currencyAggregator.drainScheduledIfDue(
        sessionForegroundMs,
        this.currentTotalForegroundMs(),
      );
      this.enqueueCurrencySummaries(payloads);
    } catch { /* Currency flushing must never disrupt session heartbeats. */ }
  }

  private flushCurrencyBuckets(reason: CurrencyFlushReason, force: boolean): void {
    try {
      let adInFlight = false;
      if (reason === "background" && !force && this.adInFlightCheck) {
        try { adInFlight = this.adInFlightCheck(); } catch { adInFlight = false; }
      }
      const payloads = this.currencyAggregator.drainForLifecycle(reason, {
        totalForegroundMs: this.currentTotalForegroundMs(),
        nowMs: this.now(),
        adInFlight,
        force,
      });
      this.enqueueCurrencySummaries(payloads);
      if (force) this.persistCurrencyTotals();
    } catch { /* Currency tail flush must never block or throw into session_end. */ }
  }

  trackCurrency(
    currency: string,
    delta: number,
    source?: CurrencySource | string,
    balanceAfter?: number,
  ): boolean {
    try {
      return this.currencyAggregator.track(
        currency,
        delta,
        source,
        balanceAfter,
        this.currentTotalForegroundMs(),
      );
    } catch {
      return false;
    }
  }

  trackCurrencyGain(
    currency: string,
    amount: number,
    source?: CurrencySource | string,
    balanceAfter?: number,
  ): boolean {
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) return false;
    return this.trackCurrency(currency, amount, source, balanceAfter);
  }

  trackCurrencySpend(
    currency: string,
    amount: number,
    balanceAfter?: number,
  ): boolean {
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) return false;
    return this.trackCurrency(currency, -amount, "gameplay", balanceAfter);
  }

  identify(userId: string, sessionId?: string, userCreatedAt?: string, accountUserId?: string): void {
    const nextUserId = clean(userId);
    const previousUserId = clean(this.userId);
    const userSwitched = Boolean(previousUserId && nextUserId && previousUserId !== nextUserId);
    if (userSwitched) {
      this.flushCurrencyBuckets("identity_switch", true);
      this.persistCurrencyTotals(this.currencyTotalsStorageKey(previousUserId, this.isDebug));
      this.currencyAggregator.resetAll();
      this.currencyTotalsLoadedKey = undefined;
    }
    if (nextUserId) this.userId = nextUserId;
    if (clean(sessionId) && sessionId !== this.sessionId) {
      if (!userSwitched) {
        this.flushCurrencyBuckets("new_session", true);
        this.currencyAggregator.resetSession();
      }
      this.sessionId = sessionId!;
      this.sessionHasEnd = false;
      this.sessionHasSnapshot = false;
      this.sessionCheckpointForegroundMs = 0;
      this.sessionCheckpointWritten = false;
      this.sessionCheckpointEnded = false;
      this.sessionHeartbeatEmitted = false;
      this.sessionHeartbeatLastForegroundMs = 0;
      this.sessionSnapshotSeq = 0;
      this.backgroundEnteredAt = undefined;
      this.sessionStartMs = this.now();
      this.resetSessionDuration(this.sessionStartMs);
      this.resetSessionState(this.sessionStartMs);
    }
    if (clean(userCreatedAt)) this.userCreatedAt = userCreatedAt;
    if (clean(accountUserId)) this.accountUserId = accountUserId;
    if (clean(this.userId)) {
      const pendingEvents = this.pendingIdentityEvents.splice(0);
      for (const event of pendingEvents) this.track(event.eventType, event.payload, event.options);
      const pending = this.pendingIdentityAds.splice(0);
      if (pending.length) {
        try { this.onAdIdentityState?.("released", pending.length); } catch { /* Optional diagnostics. */ }
      }
      for (const event of pending) this.track("ad_view", event.payload, event.options);
      const ends = this.pendingIdentitySessionEnds.splice(0);
      for (const event of ends) {
        const updatedPayload = event.sessionId === this.sessionId && event.payload
          ? { ...event.payload, sessionSeq: this.sessionSeq }
          : event.payload;
        this.enqueueSessionEndSnapshot({ ...event, payload: updatedPayload, userId: this.userId!,
          accountUserId: event.accountUserId ?? this.accountUserId });
      }
      const pendingCurrency = this.pendingIdentityCurrencySummaries.splice(0);
      for (const event of pendingCurrency) {
        this.enqueue({
          ...event,
          contextId: clean(event.contextId) ?? this.contextId ?? "",
          userId: this.userId!,
          accountUserId: event.accountUserId ?? this.accountUserId,
        });
      }
      this.currencyTotalsRestorePromise = this.restorePersistedCurrencyTotals().catch(() => undefined);
    }
  }

  /** @internal */
  setSessionSeq(seq: number): void {
    if (Number.isSafeInteger(seq) && seq >= 1) {
      this.sessionSeq = seq;
    }
  }

  currentSessionSeq(): number {
    return this.sessionSeq;
  }

  /** @internal */
  sessionRotationCount(): number {
    return this.sessionRotations;
  }

  /** @internal Record the first background entry timestamp for idle rotation checks. */
  recordBackgroundEntered(now = this.now()): void {
    if (this.backgroundEnteredAt === undefined) {
      this.backgroundEnteredAt = now;
    }
  }

  /** @internal Rotate to a fresh session on foreground resume after >= idleTimeoutMs in background. */
  rotateSessionIfIdle(idleTimeoutMs: number, now = this.now()): boolean {
    const enteredAt = this.backgroundEnteredAt;
    this.backgroundEnteredAt = undefined;
    if (enteredAt === undefined || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return false;
    const elapsed = now - enteredAt;
    if (elapsed < idleTimeoutMs) return false;
    this.newSession(randomId(), { skipEndIfSnapshot: true });
    return true;
  }

  /** First-install only: unbound events keep their IDs/times while identity settles. */
  async resolveInitialUserId(previousUserId: string, userId: string, userCreatedAt: string): Promise<void> {
    await this.restorePromise;
    if (!clean(previousUserId) || !clean(userId) || previousUserId === userId) return;
    if (this.userId !== previousUserId || this.contextId) throw new Error("Initial identity is already bound");
    const resolve = (event: GameEvent): GameEvent => !clean(event.contextId) && event.userId === previousUserId
      ? { ...event, userId } : event;
    this.queue = this.queue.map(resolve);
    this.retryBatch = this.retryBatch.map(resolve);
    // Milestone keys include their user; only pending keys may be reassigned.
    const milestones = Array.from(this.pendingMilestoneKeys);
    this.pendingMilestoneKeys.clear();
    for (const key of milestones) {
      const parts = JSON.parse(key);
      if (parts[1] === previousUserId) parts[1] = userId;
      this.pendingMilestoneKeys.add(JSON.stringify(parts));
    }
    this.identify(userId, undefined, userCreatedAt, this.accountUserId);
    this.hasPersistedQueue = true;
    await this.persistPendingQueue();
  }

  newSession(sessionId = randomId(), options?: { skipEndIfSnapshot?: boolean }): void {
    sessionId = clean(sessionId) ?? randomId();
    if (sessionId === this.sessionId) return;
    const previousSessionId = this.sessionId;
    this.flushPendingAdOffers(true);
    const endedAt = this.now();
    const userId = clean(this.userId);
    const skipEnd = Boolean(options?.skipEndIfSnapshot && this.sessionHasSnapshot);
    if (userId && !this.sessionHasEnd && !skipEnd) {
      // SDK-owned boundaries bypass gameplay quotas, just like Godot's native
      // session marker. The envelope is captured before switching ownership.
      const durationMs = this.sessionDuration(endedAt);
      const endEvent: GameEvent = {
        eventId: randomId(), contextId: this.contextId ?? "", userId,
        sessionId: previousSessionId, eventType: "session_end", isDebug: this.isDebug,
        timestamp: new Date(endedAt).toISOString(), createdLocalAt: localTimestamp(endedAt),
        accountUserId: this.accountUserId,
        payload: normalizePayload(
          this.mergeSessionEndPayload({ reason: "new_session", sessionDurationMs: durationMs }, endedAt),
          "session_end",
        ),
      };
      this.enqueue(endEvent);
      this.mirrorSyncSessionEnd(endEvent);
    }
    this.flushCurrencyBuckets("new_session", true);
    this.currencyAggregator.resetSession();
    this.persistSessionCheckpoint(true, endedAt);
    this.sessionId = sessionId;
    this.sessionHasEnd = false;
    this.sessionHasSnapshot = false;
    this.sessionCheckpointForegroundMs = 0;
    this.sessionCheckpointWritten = false;
    this.sessionCheckpointEnded = false;
    this.sessionHeartbeatEmitted = false;
    this.sessionHeartbeatLastForegroundMs = 0;
    this.sessionSnapshotSeq = 0;
    this.backgroundEnteredAt = undefined;
    this.sessionRotations += 1;
    this.sessionSeq += 1;
    try { this.onSessionRotated?.(this.userId, this.sessionSeq); } catch { /* Persistence callback cannot block rotation. */ }
    this.ordinaryCounts.delete(`pending:${previousSessionId}`);
    this.adOfferLastSeenAt.clear();
    this.diagnosticKeys.clear();
    this.diagnosticCount = 0;
    this.pendingMilestoneKeys.clear();
    this.contextId = undefined;
    this.eventQuota = undefined;
    this.sessionStartMs = endedAt;
    this.resetSessionDuration(endedAt);
    this.resetSessionState(endedAt);
    this.hasPersistedQueue = true;
    void this.persistPendingQueue().catch(() => undefined);
    if (isBrowserHost(this.platform)) void this.flushUrgent().catch(() => undefined);
    void this.flush().catch(() => undefined);
  }

  currentSessionId(): string {
    return this.sessionId;
  }

  async waitForRestore(): Promise<void> {
    await this.restorePromise;
    await this.currencyTotalsRestorePromise;
  }

  setContextId(contextId: string): void {
    this.bindSessionContext(this.sessionId, contextId);
  }

  bindSessionContext(sessionId: string, contextId: string): void {
    const resolved = clean(contextId);
    if (sessionId === this.sessionId) this.contextId = resolved;
    if (!resolved) return;
    this.mergeCustomCountBucket(`pending:${sessionId}`, `context:${resolved}`);
    this.mergeOrdinaryCountBucket(`pending:${sessionId}`, `context:${resolved}`);
    this.mergePendingAdOfferBucket(`pending:${sessionId}`, `context:${resolved}`);
    const bind = (event: GameEvent) => (
      !clean(event.contextId) && event.sessionId === sessionId
        ? { ...event, contextId: resolved }
        : event
    );
    this.retryBatch = this.retryBatch.map(bind);
    this.queue = this.queue.map(bind);
    this.bindSyncSessionEnds(sessionId, resolved);
    if (sessionId === this.sessionId) {
      if (this.sessionHasEnd || this.hasQueuedSessionEnd(sessionId)) this.persistSessionCheckpoint(true);
      else this.persistSessionCheckpoint(false, this.now(), this.sessionState.hasExplicitState());
    }
    this.rememberBoundMilestones(resolved);
    if (this.hasPersistedQueue) void this.persistPendingQueue().catch(() => undefined);
    if (isBrowserHost(this.platform)) void this.flushUrgent().catch(() => undefined);
    if ([...this.retryBatch, ...this.queue].some((event) => event.sessionId === sessionId && event.eventType === "session_end")) {
      void this.autoFlush().catch(() => undefined);
    }
  }

  isDebugEnabled(): boolean {
    return this.isDebug;
  }

  currentAccountUserId(): string | undefined {
    return this.accountUserId;
  }

  isClosed(): boolean {
    return this.closed;
  }

  setDebug(isDebug: boolean): void {
    const nextDebug = Boolean(isDebug);
    if (nextDebug !== this.isDebug) {
      const previousKey = this.currencyTotalsStorageKey(this.userId, this.isDebug);
      this.flushCurrencyBuckets("debug_switch", true);
      this.persistCurrencyTotals(previousKey);
      this.isDebug = nextDebug;
      this.currencyAggregator.resetAll();
      this.currencyTotalsLoadedKey = undefined;
      this.currencyTotalsRestorePromise = this.restorePersistedCurrencyTotals().catch(() => undefined);
      return;
    }
    this.isDebug = nextDebug;
  }

  setTimezone(timezone?: string): void {
    this.timezone = clean(timezone) ?? defaultTimezone();
  }

  setAssignments(assignments: ExperimentAssignment[]): void {
    this.currentExperiments = {};
    for (const assignment of assignments) {
      this.currentExperiments[assignment.key] = assignment.variant;
    }
  }

  setEventQuota(quota?: EventQuotaConfig): void {
    const limit = Math.floor(Number(quota?.ordinaryEventLimit));
    this.eventQuota = quota?.mode === "enforce" && Number.isSafeInteger(limit) && limit >= 0
      ? {
          ...quota,
          ordinaryEventLimit: limit,
          exemptEventTypes: Array.isArray(quota.exemptEventTypes)
            ? quota.exemptEventTypes.filter((value): value is string => typeof value === "string" && value.length > 0)
            : [],
        }
      : undefined;
  }

  markSessionStarted(): void {
    // An early lifecycle snapshot already exposed this session's clock origin.
    if (isBrowserHost(this.platform) && this.sessionHasSnapshot) return;
    this.sessionStartMs = this.now();
    this.resetSessionDuration(this.sessionStartMs);
  }

  /** Record the current business page name (prefer short, stable Chinese names) and optional player phase for session_end exit analysis. */
  setPage(pageName: string, options?: GameAlgoSetPageOptions): void {
    const now = this.now();
    if (isBrowserHost(this.platform)) this.sampleSessionDuration(now);
    if (this.sessionState.setPage(pageName, this.currentForegroundClock(now), options)) {
      this.markSessionStateDirty(now);
    }
  }

  /** Shallow-merge bounded flat scalar state (string/number/boolean; null deletes) into session_end customState. */
  setSessionState(patch: GameAlgoSessionStatePatch): void {
    if (this.sessionState.setSessionState(patch)) {
      this.markSessionStateDirty(this.now());
    }
  }

  /** Clear specified keys from customState, or all customState keys when omitted. */
  clearSessionState(keys?: readonly string[]): void {
    if (this.sessionState.clearSessionState(keys)) {
      this.markSessionStateDirty(this.now());
    }
  }

  private currentForegroundClock(now: number): number {
    if (isBrowserHost(this.platform)) return this.getForegroundTimeMs();
    return Math.max(0, now - (this.sessionStartMs ?? now));
  }

  private resetSessionState(now: number): void {
    this.sessionState.reset(this.currentForegroundClock(now));
    this.sessionStateDirtyForCheckpoint = false;
    this.sessionStateLastCheckpointAt = 0;
  }

  private mergeSessionEndPayload(base: Record<string, JsonValue>, now: number): Record<string, JsonValue> {
    const state = this.sessionState.snapshot(this.currentForegroundClock(now));
    this.sessionSnapshotSeq += 1;
    return {
      ...(state as Record<string, JsonValue>),
      ...base,
      snapshotSeq: this.sessionSnapshotSeq,
      sessionSeq: this.sessionSeq,
    };
  }

  private markSessionStateDirty(now: number): void {
    this.sessionStateDirtyForCheckpoint = true;
    if (!isBrowserHost(this.platform) || this.timersStopped || this.sessionHasEnd) return;
    if (this.sessionStateLastCheckpointAt === 0 || now - this.sessionStateLastCheckpointAt >= WEB_SESSION_STATE_CHECKPOINT_THROTTLE_MS) {
      this.persistSessionCheckpoint(false, now, true);
    }
  }

  /** Sampled web foreground milliseconds since tracker creation. Pure memory read. */
  getForegroundTimeMs(): number {
    return Math.round(this.sampledForegroundTimeMs);
  }

  /** @internal Read live visibility on every sample; no resume notification is required. */
  setSessionDurationVisibility(visible: () => boolean): void {
    this.sessionDurationVisible = visible;
    this.sessionDurationWasVisible = visible();
  }

  /** @internal Lifecycle callbacks can observe a boundary, but never gate future samples. */
  observeSessionDurationVisibility(): void {
    if (isBrowserHost(this.platform)) this.sampleSessionDuration();
  }

  private resetSessionDuration(now: number): void {
    if (isBrowserHost(this.platform)) this.sampleSessionDuration(now);
    this.sessionForegroundStartMs = this.getForegroundTimeMs();
  }

  private sampleSessionDuration(now = this.now()): void {
    if (!Number.isFinite(now)) return;
    const visible = this.sessionDurationVisible?.() ?? true;
    if (this.sessionDurationWasVisible) {
      // Never catch up a suspended WebView. Short tails are captured at an
      // explicit boundary, while each observation contributes at most 1s.
      this.sampledForegroundTimeMs += Math.min(1000, Math.max(0, now - this.sessionDurationSampleAt));
    }
    this.sessionDurationWasVisible = visible;
    this.sessionDurationSampleAt = now;
    if (visible && isBrowserHost(this.platform)) this.updateSessionCheckpointAndHeartbeat(now);
  }

  private updateSessionCheckpointAndHeartbeat(now: number): void {
    if (this.timersStopped || this.sessionHasEnd) return;
    const userId = clean(this.userId);
    const contextId = clean(this.contextId);
    if (!userId || !contextId) return;
    const durationMs = Math.max(0, this.getForegroundTimeMs() - this.sessionForegroundStartMs);
    if (this.sessionStateDirtyForCheckpoint
      && (this.sessionStateLastCheckpointAt === 0 || now - this.sessionStateLastCheckpointAt >= WEB_SESSION_STATE_CHECKPOINT_THROTTLE_MS)) {
      this.persistSessionCheckpoint(false, now, true);
    }
    if (durationMs < WEB_SESSION_CHECKPOINT_MIN_MS) return;

    this.flushScheduledCurrencyBuckets(durationMs);

    if (this.sessionHeartbeatEnabled) {
      const due = (!this.sessionHeartbeatEmitted && durationMs >= WEB_SESSION_HEARTBEAT_INITIAL_MS)
        || (this.sessionHeartbeatEmitted && durationMs - this.sessionHeartbeatLastForegroundMs >= WEB_SESSION_HEARTBEAT_INTERVAL_MS);
      if (due) {
        const heartbeat: GameEvent = {
          eventId: randomId(),
          contextId,
          userId,
          sessionId: this.sessionId,
          eventType: "session_end",
          isDebug: this.isDebug,
          timestamp: new Date(now).toISOString(),
          createdLocalAt: localTimestamp(now),
          accountUserId: this.accountUserId,
          payload: normalizePayload(
            this.mergeSessionEndPayload({ reason: "heartbeat", sessionDurationMs: durationMs }, now),
            "session_end",
          ),
        };
        this.enqueue(heartbeat, true);
        this.mirrorSyncSessionEnd(heartbeat);
        this.sessionHeartbeatEmitted = true;
        this.sessionHeartbeatLastForegroundMs = durationMs;
        this.persistSessionCheckpoint(true, now);
        return;
      }
    }

    if (!this.sessionCheckpointWritten
      || durationMs - this.sessionCheckpointForegroundMs >= WEB_SESSION_CHECKPOINT_INTERVAL_MS) {
      this.persistSessionCheckpoint(false, now);
    }
  }

  private sessionDuration(now: number): number {
    if (!isBrowserHost(this.platform)) return Math.max(0, now - (this.sessionStartMs ?? now));
    this.sampleSessionDuration(now);
    return this.getForegroundTimeMs() - this.sessionForegroundStartMs;
  }

  track(eventType: string, payload: JsonValue = {}, options: TrackEventOptions = {}): boolean {
    const userId = clean(options.userId ?? this.userId);
    if (!userId) {
      if (!isBrowserHost(this.platform) || options.userId !== undefined) return false;
      const timestamp = options.timestamp ?? new Date(this.now()).toISOString();
      const bufferedOptions: TrackEventOptions = {
        ...options,
        sessionId: clean(options.sessionId) ?? this.sessionId,
        isDebug: options.isDebug ?? this.isDebug,
        timestamp,
        createdLocalAt: options.createdLocalAt ?? localTimestamp(Date.parse(timestamp)),
      };
      if (eventType === "ad_view") {
        this.pendingIdentityAds.push({
          payload: normalizePayload(payload),
          options: bufferedOptions,
        });
        if (this.pendingIdentityAds.length > this.queueLimit) this.pendingIdentityAds.shift();
        try { this.onAdIdentityState?.("buffered", this.pendingIdentityAds.length); } catch { /* Optional diagnostics. */ }
        return true;
      }
      this.pendingIdentityEvents.push({
        eventType,
        payload: normalizePayload(payload, eventType),
        options: bufferedOptions,
      });
      if (this.pendingIdentityEvents.length > this.queueLimit) this.pendingIdentityEvents.shift();
      return true;
    }
    const resolvedSessionId = clean(options.sessionId) ?? this.sessionId;
    const contextId = clean(options.contextId ?? (resolvedSessionId === this.sessionId ? this.contextId : undefined));

    const eventTimeMs = options.timestamp ? Date.parse(options.timestamp) : this.now();
    const resolvedIsDebug = options.isDebug ?? this.isDebug;
    const normalizedPayload = normalizePayload(payload, eventType);
    const milestone = eventType === "milestone"
      ? this.prepareMilestone(userId, contextId, resolvedIsDebug, normalizedPayload, eventTimeMs)
      : undefined;
    if (milestone?.duplicate) return false;
    if (!this.consumeOrdinaryEventQuota(eventType, contextId, resolvedSessionId, false)) return false;
    if (!this.consumeCustomEventQuota(eventType, contextId, resolvedSessionId)) return false;
    this.consumeOrdinaryEventQuota(eventType, contextId, resolvedSessionId, true);

    const trackedEvent: GameEvent = {
      eventId: randomId(),
      contextId: contextId ?? "",
      userId,
      sessionId: resolvedSessionId,
      eventType,
      isDebug: resolvedIsDebug,
      timestamp: options.timestamp ?? new Date(this.now()).toISOString(),
      createdLocalAt: options.createdLocalAt ?? localTimestamp(options.timestamp ? Date.parse(options.timestamp) : this.now()),
      accountUserId: this.accountUserId,
      payload: normalizedPayload,
    };
    this.enqueue(trackedEvent);
    if (resolvedSessionId === this.sessionId) {
      this.sessionState.recordStandardEvent(eventType, normalizedPayload);
    }
    if (eventType === "session_end" && resolvedSessionId === this.sessionId) {
      this.mirrorSyncSessionEnd(trackedEvent);
      this.sessionHeartbeatEmitted = true;
      this.sessionHeartbeatLastForegroundMs = Math.max(0, this.getForegroundTimeMs() - this.sessionForegroundStartMs);
      this.persistSessionCheckpoint(true);
    }
    if (milestone?.key) this.rememberMilestone(milestone.key, milestone.durable);
    if (isBrowserHost(this.platform) && (eventType === "ad_view" || eventType === "ad_fail")) {
      void this.flushUrgent().then(() => this.autoFlush()).catch(() => undefined);
    } else if (isBrowserHost(this.platform) && eventType === "session_end") {
      void this.flushUrgent().catch(() => undefined);
    }
    return true;
  }

  private prepareMilestone(
    userId: string,
    contextId: string | undefined,
    isDebug: boolean,
    payload: EventPayload,
    eventTimeMs: number,
  ): { duplicate: boolean; key?: string; durable: boolean } {
    const registeredAtMs = this.userCreatedAt ? Date.parse(this.userCreatedAt) : Number.NaN;
    delete payload.elapsedSinceRegistrationMs;
    if (Number.isFinite(eventTimeMs) && Number.isFinite(registeredAtMs)) {
      payload.elapsedSinceRegistrationMs = Math.max(0, Math.floor(eventTimeMs - registeredAtMs));
    }

    const milestoneType = clean(typeof payload.milestoneType === "string" ? payload.milestoneType : undefined);
    const milestonePoint = clean(typeof payload.milestonePoint === "string" ? payload.milestonePoint : undefined);
    if (!milestoneType || !milestonePoint) return { duplicate: false, durable: false };

    const key = JSON.stringify([
      isDebug ? "debug" : "live",
      userId,
      milestoneType,
      milestonePoint,
    ]);
    const durable = Boolean(contextId);
    const keys = durable ? this.reachedMilestoneKeys : this.pendingMilestoneKeys;
    return { duplicate: keys.has(key), key, durable };
  }

  private rememberMilestone(key: string, durable: boolean): void {
    if (!durable) {
      this.pendingMilestoneKeys.add(key);
      return;
    }
    if (this.reachedMilestoneKeys.has(key)) return;
    this.reachedMilestoneKeys.add(key);
    void this.persistReachedMilestones();
  }

  private rememberBoundMilestones(contextId: string): void {
    let changed = false;
    for (const event of [...this.retryBatch, ...this.queue]) {
      if (event.contextId !== contextId || event.eventType !== "milestone") continue;
      const milestoneType = clean(typeof event.payload?.milestoneType === "string" ? event.payload.milestoneType : undefined);
      const milestonePoint = clean(typeof event.payload?.milestonePoint === "string" ? event.payload.milestonePoint : undefined);
      if (!milestoneType || !milestonePoint) continue;
      const key = JSON.stringify([
        event.isDebug ? "debug" : "live",
        event.userId,
        milestoneType,
        milestonePoint,
      ]);
      if (!this.reachedMilestoneKeys.has(key)) {
        this.reachedMilestoneKeys.add(key);
        changed = true;
      }
    }
    if (changed) void this.persistReachedMilestones();
  }

  private consumeCustomEventQuota(eventType: string, contextId: string | undefined, sessionId: string): boolean {
    if (STANDARD_EVENT_TYPES.has(eventType)) return true;
    const bucketKey = contextId ? `context:${contextId}` : `pending:${sessionId}`;
    const bucket = this.customCounts.get(bucketKey) ?? { total: 0, byType: new Map<string, number>() };
    const current = bucket.byType.get(eventType) ?? 0;
    let scope: string | undefined;
    let limit = 0;
    if (!bucket.byType.has(eventType) && bucket.byType.size >= 100) {
      scope = "distinct_event_types";
      limit = 100;
    } else if (current >= 1000) {
      scope = "context_event_type";
      limit = 1000;
    } else if (bucket.total >= 5000) {
      scope = "context_total";
      limit = 5000;
    }
    if (scope) {
      const observed = scope === "context_total"
        ? bucket.total + 1
        : scope === "distinct_event_types"
          ? bucket.byType.size + 1
          : current + 1;
      this.reportQuotaDiagnostic(eventType, sessionId, contextId, scope, limit, observed);
      return false;
    }
    bucket.total += 1;
    bucket.byType.set(eventType, current + 1);
    this.customCounts.set(bucketKey, bucket);
    pruneMapLimit(this.customCounts, 64);
    return true;
  }

  private mergeCustomCountBucket(from: string, to: string): void {
    const pending = this.customCounts.get(from);
    if (!pending) return;
    const target = this.customCounts.get(to) ?? { total: 0, byType: new Map<string, number>() };
    target.total += pending.total;
    for (const [eventType, count] of pending.byType) target.byType.set(eventType, (target.byType.get(eventType) ?? 0) + count);
    this.customCounts.set(to, target);
    this.customCounts.delete(from);
    pruneMapLimit(this.customCounts, 64);
  }

  private consumeOrdinaryEventQuota(
    eventType: string,
    contextId: string | undefined,
    sessionId: string,
    consume: boolean,
  ): boolean {
    const quota = this.eventQuota;
    const exempt = eventType === "purchase"
      || eventType === "ad_view"
      || quota?.exemptEventTypes.includes(eventType);
    if (exempt) return true;
    const bucketKey = contextId ? `context:${contextId}` : `pending:${sessionId}`;
    const current = this.ordinaryCounts.get(bucketKey) ?? 0;
    if (quota && current >= quota.ordinaryEventLimit) {
      this.reportContextQuotaDiagnostic(eventType, sessionId, contextId, quota, current + 1);
      return false;
    }
    if (consume) {
      this.ordinaryCounts.set(bucketKey, current + 1);
      pruneMapLimit(this.ordinaryCounts, 64);
    }
    return true;
  }

  private mergeOrdinaryCountBucket(from: string, to: string): void {
    const pending = this.ordinaryCounts.get(from);
    if (pending === undefined) return;
    this.ordinaryCounts.set(to, (this.ordinaryCounts.get(to) ?? 0) + pending);
    this.ordinaryCounts.delete(from);
    pruneMapLimit(this.ordinaryCounts, 64);
  }

  private reportContextQuotaDiagnostic(
    eventType: string,
    sessionId: string,
    contextId: string | undefined,
    quota: EventQuotaConfig,
    observed: number,
  ): void {
    const key = `${contextId ?? `pending:${sessionId}`}\u0000context_event_quota`;
    if (!this.reportDiagnostic || this.diagnosticKeys.has(key) || this.diagnosticCount >= 10) return;
    this.diagnosticKeys.add(key);
    this.diagnosticCount += 1;
    const createdAt = new Date(this.now()).toISOString();
    const safeEventType = eventType.replace(/[;\r\n]/g, "_").slice(0, 96);
    void this.reportDiagnostic({
      diagnosticId: randomId(),
      userId: this.userId,
      sessionId,
      contextId,
      platform: this.platform,
      sdkVersion: this.sdkVersion,
      appVersion: this.appVersion,
      stage: "event_guard",
      status: "degraded",
      reasonCode: "context_event_quota_exceeded",
      reasonDetail: `eventType=${safeEventType};scope=context_total;limit=${quota.ordinaryEventLimit};observed=${observed};policyVersion=${quota.policyVersion};quotaDate=${quota.quotaDate};dropped=1`,
      createdAt,
      createdLocalAt: localTimestamp(this.now()),
      isDebug: this.isDebug,
    }).catch(() => undefined);
  }

  private reportQuotaDiagnostic(eventType: string, sessionId: string, contextId: string | undefined, scope: string, limit: number, observed: number): void {
    const key = `${sessionId}\u0000${eventType}\u0000${scope}`;
    if (!this.reportDiagnostic || this.diagnosticKeys.has(key) || this.diagnosticCount >= 10) return;
    this.diagnosticKeys.add(key);
    this.diagnosticCount += 1;
    const createdAt = new Date(this.now()).toISOString();
    const safeEventType = eventType.replace(/[;\r\n]/g, "_").slice(0, 96);
    void this.reportDiagnostic({
      diagnosticId: randomId(),
      userId: this.userId,
      sessionId,
      contextId,
      platform: this.platform,
      sdkVersion: this.sdkVersion,
      appVersion: this.appVersion,
      stage: "event_guard",
      status: "degraded",
      reasonCode: "custom_event_quota_exceeded",
      reasonDetail: `eventType=${safeEventType};scope=${scope};limit=${limit};observed=${observed};dropped=1`,
      createdAt,
      createdLocalAt: localTimestamp(this.now()),
      isDebug: this.isDebug,
    }).catch(() => undefined);
  }

  trackEvent(type: string, payload: JsonValue = {}, options: TrackEventOptions = {}): boolean {
    return this.track(type.startsWith("_") ? type : `_${type}`, payload, options);
  }

  trackSessionEnd(payload: JsonValue = {}): boolean {
    if (!clean(this.userId)) return false;
    const now = this.now();
    const durationMs = this.sessionStartMs !== undefined ? this.sessionDuration(now) : undefined;
    const merged = this.mergeSessionEndPayload(objectPayload(payload), now);
    if (durationMs !== undefined) {
      merged.sessionDurationMs = durationMs;
    }
    const tracked = this.track("session_end", merged);
    this.flushCurrencyBuckets("session_end", true);
    return tracked;
  }

  /** SDK lifecycle snapshot: retain the live session and bypass gameplay quotas. */
  trackSessionEndSnapshot(payload: JsonValue = {}): boolean {
    const userId = clean(this.userId);
    if (!userId && !isBrowserHost(this.platform)) return false;
    const occurredAt = this.now();
    const durationMs = this.sessionDuration(occurredAt);
    const merged = this.mergeSessionEndPayload(objectPayload(payload), occurredAt);
    merged.sessionDurationMs = durationMs;
    this.sessionHasSnapshot = true;
    const event = {
      eventId: randomId(), contextId: this.contextId ?? "",
      sessionId: this.sessionId, eventType: "session_end", isDebug: this.isDebug,
      timestamp: new Date(occurredAt).toISOString(), createdLocalAt: localTimestamp(occurredAt),
      accountUserId: this.accountUserId, payload: normalizePayload(merged, "session_end"),
    };
    if (!userId) {
      this.pendingIdentitySessionEnds.push(event);
      if (this.pendingIdentitySessionEnds.length > this.queueLimit) this.pendingIdentitySessionEnds.shift();
    } else this.enqueueSessionEndSnapshot({ ...event, userId });
    this.flushCurrencyBuckets("background", false);
    return true;
  }

  private enqueueSessionEndSnapshot(event: GameEvent): void {
    this.hasPersistedQueue = true;
    this.enqueue(event, true);
    this.mirrorSyncSessionEnd(event);
    if (event.sessionId === this.sessionId) {
      this.sessionHeartbeatEmitted = true;
      this.sessionHeartbeatLastForegroundMs = Math.max(0, this.getForegroundTimeMs() - this.sessionForegroundStartMs);
      this.persistSessionCheckpoint(true);
    }
    if (!this.persistOnEnqueue) void this.persistPendingQueue().catch(() => undefined);
    if (isBrowserHost(this.platform)) void this.flushUrgent().catch(() => undefined);
  }

  trackLevelStart(payload: JsonValue = {}): boolean {
    return this.track("level_start", payload);
  }

  trackLevelEnd(payload: JsonValue = {}): boolean {
    return this.track("level_end", payload);
  }

  trackMilestone(milestoneType: string, milestonePoint: string, payload: JsonValue = {}): boolean {
    const merged = objectPayload(payload);
    merged.milestoneType = milestoneType;
    merged.milestonePoint = milestonePoint;
    return this.track("milestone", merged);
  }

  private applyAdPlacementFields(
    merged: Record<string, JsonValue>,
    adPlacementId: string,
    fallbackAdType?: string,
  ): void {
    const validId = typeof adPlacementId === "string" && adPlacementId.length === 36 && /^gap_[a-f0-9]{32}$/.test(adPlacementId);
    if (validId) {
      delete merged.placement;
      delete merged.adType;
      delete merged.currency;
      merged.adPlacementId = adPlacementId;
      return;
    }
    const rawId = typeof adPlacementId === "string" ? adPlacementId.trim().slice(0, 128) : "";
    delete merged.adPlacementId;
    merged.adPlacementUnregistered = true;
    if (rawId) merged.invalidAdPlacementId = rawId;
    if (typeof merged.placement !== "string" || !merged.placement.trim()) {
      merged.placement = rawId || "未登记广告位";
    }
    if (typeof merged.adType !== "string" || !merged.adType.trim()) {
      merged.adType = fallbackAdType ?? "unknown";
    }
  }

  private adOfferPlacementKey(adPlacementId: string, payload: Record<string, JsonValue>): string {
    if (typeof adPlacementId === "string" && adPlacementId.length === 36 && /^gap_[a-f0-9]{32}$/.test(adPlacementId)) {
      return adPlacementId;
    }
    const rawId = typeof adPlacementId === "string" ? adPlacementId.trim().slice(0, 128) : "";
    if (rawId) return `fallback:${rawId}`;
    const placement = typeof payload.placement === "string" ? payload.placement.trim() : "";
    return `fallback:${placement || "未登记广告位"}`;
  }

  private mergePendingAdOfferBucket(fromPrefix: string, toPrefix: string): void {
    if (!fromPrefix || !toPrefix || fromPrefix === toPrefix) return;
    const prefix = `${fromPrefix}\u0000`;
    for (const [key, entry] of Array.from(this.pendingAdOffers.entries())) {
      if (!key.startsWith(prefix)) continue;
      this.pendingAdOffers.delete(key);
      const nextKey = `${toPrefix}\u0000${key.slice(prefix.length)}`;
      const existing = this.pendingAdOffers.get(nextKey);
      if (existing) {
        existing.count = Math.min(MAX_AD_OFFER_COUNT, existing.count + entry.count);
        existing.firstAtMs = Math.min(existing.firstAtMs, entry.firstAtMs);
      } else {
        this.pendingAdOffers.set(nextKey, entry);
      }
    }
  }

  flushPendingAdOffers(force = true): void {
    if (this.pendingAdOffers.size === 0) return;
    const now = this.now();
    const due: Array<{ payload: Record<string, JsonValue>; count: number; firstAtMs: number }> = [];
    for (const [key, entry] of Array.from(this.pendingAdOffers.entries())) {
      if (force || now < entry.firstAtMs || now - entry.firstAtMs >= AD_OFFER_AGGREGATE_WINDOW_MS) {
        this.pendingAdOffers.delete(key);
        due.push(entry);
      }
    }
    for (const entry of due) {
      this.track("ad_offer", { ...entry.payload, offerCount: entry.count });
    }
  }

  /** Record a visible, currently triggerable ad placement entry with 1s debounce and per-flush aggregation. */
  trackAdOffer(adPlacementId: string, payload: JsonValue = {}): boolean {
    const merged = objectPayload(payload);
    let increment = 1;
    if (Object.hasOwn(merged, "offerCount") && merged.offerCount !== undefined) {
      const raw = merged.offerCount;
      if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1 || raw > MAX_AD_OFFER_COUNT) {
        return false;
      }
      increment = raw;
      delete merged.offerCount;
    }
    const placementKey = this.adOfferPlacementKey(adPlacementId, merged);
    const now = this.now();
    const lastSeen = this.adOfferLastSeenAt.get(placementKey);
    if (lastSeen !== undefined && now >= lastSeen && now - lastSeen < AD_OFFER_DEBOUNCE_MS) {
      return true;
    }
    this.adOfferLastSeenAt.set(placementKey, now);
    pruneMapLimit(this.adOfferLastSeenAt, 256);

    const contextPrefix = clean(this.contextId) ? `context:${clean(this.contextId)}` : `pending:${this.sessionId}`;
    const bucketKey = `${contextPrefix}\u0000${placementKey}`;
    const existing = this.pendingAdOffers.get(bucketKey);
    if (existing) {
      if (existing.count + increment > MAX_AD_OFFER_COUNT) {
        this.pendingAdOffers.delete(bucketKey);
        this.track("ad_offer", { ...existing.payload, offerCount: existing.count });
      } else {
        existing.count += increment;
        this.startTimer();
        return true;
      }
    }
    if (this.pendingAdOffers.size >= MAX_PENDING_AD_OFFERS) {
      return false;
    }
    this.applyAdPlacementFields(merged, adPlacementId);
    this.pendingAdOffers.set(bucketKey, { payload: merged, count: increment, firstAtMs: now });
    this.startTimer();
    return true;
  }

  flushPendingAdOfferForPlacement(adPlacementId: string, payload: Record<string, JsonValue> = {}): void {
    if (this.pendingAdOffers.size === 0) return;
    const placementKey = this.adOfferPlacementKey(adPlacementId, payload);
    const contextPrefix = clean(this.contextId) ? `context:${clean(this.contextId)}` : `pending:${this.sessionId}`;
    const bucketKey = `${contextPrefix}\u0000${placementKey}`;
    const entry = this.pendingAdOffers.get(bucketKey);
    if (!entry) return;
    this.pendingAdOffers.delete(bucketKey);
    this.track("ad_offer", { ...entry.payload, offerCount: entry.count });
  }

  /** Track a final pre-exposure ad playback failure. */
  trackAdFail(adPlacementId: string, reason = "unknown", payload: JsonValue = {}): boolean {
    const merged = objectPayload(payload);
    this.flushPendingAdOfferForPlacement(adPlacementId, merged);
    this.applyAdPlacementFields(merged, adPlacementId, "reward");
    merged.reason = clean(reason) ?? "unknown";
    if (typeof merged.errorMessage === "string") {
      const trimmed = merged.errorMessage.trim();
      if (trimmed) merged.errorMessage = trimmed.slice(0, MAX_AD_FAIL_ERROR_MESSAGE_LENGTH);
      else delete merged.errorMessage;
    }
    return this.track("ad_fail", merged);
  }

  /** Track a registered placement; static fields are resolved by the server. */
  trackAdPlacement(adPlacementId: string, revenue: number, payload?: JsonValue): boolean;
  trackAdPlacement(adPlacementId: string, revenue: number, network?: string, payload?: JsonValue): boolean;
  trackAdPlacement(
    adPlacementId: string,
    revenue: number,
    networkOrPayload?: string | JsonValue,
    payload: JsonValue = {},
  ): boolean {
    if (!Number.isFinite(revenue)) return false;
    const network = typeof networkOrPayload === "string" ? networkOrPayload : undefined;
    const merged = objectPayload(typeof networkOrPayload === "string" ? payload : (networkOrPayload ?? payload));
    this.flushPendingAdOfferForPlacement(adPlacementId, merged);
    this.applyAdPlacementFields(merged, adPlacementId);
    merged.revenue = revenue;
    if (network) merged.network = network;
    return this.track("ad_view", merged);
  }

  trackPurchase(productId?: string, revenue?: number, currency?: string, payload: JsonValue = {}): boolean {
    const merged = objectPayload(payload);
    if (productId) merged.productId = productId;
    if (revenue !== undefined) merged.revenue = revenue;
    if (currency) merged.currency = currency;
    return this.track("purchase", merged);
  }

  flush(): Promise<EventBatchResponse[]> {
    this.flushPendingAdOffers(true);
    return this.startDrain();
  }

  private autoFlush(): Promise<EventBatchResponse[]> {
    this.flushPendingAdOffers(false);
    if (this.retryBatch.length === 0 && this.queue.length === 0) return Promise.resolve([]);
    return this.startDrain();
  }

  private startDrain(): Promise<EventBatchResponse[]> {
    if (this.activeFlush) return this.activeFlush;
    const operation = this.drain();
    this.activeFlush = operation;
    void operation.finally(() => {
      if (this.activeFlush === operation) this.activeFlush = undefined;
    }).catch(() => undefined);
    return operation;
  }

  private async drain(): Promise<EventBatchResponse[]> {
    await this.restorePromise;
    await this.milestonePersistPromise;
    await this.queuePersistPromise;
    if (this.queueRestorePending) await this.persistPendingQueue().catch(() => undefined);

    const responses: EventBatchResponse[] = [];
    while (this.retryBatch.length > 0 || this.queue.length > 0) {
      const pending = [...this.retryBatch, ...this.queue];
      const available = pending.filter((event) => !this.urgentEventIds.has(event.eventId!) && clean(event.contextId));
      const availableIds = new Set(available.map((event) => event.eventId));
      const held = pending.filter((event) => !availableIds.has(event.eventId));
      if (available.length === 0) return responses;
      const uploadBatch = eventBatchWithinBudget(available, this.maxBatchSize, this.maxBatchBytes);
      this.retryBatch = [];
      this.queue = [...held, ...available.slice(uploadBatch.length)];
      this.inflightBatch = uploadBatch;

      try {
        responses.push(await this.uploadEvents(uploadBatch));
        this.inflightBatch = [];
        this.consecutiveFailures = 0;
        this.nextAutoFlushAt = 0;
        this.removeSyncSessionEnds(new Set(uploadBatch.map((event) => event.eventId!)));
        // A storage failure after a successful HTTP ACK must not turn that
        // response into a transport failure or requeue the acknowledged batch.
        if (this.hasPersistedQueue) await this.persistPendingQueue().catch(() => undefined);
      } catch (error) {
        this.inflightBatch = [];
        if (isPermanentBatchError(error)) {
          // Terminal 4xx payload rejection: drop the poison-pill batch so later
          // valid events are not permanently head-of-line blocked across restarts.
          this.removeSyncSessionEnds(new Set(uploadBatch.map((event) => event.eventId!)));
          if (this.hasPersistedQueue) await this.persistPendingQueue().catch(() => undefined);
          throw error;
        }
        this.retryBatch = [...uploadBatch, ...this.retryBatch];
        this.enforceQueueLimit();
        this.consecutiveFailures += 1;
        this.nextAutoFlushAt = this.now() + computeRetryDelayMs(error, this.consecutiveFailures);
        if (this.hasPersistedQueue || this.consecutiveFailures >= 3) {
          this.hasPersistedQueue = true;
          try {
            await this.persistPendingQueue();
          } catch {
            // Preserve the transport error; persistence is a recovery aid.
          }
        }
        throw error;
      }
    }
    await this.queuePersistPromise;
    if (this.hasPersistedQueue && this.retryBatch.length === 0 && this.queue.length === 0) {
      await this.clearPersistedQueue().catch(() => undefined);
    }
    return responses;
  }

  /** H5 critical events start uploading without waiting for browser storage or
   * an ordinary batch. Each event stays queued until the HTTP request succeeds.
   * Separate lanes keep a pending ad request from blocking session_end, while
   * keeping ad_offer/ad_fail/ad_view ordered together in one urgent ad batch. */
  async flushUrgent(): Promise<EventBatchResponse[]> {
    const lanes = ["session_end", "ad"].map((lane) => {
      const active = this.urgentFlushes.get(lane);
      if (active) return active;
      if (!this.urgentCandidates(lane).length) return Promise.resolve([]);
      const operation = this.drainUrgent(lane);
      this.urgentFlushes.set(lane, operation);
      return operation;
    });
    return (await Promise.all(lanes)).flat();
  }

  private urgentCandidates(lane: string): GameEvent[] {
    const matchesLane = lane === "ad"
      ? (eventType: string) => eventType === "ad_view" || eventType === "ad_offer" || eventType === "ad_fail"
      : (eventType: string) => eventType === lane;
    return [...this.retryBatch, ...this.queue].filter((event) =>
      matchesLane(event.eventType) && !this.urgentEventIds.has(event.eventId!)
      && (clean(event.contextId) || (event.sessionId === this.sessionId && clean(this.contextId)))
    );
  }

  private async drainUrgent(lane: string): Promise<EventBatchResponse[]> {
    const responses: EventBatchResponse[] = [];
    try {
      if (!this.restored) await this.restorePromise;
      while (true) {
        const candidates = this.urgentCandidates(lane);
        if (candidates.length === 0) return responses;
        const batch = eventBatchWithinBudget(candidates, this.maxBatchSize, this.maxBatchBytes);
        const ids = new Set(batch.map((event) => event.eventId!));
        for (const id of ids) this.urgentEventIds.add(id);
        const uploadBatch = batch.map((event) => clean(event.contextId)
          ? event : { ...event, contextId: this.contextId! });
        try {
          responses.push(await this.uploadEvents(uploadBatch));
          this.retryBatch = this.retryBatch.filter((event) => !ids.has(event.eventId!));
          this.queue = this.queue.filter((event) => !ids.has(event.eventId!));
          this.removeSyncSessionEnds(ids);
          // Serialize cleanup behind enqueue writes, but do not delay the next
          // critical request on an IndexedDB transaction or a paused callback.
          if (this.hasPersistedQueue) void this.persistPendingQueue().catch(() => undefined);
        } catch (error) {
          if (isPermanentBatchError(error)) {
            this.retryBatch = this.retryBatch.filter((event) => !ids.has(event.eventId!));
            this.queue = this.queue.filter((event) => !ids.has(event.eventId!));
            this.removeSyncSessionEnds(ids);
            if (this.hasPersistedQueue) void this.persistPendingQueue().catch(() => undefined);
            throw error;
          }
          // Queue overflow or a session transition may have removed an
          // unacknowledged row while the request was in flight.
          const pendingIds = new Set([...this.retryBatch, ...this.queue, ...this.inflightBatch].map((event) => event.eventId));
          this.retryBatch = [...uploadBatch.filter((event) => !pendingIds.has(event.eventId)), ...this.retryBatch];
          this.enforceQueueLimit();
          if (this.hasPersistedQueue) void this.persistPendingQueue().catch(() => undefined);
          throw error;
        } finally {
          for (const id of ids) this.urgentEventIds.delete(id);
        }
      }
    } finally {
      this.urgentFlushes.delete(lane);
    }
  }

  close(): void {
    this.closed = true;
    try { this.onClose?.(); } catch { /* Cleanup callback cannot block close. */ }
    this.flushCurrencyBuckets("close", true);
    this.flushPendingAdOffers(true);
    this.adOfferLastSeenAt.clear();
    this.timersStopped = true;
    if (this.sessionDurationTimer) {
      clearInterval(this.sessionDurationTimer);
      this.sessionDurationTimer = undefined;
    }
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = undefined;
    }
  }

  private enqueue(event: GameEvent, sessionEndSnapshot = false): void {
    this.queue.push(event);
    if (!sessionEndSnapshot && event.eventType === "session_end" && event.sessionId === this.sessionId) this.sessionHasEnd = true;
    this.enforceQueueLimit();
    if (this.persistOnEnqueue) {
      this.hasPersistedQueue = true;
      void this.persistPendingQueue().catch(() => undefined);
    }
    this.startTimer();
    if (this.queue.length >= this.maxBatchSize && this.now() >= this.nextAutoFlushAt) {
      void this.autoFlush().catch(() => undefined);
    }
  }

  private enforceQueueLimit(): void {
    const overflow = this.retryBatch.length + this.queue.length - this.queueLimit;
    if (overflow <= 0) return;
    if (this.queue.length >= overflow) {
      this.queue.splice(0, overflow);
      return;
    }
    const remainingOverflow = overflow - this.queue.length;
    this.queue = [];
    this.retryBatch.splice(0, remainingOverflow);
  }

  private startTimer(): void {
    if (this.timersStopped || this.flushTimer || this.flushIntervalMs <= 0) return;
    this.flushTimer = setInterval(() => {
      if (this.now() < this.nextAutoFlushAt) return;
      void this.autoFlush().catch(() => undefined);
    }, this.flushIntervalMs);
    this.flushTimer.unref?.();
  }

  private async restorePersistedQueue(): Promise<void> {
    if (!this.storage || !this.persistenceKey) return;
    // A transient root read failure must not clear or overwrite durable data.
    const durable = this.storage as GameAlgoStorage & { getItemDurably?: GameAlgoStorage["getItem"] };
    let raw: string | undefined | null;
    try {
      raw = await (durable.getItemDurably ?? durable.getItem).call(durable, this.persistenceKey);
    } catch {
      // Keep the unread queue untouched. New events can still upload from
      // memory; a later persistence attempt retries restoration first.
      this.queueRestorePending = true;
      this.hasPersistedQueue = true;
      return;
    }
    this.queueRestorePending = false;
    if (!raw) return;
    if (this.incrementalQueue) {
      let restored: GameEvent[];
      try { restored = await this.incrementalQueue.load(raw); }
      catch {
        this.incrementalQueue.reset();
        await this.storage.removeItem?.(this.persistenceKey);
        return;
      }
      const existingIds = new Set([...this.retryBatch, ...this.inflightBatch, ...this.queue].map(event => event.eventId));
      this.retryBatch = [...restored.filter(event => !existingIds.has(event.eventId)), ...this.retryBatch];
      this.hasPersistedQueue = restored.length > 0;
      if (restored.length > 0) this.startTimer();
      return;
    }
    try {
      if (raw.includes('"format":"gamealgo-event-chunks-v2"')) {
        this.incrementalQueue = new IncrementalEventQueue(this.storage, this.persistenceKey);
        const restored = await this.incrementalQueue.load(raw);
        const existingIds = new Set([...this.retryBatch, ...this.inflightBatch, ...this.queue].map(event => event.eventId));
        this.retryBatch = [...restored.filter(event => !existingIds.has(event.eventId)), ...this.retryBatch];
        this.hasPersistedQueue = restored.length > 0;
        if (restored.length > 0) this.startTimer();
        return;
      }
      const restored = raw
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line) as GameEvent)
        .filter((event) => clean(event.eventId) && clean(event.userId) && clean(event.sessionId) && clean(event.eventType));
      const existingIds = new Set([...this.retryBatch, ...this.inflightBatch, ...this.queue].map((event) => event.eventId));
      this.retryBatch = [...restored.filter((event) => !existingIds.has(event.eventId)), ...this.retryBatch];
      this.hasPersistedQueue = restored.length > 0;
      if (restored.length > 0) this.startTimer();
    } catch {
      await this.storage.removeItem?.(this.persistenceKey);
    }
  }

  private syncStorage(): SyncBackupStorage | undefined {
    return this.storage as SyncBackupStorage | undefined;
  }

  private hasQueuedSessionEnd(sessionId: string): boolean {
    return [...this.retryBatch, ...this.inflightBatch, ...this.queue].some(
      (event) => event.eventType === "session_end" && event.sessionId === sessionId,
    );
  }

  private readSyncSessionEnds(): GameEvent[] {
    const sync = this.syncStorage();
    if (!this.syncSessionEndKey || !sync?.getSyncItem) return [];
    const raw = sync.getSyncItem(this.syncSessionEndKey);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (event): event is GameEvent => Boolean(
          event && typeof event === "object"
          && clean(event.eventId) && clean(event.userId) && clean(event.sessionId)
          && event.eventType === "session_end",
        ),
      );
    } catch {
      sync.removeSyncItem?.(this.syncSessionEndKey);
      return [];
    }
  }

  private writeSyncSessionEnds(events: GameEvent[]): void {
    const sync = this.syncStorage();
    if (!this.syncSessionEndKey || !sync?.setSyncItem) return;
    if (events.length === 0) {
      sync.removeSyncItem?.(this.syncSessionEndKey);
      return;
    }
    const bounded = events.slice(-MAX_SYNC_SESSION_END_MIRROR);
    sync.setSyncItem(this.syncSessionEndKey, JSON.stringify(bounded));
  }

  private mirrorSyncSessionEnd(event: GameEvent): void {
    if (!this.syncSessionEndKey || !this.syncStorage()?.setSyncItem) return;
    if (!clean(event.eventId) || !clean(event.userId) || !clean(event.sessionId)) return;
    const existing = this.readSyncSessionEnds().filter((item) => item.eventId !== event.eventId);
    existing.push(event);
    this.writeSyncSessionEnds(existing);
  }

  private bindSyncSessionEnds(sessionId: string, contextId: string): void {
    if (!this.syncSessionEndKey || !this.syncStorage()?.setSyncItem) return;
    const existing = this.readSyncSessionEnds();
    if (existing.length === 0) return;
    let changed = false;
    const updated = existing.map((event) => {
      if (!clean(event.contextId) && event.sessionId === sessionId) {
        changed = true;
        return { ...event, contextId };
      }
      return event;
    });
    if (changed) this.writeSyncSessionEnds(updated);
  }

  private removeSyncSessionEnds(ids: Set<string>): void {
    if (!this.syncSessionEndKey || ids.size === 0 || !this.syncStorage()?.getSyncItem) return;
    const existing = this.readSyncSessionEnds();
    if (existing.length === 0) return;
    const remaining = existing.filter((event) => !ids.has(event.eventId!));
    if (remaining.length !== existing.length) this.writeSyncSessionEnds(remaining);
  }

  private persistSessionCheckpoint(ended: boolean, now = this.now(), allowBeforeMinDuration = false): void {
    if (!this.sessionCheckpointKey || !this.storage) return;
    const userId = clean(this.userId);
    const contextId = clean(this.contextId);
    if (!userId || !contextId) return;
    const durationMs = Math.max(0, this.getForegroundTimeMs() - this.sessionForegroundStartMs);
    if (ended && !this.sessionCheckpointWritten) {
      this.sessionCheckpointEnded = true;
      return;
    }
    if (!ended && !allowBeforeMinDuration && durationMs < WEB_SESSION_CHECKPOINT_MIN_MS) return;
    const sessionState = this.sessionState.snapshot(this.currentForegroundClock(now));
    const checkpoint: ActiveSessionCheckpoint = {
      sessionId: this.sessionId,
      contextId,
      userId,
      accountUserId: this.accountUserId,
      isDebug: this.isDebug,
      sessionDurationMs: durationMs,
      snapshotSeq: this.sessionSnapshotSeq + 1,
      sessionSeq: this.sessionSeq,
      timestamp: new Date(now).toISOString(),
      createdLocalAt: localTimestamp(now),
      ended,
      ...(Object.keys(sessionState).length > 0 ? { sessionState } : {}),
    };
    const encoded = JSON.stringify(checkpoint);
    const sync = this.syncStorage();
    if (sync?.setSyncItem) {
      if (sync.setSyncItem(this.sessionCheckpointKey, encoded)) {
        this.sessionCheckpointForegroundMs = durationMs;
        this.sessionCheckpointWritten = true;
        this.sessionCheckpointEnded = ended;
        this.sessionStateDirtyForCheckpoint = false;
        this.sessionStateLastCheckpointAt = now;
      }
      return;
    }
    this.sessionCheckpointForegroundMs = durationMs;
    this.sessionCheckpointWritten = true;
    this.sessionCheckpointEnded = ended;
    this.sessionStateDirtyForCheckpoint = false;
    this.sessionStateLastCheckpointAt = now;
    void Promise.resolve(this.storage.setItem(this.sessionCheckpointKey, encoded)).catch(() => undefined);
  }

  private async restoreSyncSessionEndsAndCheckpoint(): Promise<void> {
    if (!isBrowserHost(this.platform)) return;
    const sync = this.syncStorage();
    const syncEnds = this.readSyncSessionEnds();
    let added = false;
    if (syncEnds.length > 0) {
      const existingIds = new Set([...this.retryBatch, ...this.inflightBatch, ...this.queue].map((event) => event.eventId));
      const missing = syncEnds.filter((event) => !existingIds.has(event.eventId));
      if (missing.length > 0) {
        this.retryBatch = [...missing, ...this.retryBatch];
        added = true;
      }
    }

    if (this.sessionCheckpointKey && this.storage) {
      let raw: string | undefined | null = sync?.getSyncItem?.(this.sessionCheckpointKey);
      if (raw === undefined) {
        try { raw = await this.storage.getItem(this.sessionCheckpointKey); } catch { raw = undefined; }
      }
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as Partial<ActiveSessionCheckpoint>;
          const previousSessionId = clean(parsed.sessionId);
          if (previousSessionId && previousSessionId !== this.sessionId) {
            sync?.removeSyncItem?.(this.sessionCheckpointKey);
            await Promise.resolve(this.storage.removeItem?.(this.sessionCheckpointKey)).catch(() => undefined);
            const previousContextId = clean(parsed.contextId);
            const previousUserId = clean(parsed.userId);
            if (!parsed.ended && previousContextId && previousUserId && !this.hasQueuedSessionEnd(previousSessionId)) {
              const durationMs = Number.isFinite(parsed.sessionDurationMs)
                ? Math.max(0, Math.round(Number(parsed.sessionDurationMs)))
                : 0;
              const now = this.now();
              const restoredState = sanitizeRestoredSessionStateSnapshot(parsed.sessionState);
              const restoredSnapshotSeq = parsePositiveInteger(parsed.snapshotSeq);
              const restoredSessionSeq = parsePositiveInteger(parsed.sessionSeq);
              const recovered: GameEvent = {
                eventId: randomId(),
                contextId: previousContextId,
                userId: previousUserId,
                accountUserId: clean(parsed.accountUserId),
                sessionId: previousSessionId,
                eventType: "session_end",
                isDebug: Boolean(parsed.isDebug),
                timestamp: clean(parsed.timestamp) ?? new Date(now).toISOString(),
                createdLocalAt: clean(parsed.createdLocalAt) ?? localTimestamp(now),
                payload: normalizePayload({
                  ...((restoredState ?? {}) as Record<string, JsonValue>),
                  reason: "crash_recovery",
                  sessionDurationMs: durationMs,
                  ...(restoredSnapshotSeq !== undefined ? { snapshotSeq: restoredSnapshotSeq } : {}),
                  ...(restoredSessionSeq !== undefined ? { sessionSeq: restoredSessionSeq } : {}),
                }, "session_end"),
              };
              this.retryBatch = [recovered, ...this.retryBatch];
              this.mirrorSyncSessionEnd(recovered);
              added = true;
            }
          }
        } catch {
          sync?.removeSyncItem?.(this.sessionCheckpointKey);
          await Promise.resolve(this.storage.removeItem?.(this.sessionCheckpointKey)).catch(() => undefined);
        }
      }
    }

    if (added) {
      this.hasPersistedQueue = true;
      this.startTimer();
    }
  }

  private async restorePersistedMilestones(): Promise<void> {
    if (!this.storage || !this.milestonePersistenceKey) return;
    const raw = await this.storage.getItem(this.milestonePersistenceKey);
    if (!raw) return;
    try {
      const restored = JSON.parse(raw);
      if (!Array.isArray(restored)) throw new Error("invalid milestone cache");
      for (const key of restored) {
        if (typeof key === "string" && key) this.reachedMilestoneKeys.add(key);
      }
    } catch {
      await this.storage.removeItem?.(this.milestonePersistenceKey);
    }
  }

  private persistReachedMilestones(): Promise<void> {
    if (!this.storage || !this.milestonePersistenceKey) return Promise.resolve();
    const persist = async () => {
      await this.milestoneRestorePromise;
      await this.storage!.setItem(
        this.milestonePersistenceKey!,
        JSON.stringify(Array.from(this.reachedMilestoneKeys).sort()),
      );
    };
    this.milestonePersistPromise = this.milestonePersistPromise.then(persist, persist);
    return this.milestonePersistPromise;
  }

  private persistPendingQueue(): Promise<void> {
    if (!this.storage || !this.persistenceKey) return Promise.resolve();
    this.queuePersistRevision++;
    if (this.queuePersistActive) return this.queuePersistActive;
    const persist = async () => {
      try {
        await this.restorePromise;
        if (this.queueRestorePending) {
          await this.restorePersistedQueue();
          if (this.queueRestorePending) throw new Error("Event queue storage is unavailable");
        }
        let revision: number;
        do {
          revision = this.queuePersistRevision;
          const pending = [...this.retryBatch, ...this.inflightBatch, ...this.queue];
          if (this.incrementalQueue) this.hasPersistedQueue = await this.incrementalQueue.save(pending);
          else if (pending.length === 0) {
            await this.storage!.removeItem?.(this.persistenceKey!);
            this.hasPersistedQueue = false;
          } else {
            await this.storage!.setItem(this.persistenceKey!, pending.map((event) => JSON.stringify(event)).join("\n"));
            this.hasPersistedQueue = true;
          }
        } while (revision !== this.queuePersistRevision);
      } finally {
        this.queuePersistActive = undefined;
      }
    };
    const operation = this.queuePersistPromise.then(persist, persist);
    this.queuePersistActive = operation;
    this.queuePersistPromise = operation.catch(() => undefined);
    return operation;
  }

  private async clearPersistedQueue(): Promise<void> {
    if (!this.storage || !this.persistenceKey) {
      this.hasPersistedQueue = false;
      return;
    }
    await this.persistPendingQueue();
  }
}

export class GameAlgoExperimentExecutor {
  private readonly key: string;
  private readonly snapshotProvider: () => GameAlgoSnapshot;
  private readonly scriptRuntime: GameAlgoScriptRuntime;
  private readonly logger?: (message: string) => void;

  constructor(
    key: string,
    snapshotProvider: () => GameAlgoSnapshot,
    scriptRuntime: GameAlgoScriptRuntime,
    logger?: (message: string) => void,
  ) {
    this.key = key;
    this.snapshotProvider = snapshotProvider;
    this.scriptRuntime = scriptRuntime;
    this.logger = logger;
  }

  get isReady(): boolean {
    return this.assignment() !== undefined;
  }

  assignment() {
    return this.snapshotProvider().config?.experiments.find((experiment) => experiment.key === this.key);
  }

  variant(defaultValue = "control"): string {
    return this.assignment()?.variant ?? defaultValue;
  }

  config<T extends JsonValue>(defaultValue: T): JsonValue | T {
    return this.assignment()?.config ?? defaultValue;
  }

  value<T extends JsonValue>(path: string, defaultValue: T): JsonValue | T {
    const config = this.assignment()?.config;
    if (config === undefined) return defaultValue;
    return readPath(config, path) ?? defaultValue;
  }

  string(path: string, defaultValue = ""): string {
    const value = this.value(path, defaultValue);
    return typeof value === "string" ? value : defaultValue;
  }

  number(path: string, defaultValue = 0): number {
    const value = this.value(path, defaultValue);
    return typeof value === "number" ? value : defaultValue;
  }

  bool(path: string, defaultValue = false): boolean {
    const value = this.value(path, defaultValue);
    return typeof value === "boolean" ? value : defaultValue;
  }

  async execute(state: JsonValue): Promise<GameAlgoExecutionResult | undefined> {
    const snapshot = this.snapshotProvider();
    const assignment = this.assignment();
    if (!snapshot.config || !assignment) {
      this.log(`execute skipped: ${this.key} is not ready`);
      return undefined;
    }

    if (!assignment.script) {
      return {
        payload: assignment.config,
        diagnostics: { mode: "config-only" },
        assignment,
      };
    }

    const scriptFile = snapshot.configFiles.get(scriptCacheKey(assignment.script));
    if (!scriptFile) {
      this.log(`execute skipped: script not loaded: ${assignment.key} -> ${assignment.script.name}${assignment.script.versionId ? ` (${assignment.script.versionId})` : ""}`);
      return undefined;
    }

    try {
      await verifyScriptHash(scriptFile.content, assignment.script.hash);
    } catch (error) {
      this.log(`execute skipped: script hash mismatch: ${assignment.key} -> ${assignment.script.name}`);
      throw error;
    }
    const input: GameAlgoScriptInput = {
      state,
      config: assignment.config,
      meta: {
        gameId: snapshot.config.gameId,
        userId: snapshot.userId ?? "",
        environment: snapshot.config.environment,
        strategy: assignment.key,
        experimentId: assignment.experimentId,
        variant: assignment.variant,
      },
    };
    const output = normalizeJsonValue(await this.scriptRuntime.execute(scriptFile.content, input));
    if (!output || typeof output !== "object" || Array.isArray(output)) {
      this.log(`execute failed for ${assignment.key}: result must be an object`);
      return undefined;
    }
    const payload = (output as Record<string, JsonValue>).payload;
    const diagnostics = (output as Record<string, JsonValue>).diagnostics;
    if (payload === undefined) {
      this.log(`execute failed for ${assignment.key}: result must contain payload`);
      return undefined;
    }
    return {
      payload,
      diagnostics: diagnostics ?? {},
      assignment,
    };
  }

  private log(message: string): void {
    this.logger?.(`[GameAlgoSDK] ${message}`);
  }
}

export class GameAlgoConfigReader {
  private readonly snapshotProvider: () => GameAlgoSnapshot;
  private readonly parsedFileCache = new WeakMap<ConfigFileResponse, { ok: true; value: JsonValue } | { ok: false }>();

  constructor(snapshotProvider: () => GameAlgoSnapshot) {
    this.snapshotProvider = snapshotProvider;
  }

  file(name: string): ConfigFileResponse | undefined {
    return this.snapshotProvider().configFiles.get(name);
  }

  jsonFile<T extends JsonValue>(name: string, defaultValue: T): JsonValue | T {
    const file = this.file(name);
    if (!file) return defaultValue;
    try {
      return JSON.parse(file.content) as JsonValue;
    } catch {
      return defaultValue;
    }
  }

  value<T extends JsonValue>(path: string, defaultValue: T, fileName?: string): JsonValue | T {
    const source = this.defaultJsonSource(fileName);
    if (source === undefined) return defaultValue;
    return readPath(source, path) ?? defaultValue;
  }

  string(path: string, defaultValue = "", fileName?: string): string {
    const value = this.value(path, defaultValue, fileName);
    return typeof value === "string" ? value : defaultValue;
  }

  number(path: string, defaultValue = 0, fileName?: string): number {
    const value = this.value(path, defaultValue, fileName);
    return typeof value === "number" ? value : defaultValue;
  }

  bool(path: string, defaultValue = false, fileName?: string): boolean {
    const value = this.value(path, defaultValue, fileName);
    return typeof value === "boolean" ? value : defaultValue;
  }

  private parseCachedJson(file: ConfigFileResponse): JsonValue | undefined {
    const cached = this.parsedFileCache.get(file);
    if (cached) return cached.ok ? cached.value : undefined;
    try {
      const value = JSON.parse(file.content) as JsonValue;
      this.parsedFileCache.set(file, { ok: true, value });
      return value;
    } catch {
      this.parsedFileCache.set(file, { ok: false });
      return undefined;
    }
  }

  private defaultJsonSource(fileName?: string): JsonValue | undefined {
    if (fileName) {
      const file = this.file(fileName);
      return file ? this.parseCachedJson(file) : undefined;
    }

    const jsonFiles = Array.from(this.snapshotProvider().configFiles.values()).filter((file) => (
      file.contentType.includes("application/json") || file.name.endsWith(".json")
    ));
    if (jsonFiles.length !== 1) return undefined;

    return this.parseCachedJson(jsonFiles[0]);
  }
}

export function createEvent(input: Omit<GameEvent, "eventId" | "timestamp" | "createdLocalAt"> & {
  eventId?: string;
  timestamp?: string;
  createdLocalAt?: string;
}): GameEvent {
  const timestamp = input.timestamp ?? new Date().toISOString();
  return {
    ...input,
    eventId: input.eventId ?? randomId(),
    timestamp,
    createdLocalAt: input.createdLocalAt ?? localTimestamp(Date.parse(timestamp)),
    payload: normalizePayload(input.payload ?? {}, input.eventType),
  };
}

function localTimestamp(timestamp: number): string {
  const date = new Date(Number.isFinite(timestamp) ? timestamp : Date.now());
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absoluteOffset = Math.abs(offsetMinutes);
  const offset = `${sign}${pad(Math.floor(absoluteOffset / 60))}:${pad(absoluteOffset % 60)}`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${String(date.getMilliseconds()).padStart(3, "0")}${offset}`;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function scriptCacheKey(script: ConfigFileRef): string {
  const versionId = clean(script.versionId);
  if (!versionId) throw new Error(`script versionId is required: ${script.name}`);
  return `script:${versionId}`;
}

async function apiError(response: GameAlgoHttpResponse): Promise<GameAlgoApiError> {
  const fallback = `GameAlgo API returned ${response.status}`;
  let retryAfterMs = parseRetryAfterMs(response.headers?.get?.("retry-after"));
  try {
    const raw = await response.json();
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const payload = raw as Record<string, unknown>;
      const code = typeof payload.error === "string" ? payload.error : undefined;
      const message = typeof payload.message === "string" ? payload.message : (code ?? fallback);
      if (retryAfterMs === undefined && payload.details && typeof payload.details === "object") {
        const rawRetry = (payload.details as Record<string, unknown>).retryAfterMs;
        if (typeof rawRetry === "number" && Number.isFinite(rawRetry) && rawRetry >= 0) {
          retryAfterMs = Math.min(60_000, Math.round(rawRetry));
        }
      }
      return new GameAlgoApiError(response.status, message, code, retryAfterMs, payload);
    }
    return new GameAlgoApiError(response.status, fallback, undefined, retryAfterMs);
  } catch {
    return new GameAlgoApiError(response.status, fallback, undefined, retryAfterMs);
  }
}

function cloneJsonValue<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new GameAlgoApiError(0, "Cloud request aborted", "request_aborted"));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(new GameAlgoApiError(0, "Cloud request aborted", "request_aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfterMs(header: string | null | undefined): number | undefined {
  const raw = header?.trim();
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(60_000, Math.round(seconds * 1000));
  }
  const timestamp = Date.parse(raw);
  if (Number.isFinite(timestamp)) {
    return Math.min(60_000, Math.max(0, timestamp - Date.now()));
  }
  return undefined;
}

function isPermanentBatchError(error: unknown): boolean {
  return error instanceof GameAlgoApiError && (error.status === 400 || error.status === 413 || error.status === 422);
}

function computeRetryDelayMs(error: unknown, consecutiveFailures: number): number {
  if (error instanceof GameAlgoApiError && error.retryAfterMs !== undefined) {
    return Math.max(1_000, Math.min(60_000, error.retryAfterMs));
  }
  return Math.min(60_000, 1_000 * 2 ** Math.min(Math.max(consecutiveFailures - 1, 0), 6));
}

function etagMatchesHash(etag: string | undefined, expectedHash: string | undefined): boolean {
  const normalizedExpected = clean(expectedHash);
  const normalizedEtag = clean(etag)?.replace(/^W\//i, "").replace(/^"|"$/g, "");
  return Boolean(normalizedExpected && normalizedEtag && normalizedEtag === normalizedExpected);
}

function pruneMapLimit<K, V>(map: Map<K, V>, maxSize: number): void {
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function normalizeFileName(name: string): string {
  const trimmed = name.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(trimmed) || trimmed.includes("..")) {
    throw new Error("Invalid config file name");
  }
  return trimmed;
}

function randomId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function normalizedBaseUrl(url: HttpBaseUrl): string {
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function clean(value: string | undefined | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeContextIdentifier(type: ContextIdentifierType, value: string | null): string | null {
  const cleaned = clean(value);
  if (!cleaned) return null;
  if ((type === "gaid" || type === "idfa") && /^0{8}-0{4}-0{4}-0{4}-0{12}$/i.test(cleaned)) return null;
  return cleaned;
}

function normalizeExperimentIntegrationVersion(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error("experimentIntegrationVersion must be a positive integer");
  }
  return value;
}

function resolveLogger(logger: GameAlgoLogger | undefined): ((message: string) => void) | undefined {
  if (logger === false) return undefined;
  return logger ?? ((message) => console.log(message));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function defaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function defaultDeviceContext(): Record<string, JsonValue> {
  const context: Record<string, JsonValue> = {};
  const navigatorValue = (globalThis as {
    navigator?: { language?: string; platform?: string; userAgent?: string };
  }).navigator;
  const processValue = (globalThis as {
    process?: {
      arch?: string;
      platform?: string;
      versions?: { node?: string };
    };
  }).process;

  if (processValue?.versions?.node) {
    context.runtime = "node";
    context.nodeVersion = processValue.versions.node;
  } else if (navigatorValue) {
    context.runtime = "browser";
  }
  if (processValue?.platform) context.os = processValue.platform;
  if (processValue?.arch) context.arch = processValue.arch;
  if (navigatorValue?.language) context.locale = navigatorValue.language;
  if (navigatorValue?.platform) context.browserPlatform = navigatorValue.platform;
  if (navigatorValue?.userAgent) context.userAgent = navigatorValue.userAgent;
  return context;
}

function objectPayload(value: JsonValue): Record<string, JsonValue> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return { ...(value as Record<string, JsonValue>) };
  }
  return {};
}

function normalizePayload(value: JsonValue, eventType?: string): EventPayload {
  const payload: EventPayload = {};
  const object = objectPayload(value);
  for (const [key, rawValue] of Object.entries(object)) {
    if (!key) continue;
    if (eventType === "session_end") {
      const structured = sanitizeStructuredSessionEndField(key, rawValue);
      if (structured !== undefined) {
        payload[key] = structured as EventPayloadValue;
        continue;
      }
    }
    const normalized = payloadValue(rawValue);
    if (normalized !== undefined) {
      payload[key] = normalized;
    }
  }
  return payload;
}

function eventBatchWithinBudget(events: GameEvent[], maxCount: number, maxBytes?: number): GameEvent[] {
  const countLimited = events.slice(0, maxCount);
  if (!maxBytes || countLimited.length <= 1) return countLimited;
  const batch: GameEvent[] = [];
  // '{"events":[]}' is 12 ASCII bytes; each additional element adds 1 comma byte.
  let totalBytes = 12;
  for (const event of countLimited) {
    const eventBytes = utf8Bytes(JSON.stringify(event)) + (batch.length > 0 ? 1 : 0);
    if (batch.length > 0 && totalBytes + eventBytes > maxBytes) break;
    totalBytes += eventBytes;
    batch.push(event);
  }
  return batch;
}

function utf8Bytes(value: string): number {
  return encodeUtf8(value).byteLength;
}

function payloadValue(value: JsonValue): EventPayloadValue | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (value !== undefined) return JSON.stringify(value);
  return undefined;
}

async function verifyScriptHash(content: string, expected: string): Promise<void> {
  if (!/^sha256:[a-f0-9]{64}$/i.test(expected)) {
    throw new Error("Script hash must use sha256:<64 lowercase hex characters>");
  }
  const actual = await sha256(content);
  if (!actual) throw new Error("SHA-256 is unavailable in this runtime");
  if (actual.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(`Script hash mismatch: expected=${expected} actual=${actual}`);
  }
}

async function sha256(content: string): Promise<string | undefined> {
  if (!globalThis.crypto?.subtle) return `sha256:${sha256HexSync(content)}`;
  const digest = await globalThis.crypto.subtle.digest("SHA-256", encodeUtf8(content));
  return `sha256:${Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function normalizeJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function normalizeAttribution(value: Record<string, JsonValue>): Record<string, JsonValue> {
  const normalized = normalizeJsonValue(value);
  if (!normalized || typeof normalized !== "object" || Array.isArray(normalized)) {
    throw new Error("attribution must be an object");
  }
  return normalized as Record<string, JsonValue>;
}

function normalizeAttributionStatus(provider: string, rawStatus: string | undefined, attribution: Record<string, JsonValue>): string {
  const status = canonicalAttributionValue(rawStatus);
  if (status === "organic") return "organic";
  if (isUnknownAttributionValue(status)) return "unknown";
  if (provider.toLowerCase() === "adjust") {
    const network = canonicalAttributionField(attribution, "network");
    const trackerName = canonicalAttributionField(attribution, "tracker_name") || canonicalAttributionField(attribution, "trackerName");
    const trackerToken = canonicalAttributionField(attribution, "tracker_token") || canonicalAttributionField(attribution, "trackerToken");
    if ([network, trackerName, trackerToken].some(isUnknownAttributionValue)) return "unknown";
    if ([network, trackerName, trackerToken].some((value) => value === "organic")) return "organic";
  }
  return rawStatus ?? "attributed";
}

function canonicalAttributionField(attribution: Record<string, JsonValue>, field: string): string {
  const value = attribution[field];
  return typeof value === "string" ? canonicalAttributionValue(value) : "";
}

function canonicalAttributionValue(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
}

function isUnknownAttributionValue(value: string): boolean {
  return value === "unknown" || value === "unattr" || value === "unattributed" || value === "no user consent";
}

function stableStringify(value: JsonValue): string {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

function readPath(source: JsonValue, path: string): JsonValue | undefined {
  if (!path) return source;
  let current: JsonValue | undefined = source;
  for (const segment of path.split(".")) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      current = Number.isInteger(index) ? current[index] : undefined;
    } else if (current && typeof current === "object") {
      current = (current as Record<string, JsonValue>)[segment];
    } else {
      return undefined;
    }
    if (current === undefined) return undefined;
  }
  return current;
}

/** Hosts that share durable browser queues, urgent delivery and sampled time. */
function parsePositiveInteger(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 1 ? value : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) return undefined;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
  }
  return undefined;
}

function isBrowserHost(platform: Platform): boolean {
  return platform === "web" || platform === "wechat" || platform === "crazygames" || platform === "douyin";
}

function buildQueryString(
  pairs: Array<[string, string | number | undefined | null]>,
): string {
  const parts: string[] = [];
  for (const [key, value] of pairs) {
    if (value === undefined || value === null || value === "") continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.join("&");
}
