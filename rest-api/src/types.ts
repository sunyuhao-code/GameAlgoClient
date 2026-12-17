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
