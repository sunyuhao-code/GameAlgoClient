export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** `web` is the historical wire value for TapTap H5, not a generic minigame host. */
export type Platform = "ios" | "android" | "maker" | "web" | "wechat" | "crazygames" | "douyin";
export type GameEnvironment = "test" | "live";

export type ExperimentAssignment = {
  key: string;
  experimentId: string;
  variant: string;
  config: JsonValue;
  script?: ScriptFileRef;
};

export type ConfigFileRef = {
  versionId?: string;
  name: string;
  url: string;
  hash: string;
  contentType?: string;
  updatedAt?: string;
};

export type ScriptFileRef = ConfigFileRef & { versionId: string };

export type ConfigResponse = {
  contextId: string;
  gameId: string;
  environment: GameEnvironment;
  configVersion: string;
  ttlSeconds: number;
  serverTime: string;
  /** WeChat first-install resolution; absent on servers without OpenID support. */
  userIdentity?: { userId: string; source: "anonymous" | "wechat_openid"; userCreatedAt?: string; userCreatedLocalAt?: string };
  /** Absent/false disables Maker/H5 TapDB identity linking; never restored as startup permission. */
  tapdbContextLinkEnabled?: boolean;
  /** Four independent live Maker/H5 gates. GameAlgo defaults on; TapDB requires explicit true. */
  gamealgoStandardReportingEnabled?: boolean;
  gamealgoCustomReportingEnabled?: boolean;
  tapdbStandardReportingEnabled?: boolean;
  tapdbCustomReportingEnabled?: boolean;
  eventQuota?: EventQuotaConfig;
  experiments: ExperimentAssignment[];
  configFiles: ConfigFileRef[];
};

export type EventQuotaConfig = {
  mode: "off" | "shadow" | "enforce";
  policyVersion: number;
  ordinaryEventLimit: number;
  quotaDate: string;
  resetAt: string;
  exemptEventTypes: string[];
};

export type FetchConfigOptions = {
  userId?: string;
  userCreatedAt?: string;
  userCreatedLocalAt?: string;
  accountUserId?: string;
  accountUserCreatedAt?: string;
  sessionId?: string;
  platform?: Platform;
  sdkVersion?: string;
  appVersion?: string;
  experimentIntegrationVersion?: number;
  deviceId?: string;
  timezone?: string;
  device?: Record<string, JsonValue>;
  isDebug?: boolean;
  forceRefresh?: boolean;
  /** Single-use wx.login code, supplied only for a previously unseen local identity. */
  wechatLoginCode?: string;
};

export type ConfigFileResponse = {
  name: string;
  content: string;
  contentType: string;
  etag?: string;
};

export type GameEvent = {
  eventId?: string;
  contextId: string;
  userId: string;
  sessionId: string;
  eventType: string;
  isDebug?: boolean;
  timestamp?: string;
  createdLocalAt?: string;
  accountUserId?: string;
  payload?: EventPayload;
};

export type EventPayloadValue =
  | string
  | number
  | boolean
  | null
  | EventPayloadValue[]
  | { [key: string]: EventPayloadValue };
export type EventPayload = Record<string, EventPayloadValue>;

export type GameAlgoPlayerPhase =
  | "loading"
  | "onboarding"
  | "lobby"
  | "gameplay"
  | "settlement"
  | "monetization"
  | "paused";

export type GameAlgoSetPageOptions = {
  phase?: GameAlgoPlayerPhase | string | null;
};

export type GameAlgoSessionStateValue = string | number | boolean;
export type GameAlgoSessionStatePatch = Record<string, GameAlgoSessionStateValue | null | undefined>;

export type CurrencySource = "gameplay" | "ad" | "iap";

export type CurrencySummaryPayload = {
  currency: string;
  windowDurationMs: number;
  foregroundTimeMs: number;
  sourceTotal: number;
  sourceAd: number;
  sourceIap: number;
  sinkTotal: number;
  txCount: number;
  cumulativeSource: number;
  cumulativeSourceAd: number;
  cumulativeSpent: number;
  balanceBefore?: number;
  balanceAfter?: number;
};

export type GameAlgoSessionCounters = {
  levelsStarted: number;
  levelsCompleted: number;
  levelsFailed: number;
  adsViewed: number;
  purchases: number;
};

