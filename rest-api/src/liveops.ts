import type { JsonValue } from "./types.ts";

/** Per-call credentials only. TapTap H5 can obtain a session via its existing login flow. */
export type LiveOpsRequestOptions = {
  cloudToken?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type LiveOpsStateOptions = LiveOpsRequestOptions & {
  platform?: string;
  clientBuild?: string;
  /** Fetch only public data without triggering platform login. */
  publicOnly?: boolean;
};

export type LiveOpsState = {
  serverTime: string;
  maintenance: {
    enabled: boolean;
    autoScheduled: boolean;
    message: string;
    upcoming: { startAt: string; endAt: string | null; message: string } | null;
  };
  banned: { banned: boolean; reason: string; until: string | null };
  releaseGate: {
    platform: string;
    latestBuild: string;
    minBuild: string;
    recommendedBuild: string;
    downloadUrl: string;
    releaseNotes: string;
    updatedAt: string;
  } | null;
  announcements: Array<{
    id: string;
    type: "notice" | "update" | "event" | "maintenance" | "balance";
    priority: "normal" | "high";
    popupOnLogin: boolean;
    title: string;
    body: string;
    ctaKey: string;
    ctaText: string;
    ctaUrl: string;
    startAt: string | null;
    endAt: string | null;
    updatedAt: string;
  }>;
  activeEvents: Array<{
    id: string;
    presetId: string | null;
    title: string;
    description: string;
    status: "scheduled" | "active";
    startAt: string | null;
    endAt: string | null;
    weekdays: number[];
    payload: Record<string, JsonValue>;
    updatedAt: string;
  }>;
};

export type LiveOpsPlayerInput = {
  nickname?: string;
  platform?: string;
  clientBuild?: string;
  metadata?: Record<string, JsonValue>;
};

export type LiveOpsSyncResult = {
  ok: true;
  player: {
    playerId: string;
    nickname: string;
    platform: string;
    clientBuild: string;
    lastSeenAt: string;
    banned: boolean;
    bannedUntil: string | null;
  };
};

export type LiveOpsReward = { key: string; label?: string; amount: number };
export type LiveOpsInbox = {
  gameId: string;
  playerId: string;
  mails: Array<{
    id: string;
    title: string;
    body: string;
    rewards: LiveOpsReward[];
    expireAt: string | null;
    createdAt: string;
    claimed: boolean;
  }>;
};

export type LiveOpsClaimResult = { alreadyClaimed: boolean; rewards: LiveOpsReward[] };
export type LiveOpsRedeemResult = { ok: true; code: string; rewards: LiveOpsReward[] };

export type LiveOpsFeedbackInput = {
  kind?: "feedback" | "report";
  source?: string;
  nickname?: string;
  targetPlayerId?: string;
  matchId?: string;
  reason?: string;
  content: string;
};

export type LiveOpsFeedbackResult = {
  ok: true;
  item: {
    id: string;
    gameId: string;
    playerId: string | null;
    kind: "feedback" | "report";
    source: string;
    nickname: string;
    targetPlayerId: string | null;
    matchId: string | null;
    reason: string;
    content: string;
    status: "open" | "resolved" | "dismissed";
    createdAt: string;
  };
};

export type LiveOpsLedgerInput = {
  currencyKey: string;
  delta: number;
  balanceAfter?: number;
  source?: string;
};

export type LiveOpsLedgerResult = {
  ok: true;
  entry: {
    id: string;
    gameId: string;
    playerId: string;
    currencyKey: string;
    delta: number;
    balanceAfter: number | null;
    source: string;
    anomaly: boolean;
    createdAt: string;
  };
};

export type LiveOpsCrashInput = {
  build: string;
  kind?: string;
  lastPage?: string;
  signature: string;
  message?: string;
  stack?: string;
};

export type LiveOpsCrashResult = {
  ok: true;
  crash: {
    id: string;
    gameId: string;
    build: string;
    kind: string;
    lastPage: string;
    signature: string;
    totalCount: number;
    recentHourCount: number;
    sampleMessage: string;
    sampleStack: string;
    firstSeenAt: string;
    lastSeenAt: string;
  };
};