export type GameAlgoSessionStateSnapshot = {
  currentPage?: string;
  previousPage?: string;
  currentPageDurationMs?: number;
  playerPhase?: GameAlgoPlayerPhase;
  pageTrail?: string[];
  sessionCounters?: GameAlgoSessionCounters;
  customState?: Record<string, GameAlgoSessionStateValue>;
};

export type EventBatchResponse = {
  ok: boolean;
  accepted: number;
  rejected?: EventBatchRejection[];
  /** Local routing receipt, not a server acknowledgement. */
  skipped?: number;
  tapdbAttempted?: number;
};

export type EventBatchRejection = {
  index: number;
  eventId?: string;
  code?: string;
  reason?: string;
  quotaDate?: string;
  limit?: number;
  resetAt?: string;
};

export type AttributionStatus = "attributed" | "organic" | "unknown" | string;

export type UserAttributionInput = {
  userId?: string;
  userCreatedAt?: string;
  sessionId?: string;
  contextId?: string;
  platform?: Platform;
  provider: string;
  status?: AttributionStatus;
  attribution: Record<string, JsonValue>;
  attributedAt?: string;
  attributionHash?: string;
};

export type UserAttributionResponse = {
  ok: boolean;
  accepted: number;
  attributionHash: string;
  skipped?: number;
  tapdbAttempted?: number;
};

export type ContextIdentifierType = "adjust_adid" | "firebase_app_instance_id" | "gaid" | "idfa" | "idfv" | "oaid" | "caid";

export type ContextIdentifierResponse = {
  ok: boolean;
  accepted: number;
  identifierHash: string;
  skipped?: number;
  tapdbAttempted?: number;
};

export type GameAlgoRestClientOptions = {
  baseUrl: string;
  /** Optional override base URL for Cloud Backend (`/v1/cloud/*`). Defaults to `baseUrl`. */
  cloudBaseUrl?: string;
  gameKey: string;
  /** Existing game progress when first integrated. The first explicit value is persisted. */
  isOldUser?: boolean;
  userId?: string;
  userCreatedAt?: string;
  userCreatedLocalAt?: string;
  accountUserId?: string;
  accountUserCreatedAt?: string;
  sessionId?: string;
  sdkVersion?: string;
  appVersion?: string;
  /** Required positive integer (>= 1) matching the published client integration version. */
  experimentIntegrationVersion: number;
  platform?: Platform;
  deviceId?: string;
  device?: Record<string, JsonValue>;
  preloadConfigFiles?: boolean | string[];
  isDebug?: boolean;
  timezone?: string;
  eventFlushIntervalMs?: number;
  eventMaxBatchSize?: number;
  /** Optional UTF-8 byte budget for one `{ events }` request body. */
  eventMaxBatchBytes?: number;
  eventQueueLimit?: number;
  /** Persist every queued event immediately. Recommended for browser runtimes. */
  eventPersistOnEnqueue?: boolean;
  /** Emit periodic foreground session_end heartbeat snapshots on browser runtimes (default true). */
  autoSessionHeartbeat?: boolean;
  /** Rotate to a fresh session on foreground resume after this many idle background ms (default 30 minutes). */
  sessionIdleTimeoutMs?: number;
  fetchImpl?: GameAlgoFetch;
  now?: () => number;
  storage?: GameAlgoStorage;
  scriptRuntime?: GameAlgoScriptRuntime;
  /** Node/Server path to the canonical GameAlgo script runtime executable. */
  scriptRuntimeBinaryPath?: string;
  logger?: GameAlgoLogger;
  cacheKey?: string;
};

export type GameAlgoSnapshot = {
  config?: ConfigResponse;
  configFiles: Map<string, ConfigFileResponse>;
  updatedAt: number;
  userId?: string;
};

export type GameAlgoUserIdentity = {
  userId: string;
  userCreatedAt: string;
  userCreatedLocalAt: string;
};

export type TrackEventOptions = {
  userId?: string;
  sessionId?: string;
  contextId?: string;
  isDebug?: boolean;
  timestamp?: string;
  createdLocalAt?: string;
};

export type GameAlgoStorage = {
  getItem(key: string): string | undefined | null | Promise<string | undefined | null>;
  setItem(key: string, value: string): void | Promise<void>;
  removeItem?(key: string): void | Promise<void>;
};

export type GameAlgoLogger = false | ((message: string) => void);

export type GameAlgoExecutionResult = {
  payload: JsonValue;
  diagnostics: JsonValue;
  assignment: ExperimentAssignment;
};

export type GameAlgoScriptInput = {
  state: JsonValue;
  config: JsonValue;
  meta: {
    gameId: string;
    userId: string;
    environment: GameEnvironment;
    strategy: string;
    experimentId: string;
    variant: string;
  };
};

export type GameAlgoScriptRuntime = {
  prepare?(script: string): void | Promise<void>;
  execute(script: string, input: GameAlgoScriptInput): JsonValue | Promise<JsonValue>;
};

export type GameAlgoDDAAdjustment = "increase" | "keep" | "decrease";

export type GameAlgoDDAOptions = {
  recentWindowSize?: number;
  storageKey?: string;
};

export type GameAlgoDDAStep = {
  stepId?: string;
  behaviors: Record<string, number>;
};

export type GameAlgoDDAScriptState = {
  context: JsonValue;
  behavior: {
    current: Record<string, number>;
    recent: Record<string, number>;
    lifetime: Record<string, number>;
    recentSteps: GameAlgoDDAStep[];
    completedSteps: number;
    windowSize: number;
  };
};

export type GameAlgoDDADecision = {
  adjustment: GameAlgoDDAAdjustment;
  payload: JsonValue;
  diagnostics: JsonValue;
  assignment?: ExperimentAssignment;
  isFallback: boolean;
};

/** Minimal transport contract shared by browsers, Node and sandboxed minigames. */
export type GameAlgoHttpRequest = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  keepalive?: boolean;
  signal?: AbortSignal;
};
export type GameAlgoHttpResponse = {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  json(): Promise<unknown>;
};
export type GameAlgoFetch = (url: string, init?: GameAlgoHttpRequest) => Promise<GameAlgoHttpResponse>;

export type LeaderboardPeriodType = "all_time" | "daily" | "weekly" | "monthly" | "season";
export type LeaderboardSortOrder = "desc" | "asc";
export type LeaderboardUpdateStrategy = "best" | "sum" | "latest";

export type LeaderboardSubmitOptions = {
  displayName?: string;
  metadata?: Record<string, JsonValue>;
  returnPeriod?: LeaderboardPeriodType;
  force?: boolean;
  userId?: string;
  accountUserId?: string;
  isDebug?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type LeaderboardSubmitPeriodResult = {
  periodType: LeaderboardPeriodType;
  periodKey: string;
  score: number;
  updated: boolean;
  endsAt?: string | null;
  rank?: number | null;
  totalPlayers?: number;
  percentile?: number | null;
};

export type LeaderboardSubmitResponse = {
  ok: true;
  boardKey: string;
  env: "live" | "test";
  playerId: string;
  sortOrder: LeaderboardSortOrder;
  updateStrategy: LeaderboardUpdateStrategy;
  accepted: boolean;
  updated: boolean;
  deduped?: boolean;
  dedupTtlMs?: number;
  primaryPeriod: {
    periodType: LeaderboardPeriodType;
    periodKey: string;
    score: number;
    rank: number | null;
    totalPlayers: number;
    percentile: number | null;
    updated: boolean;
  } | null;
  periods: LeaderboardSubmitPeriodResult[];
};

export type LeaderboardEntry = {
  rank: number;
  playerId?: string;
  score: number;
  displayName: string;
  metadata: Record<string, JsonValue>;
  achievedAt: string;
  isMe?: boolean;
};

export type LeaderboardPeriodInfo = {
  periodType: LeaderboardPeriodType;
  periodKey: string;
  startsAt: string | null;
  endsAt: string | null;
  isCurrent: boolean;
};

export type LeaderboardMeView = {
  playerId: string;
  rank: number | null;
  score: number;
  displayName: string;
  metadata: Record<string, JsonValue>;
  percentile: number | null;
  achievedAt: string;
};

export type LeaderboardQueryOptions = {
  period?: LeaderboardPeriodType;
  periodKey?: string;
  limit?: number;
  offset?: number;
  aroundMe?: number;
  includeMe?: boolean;
  userId?: string;
  accountUserId?: string;
  isDebug?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type LeaderboardResponse = {
  board: {
    boardKey: string;
    name: string;
    status: "active" | "archived";
    unit: string;
    sortOrder: LeaderboardSortOrder;
    updateStrategy: LeaderboardUpdateStrategy;
    periods: LeaderboardPeriodType[];
    scoreScale: 0 | 1 | 2 | 3;
  };
  env: "live" | "test";
  period: LeaderboardPeriodInfo;
  totalPlayers: number;
  maxExactRank: number;
  entries: LeaderboardEntry[];
  me: LeaderboardMeView | null;
  around: LeaderboardEntry[];
};

export type LeaderboardMyRankOptions = {
  period?: LeaderboardPeriodType;
  periodKey?: string;
  userId?: string;
  accountUserId?: string;
  isDebug?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type LeaderboardMyRankResponse = {
  boardKey: string;
  env: "live" | "test";
  period: LeaderboardPeriodInfo;
  totalPlayers: number;
  maxExactRank: number;
  me: LeaderboardMeView | null;
};

export type CloudStorageEnv = "prod" | "test";
export type CloudSaveScope = "public" | "secure";
export type CloudPayloadEncoding = "json" | "gzip+json";
export type CloudKvSortOrder = "asc" | "desc";

export type CloudRequestOptions = {
  isDebug?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type CloudUserRequestOptions = CloudRequestOptions & {
  userId?: string;
};

export type CloudSaveSlotSummary = {
  gameId: string;
  env: CloudStorageEnv;
  userId: string;
  scope: CloudSaveScope;
  slot: string;
  revision: number;
  encoding: CloudPayloadEncoding;
  rawBytes: number;
  deletedAt: string | null;
  updatedAt: string;
};

export type CloudSaveListOptions = CloudUserRequestOptions & {
  scope?: CloudSaveScope;
};

export type CloudSaveListResponse = {
  env: CloudStorageEnv;
  userId: string;
  saves: CloudSaveSlotSummary[];
};

export type CloudSaveGetOptions = CloudUserRequestOptions & {
  scope?: CloudSaveScope;
  /** Skip in-memory ETag / If-None-Match cache and fetch fresh JSON. */
  bypassCache?: boolean;
};

export type CloudSaveReadResult<T = JsonValue> =
  | {
      scope: CloudSaveScope;
      slot: string;
      exists: true;
      data: T;
      revision: number;
      rawBytes: number;
      encoding: CloudPayloadEncoding;
      deletedAt: null;
      updatedAt: string;
      etag?: string;
      notModified?: boolean;
    }
  | {
      scope: CloudSaveScope;
      slot: string;
      exists: false;
      data: null;
      revision: number;
      deletedAt: string | null;
      updatedAt: string | null;
      etag?: undefined;
      notModified?: false;
    };

export type CloudSavePutOptions = CloudUserRequestOptions & {
  scope?: CloudSaveScope;
  /** Optimistic-lock expected revision (`0` requires creating a brand-new slot). */
  expectedRevision?: number;
};

export type CloudSaveWriteResult = {
  scope: "public";
  slot: string;
  revision: number;
  rawBytes: number;
  encoding: CloudPayloadEncoding;
  updatedAt: string;
  etag?: string;
};

export type CloudSaveConflictCurrent<T = JsonValue> = {
  revision: number;
  data: T | null;
  deletedAt: string | null;
  updatedAt: string | null;
};

export type CloudSaveUpdaterMeta = {
  exists: boolean;
  revision: number;
  deletedAt: string | null;
  updatedAt: string | null;
};

export type CloudSaveUpdater<T = JsonValue> = (
  current: T | null,
  meta: CloudSaveUpdaterMeta,
) => T | Promise<T>;

export type CloudSaveUpdateOptions = CloudUserRequestOptions & {
  /** Max CAS conflict retries after initial attempt (default 3, max 10). */
  maxRetries?: number;
  /** Skip cached revision/data and force an upfront GET before PUT. */
  bypassCache?: boolean;
};

export type ManagedCloudSaveSource = "cloud" | "native_fs" | "local" | "empty" | "conflict";

export type ManagedCloudSaveCloudStatus =
  | "synced"
  | "not_found"
  | "not_modified"
  | "offline"
  | "error"
  | "conflict";

export type ManagedCloudSaveSyncState =
  | "idle"
  | "loading"
  | "synced"
  | "dirty"
  | "syncing"
  | "offline"
  | "blocked"
  | "conflict";

export type ManagedCloudSaveSourceMeta = {
  revision: number;
  seq?: number;
  savedAt?: number;
  updatedAt?: string | null;
  deviceId?: string;
  schemaVersion?: number;
};

export type ManagedCloudSaveConflict<T = JsonValue> = {
  slot: string;
  local: T;
  remote: T;
  localMeta: ManagedCloudSaveSourceMeta;
  remoteMeta: ManagedCloudSaveSourceMeta;
};

export type ManagedCloudSaveMergeContext<T = JsonValue> = {
  slot: string;
  local: T;
  remote: T;
  localMeta: ManagedCloudSaveSourceMeta;
  remoteMeta: ManagedCloudSaveSourceMeta;
};

export type ManagedCloudSaveMergeDecision<T = JsonValue> =
  | { action: "use_local" }
  | { action: "use_remote" }
  | { action: "use_merged"; data: T }
  | { action: "conflict" };

export type ManagedCloudSavePayloadFieldSize = {
  field: string;
  bytes: number;
  percent: number;
};

export type ManagedCloudSavePayloadWarning = {
  slot: string;
  payloadBytes: number;
  thresholdBytes: number;
  largestFields: ManagedCloudSavePayloadFieldSize[];
  message: string;
};

export type ManagedCloudSaveNativeBackupAdapter = {
  /** Human-readable name (e.g. "taptap_fs_ab"). */
  readonly name: string;
  /** Returns whether the native backup layer is currently available in this runtime. */
  isAvailable(): boolean;
  /** Read all surviving raw JSON envelopes (e.g. A/B slots); corrupt/missing entries may be omitted. */
  readAll(): Promise<string[]>;
  /** Write a raw JSON envelope (e.g. rotating A/B file) and verify integrity. */
  write(rawEnvelope: string): Promise<{ ok: boolean; error?: string }>;
  /** Optional synchronous write used on pagehide / host hide when supported. */
  writeSync?(rawEnvelope: string): { ok: boolean; error?: string };
};

export type ManagedCloudSaveOptions<T = JsonValue> = CloudUserRequestOptions & {
  /** Factory returning an initial save when confirmed empty. */
  defaultData: () => T;
  /** Application save schema version stored in local/native envelopes (default 1). */
  schemaVersion?: number;
  /** Optional migration handler invoked when loaded envelope schemaVersion < schemaVersion. */
  migrate?: (data: unknown, fromVersion: number) => T;
  /** Optional projection removing local-only bulky fields before hashing and uploading to cloud. */
  pickCloudData?: (data: T) => T;
  /** Optional conflict resolver invoked when local unsynced edits diverge from remote revision. */
  merge?: (context: ManagedCloudSaveMergeContext<T>) => ManagedCloudSaveMergeDecision<T> | Promise<ManagedCloudSaveMergeDecision<T>>;
  /** Minimum interval between automatic cloud syncs in ms (default 60_000, floor 10_000). */
  minSyncIntervalMs?: number;
  /** Minimum interval between throttled native FS backups in ms (default 10_000). */
  nativeBackupIntervalMs?: number;
  /** Warn when cloud payload exceeds this byte threshold (default 32_768; 0 disables). */
  payloadWarnBytes?: number;
  /** Max CAS 409 conflict retries during flush (default 3, max 10). */
  maxRetries?: number;
  /** Custom storage key override for local persistence. */
  localStorageKey?: string;
  /** Custom native backup adapter, or `false` to disable automatic native FS backup. */
  nativeBackup?: ManagedCloudSaveNativeBackupAdapter | false;
  /** Optional callbacks for UI status, conflict prompts, or payload warnings. */
  onConflict?: (conflict: ManagedCloudSaveConflict<T>) => void;
  onSyncStateChange?: (state: ManagedCloudSaveSyncState) => void;
  onPayloadWarning?: (warning: ManagedCloudSavePayloadWarning) => void;
};

export type ManagedCloudSaveLoadResult<T = JsonValue> = {
  slot: string;
  data: T;
  source: ManagedCloudSaveSource;
  cloudStatus: ManagedCloudSaveCloudStatus;
  revision: number;
  seq: number;
  canAutoSyncCloud: boolean;
  cloudWriteBlockedReason?: string;
  conflict?: ManagedCloudSaveConflict<T>;
  cloudError?: string;
};

export type ManagedCloudSaveSetResult = {
  ok: boolean;
  seq: number;
  localWriteOk: boolean;
  localError?: string;
  payloadBytes: number;
  cloudScheduled: boolean;
  skippedUnchanged: boolean;
};

export type ManagedCloudSaveFlushResult<T = JsonValue> = {
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  revision: number;
  etag?: string;
  conflict?: ManagedCloudSaveConflict<T>;
  error?: string;
};

export type ManagedCloudSaveDiagnostics = {
  slot: string;
  schemaVersion: number;
  seq: number;
  deviceId: string;
  syncState: ManagedCloudSaveSyncState;
  canAutoSyncCloud: boolean;
  cloudWriteBlockedReason: string | null;
  lastSyncedRevision: number;
  hasEtag: boolean;
  payloadBytes: number;
  largestFields: ManagedCloudSavePayloadFieldSize[];
  lastLocalSaveAt: number | null;
  lastLocalError: string | null;
  nativeFsAvailable: boolean;
  lastNativeFsSaveAt: number | null;
  lastNativeFsError: string | null;
  lastCloudSyncAt: number | null;
  lastCloudError: string | null;
  cloudFlushCount: number;
  cloudSkippedUnchangedCount: number;
  cloud304Hits: number;
  hasPendingConflict: boolean;
};

export interface ManagedCloudSave<T = JsonValue> {
  readonly slot: string;
  load(): Promise<ManagedCloudSaveLoadResult<T>>;
  get(): T | null;
  set(data: T, options?: { immediate?: boolean }): ManagedCloudSaveSetResult;
  flush(options?: { force?: boolean; reason?: string }): Promise<ManagedCloudSaveFlushResult<T>>;
  resolveConflict(choice: "local" | "remote" | { data: T }): Promise<ManagedCloudSaveFlushResult<T>>;
  getDiagnostics(): ManagedCloudSaveDiagnostics;
  dispose(): void;
}

export type CloudSaveDeleteOptions = CloudUserRequestOptions & {
  scope?: CloudSaveScope;
  expectedRevision?: number;
};

export type CloudSaveDeleteResult = {
  deleted: boolean;
  scope: "public";
  slot: string;
  revision: number;
  deletedAt: string | null;
};

export type CloudKvGetOptions = CloudRequestOptions & {
  /** Skip in-memory ETag / If-None-Match cache and fetch fresh JSON. */
  bypassCache?: boolean;
};

export type CloudKvItem<T = JsonValue> = {
  namespace: string;
  key: string;
  data: T;
  revision: number;
  score: number | null;
  expiresAt: string | null;
  updatedAt: string;
};

export type CloudKvReadResult<T = JsonValue> = CloudKvItem<T> & {
  etag?: string;
  notModified?: boolean;
};

export type CloudKvMgetOptions = CloudRequestOptions;

export type CloudKvBatchResponse<T = JsonValue> = {
  namespace: string;
  items: CloudKvItem<T>[];
};

export type CloudKvQueryByScoreOptions = CloudRequestOptions & {
  minScore?: number;
  maxScore?: number;
  order?: CloudKvSortOrder;
  limit?: number;
};

export type CloudKvQueryItem<T = JsonValue> = {
  key: string;
  data: T;
  score: number;
  revision: number;
  expiresAt: string | null;
  updatedAt: string;
};

export type CloudKvQueryResponse<T = JsonValue> = {
  namespace: string;
  items: CloudKvQueryItem<T>[];
};

export type CloudShareCreateOptions = CloudUserRequestOptions & {
  category?: string;
  ttlSeconds?: number;
};

export type CloudShareCreateResult = {
  code: string;
  category: string;
  deduplicated: boolean;
  rawBytes: number;
  expiresAt: string | null;
  createdAt: string;
};

export type CloudShareGetOptions = CloudRequestOptions & {
  /** Skip in-memory ETag / If-None-Match cache and fetch fresh JSON. */
  bypassCache?: boolean;
};

export type CloudShareReadResult<T = JsonValue> = {
  code: string;
  category: string;
  data: T;
  rawBytes: number;
  expiresAt: string | null;
  createdAt: string;
  etag?: string;
  notModified?: boolean;
};

export type CloudActionInvokeOptions = CloudUserRequestOptions & {
  /** Optional idempotency key (also forwarded as X-GameAlgo-Idempotency-Key). */
  requestId?: string;
  /** Retry briefly when server returns 409 action_in_progress for the same requestId (default true). */
  retryOnInProgress?: boolean;
  /** Number of retries for 409 action_in_progress (default 2, max 5). */
  inProgressRetries?: number;
};

export type CloudActionInvokeResult<T = JsonValue> = {
  ok: true;
  action: string;
  bundleId: string;
  replayed: boolean;
  data: T;
  durationMs: number;
};
