import type { MultiplayerProtocol } from "./multiplayer-protocol.ts";
import { applyStatePatch, decodeKeyTableValue } from "./multiplayer-state-codec.ts";
import {
  appendDeflateHistory,
  COMPRESSED_FLAG,
  decodeBatchFramePayload,
  decodeChunkEvictPayload,
  decodeChunkFramePayload,
  decodeMultiplayerFrame,
  DELTA_STATE_FLAG,
  encodeMultiplayerFrame,
  KEYTABLE_STATE_FLAG,
  MULTICAST_MASK_FLAG,
  MultiplayerMessageType,
  NO_TARGET_SEAT,
  PRESENCE_CLEAR_FLAG,
  RAW_BINARY_FLAG,
  RELIABLE_INPUT_FLAG,
  seatsToBitmask,
  SERVER_HOST_SEAT,
  VOLATILE_FLAG,
} from "./multiplayer-wire.ts";
import { gunzipBytes, inflateRawWithDictionary } from "./gzip-inflate.ts";
import { decodeUtf8, encodeUtf8 } from "../../rest-api/src/utf8.ts";
import { parseHttpBaseUrl } from "../../rest-api/src/http-url.ts";

const ROOM_INIT_PAYLOAD_LIMIT_BYTES = 64 * 1024;
const SHARED_STATE_PAYLOAD_LIMIT_BYTES = 64 * 1024;
const SEAT_STATE_PAYLOAD_LIMIT_BYTES = 64 * 1024;
const HOST_STATE_PAYLOAD_LIMIT_BYTES = 128 * 1024;
const INPUT_PAYLOAD_LIMIT_BYTES = 16 * 1024;
const GAME_EVENT_PAYLOAD_LIMIT_BYTES = 32 * 1024;
const PRESENCE_PAYLOAD_LIMIT_BYTES = 1024;
const ROOM_SNAPSHOT_MAX_BYTES = 2 * 1024 * 1024;
const ROOM_WIRE_FEATURES = ["kt1", "delta1", "sdelta1", "presence1", "binary1", "gzip1", "world1", "batch1", "deflate1"] as const;

export type MultiplayerSocketFactory = (url: string) => WebSocket;

export type MultiplayerErrorPhase = "token" | "match" | "lobby" | "room_join" | "room_active" | "input";

export class GameAlgoMultiplayerError extends Error {
  readonly code: string;
  readonly phase: MultiplayerErrorPhase;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    phase: MultiplayerErrorPhase,
    options: { retryable?: boolean; cause?: unknown; details?: Record<string, unknown> } = {},
  ) {
    super(code, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "GameAlgoMultiplayerError";
    this.code = code;
    this.phase = phase;
    this.retryable = options.retryable === true;
    this.details = options.details;
  }
}

export type PlayerProfile = Record<string, string | number | boolean>;

type MultiplayerCloudAuth = {
  /** Pass a valid session for this game. The caller owns refresh for explicit tokens. */
  cloudToken?: string;
  /** True: use managed login up front. Omit: only on a server challenge. False: never start login. */
  useCloudToken?: boolean;
};

export type MatchJoinOptions = MultiplayerCloudAuth & {
  accessToken?: string;
  controllerUrl?: string;
  userId?: string;
  sessionId?: string;
  region?: string;
  queueId: string;
  protocolHash: string;
  rating?: number;
  canHost?: boolean;
  foreground?: boolean;
  rttMs?: number;
  deviceScore?: number;
  profile?: PlayerProfile;
  connectionRetries?: number;
  connectionTimeoutMs?: number;
  retryDelayMs?: number;
  heartbeatIntervalMs?: number;
};

export type MatchedRoom = {
  roomId: string;
  relayId: string;
  relayUrl: string;
  seat: number;
  hostSeat: number;
  ticket: string;
  authority?: MultiplayerAuthority;
  roomCode?: string;
  midGameJoin?: boolean;
  roomType?: string;
  teamIndex?: number;
};

export type LobbyMetadata = Record<string, string | number | boolean>;

export type LobbySummary = {
  lobbyId: string;
  queueId: string;
  protocolHash: string;
  visibility: "public" | "unlisted";
  launchMode: "direct" | "matchmaking";
  state: "open" | "queued" | "starting";
  minPlayers: number;
  maxPlayers: number;
  playerCount: number;
  metadata: LobbyMetadata;
  createdAt: string;
  expiresAt: string;
};

export type LobbySnapshot = LobbySummary & {
  roomCode: string;
  selfMemberId: string;
  leaderMemberId: string;
  isLeader: boolean;
  members: Array<{
    memberId: string;
    userId: string;
    isLeader: boolean;
    canHost: boolean;
    connected?: boolean;
    profile?: PlayerProfile;
  }>;
};

type LobbyAuthOptions = MultiplayerCloudAuth & {
  accessToken?: string;
  controllerUrl?: string;
  userId?: string;
  sessionId?: string;
  region?: string;
  connectionRetries?: number;
  connectionTimeoutMs?: number;
  retryDelayMs?: number;
  lobbyReconnectWindowMs?: number;
  heartbeatIntervalMs?: number;
};

type LobbyMemberOptions = LobbyAuthOptions & {
  protocolHash: string;
  rating?: number;
  canHost?: boolean;
  foreground?: boolean;
  rttMs?: number;
  deviceScore?: number;
  profile?: PlayerProfile;
};

export type LobbyListOptions = LobbyAuthOptions & {
  queueId: string;
  protocolHash: string;
  limit?: number;
  cursor?: string;
};

export type LobbyPage = { items: LobbySummary[]; nextCursor?: string };

export type CreateLobbyOptions = LobbyMemberOptions & {
  queueId: string;
  visibility?: "public" | "unlisted";
  metadata?: LobbyMetadata;
};

export type JoinLobbyOptions = LobbyMemberOptions & {
  lobbyId?: string;
  roomCode?: string;
};

export type GameAlgoMatchmakingClientOptions = {
  apiBaseUrl: string;
  gameKey: string;
  controllerUrl?: string;
  fetchImpl?: typeof fetch;
  socketFactory?: MultiplayerSocketFactory;
  identity: (userId?: string, sessionId?: string) => Promise<{ userId: string; sessionId: string }>;
  /** Optional host adapter for server-required and explicitly requested cloud login. */
  cloudSession?: (refresh: boolean) => Promise<{ token: string; ownerId: string } | undefined>;
};

export class GameAlgoMatchmakingClient {
  private readonly options: GameAlgoMatchmakingClientOptions & { fetchImpl: typeof fetch };

  constructor(options: GameAlgoMatchmakingClientOptions) {
    this.options = { ...options, fetchImpl: options.fetchImpl ?? defaultFetchImpl() };
  }

  join(options: MatchJoinOptions): MatchHandle {
    return new MatchHandle(this.options, options);
  }

  createLobby(options: CreateLobbyOptions): LobbyHandle {
    return new LobbyHandle(this.options, { type: "create_lobby", ...options });
  }

  joinLobby(options: JoinLobbyOptions): LobbyHandle {
    return new LobbyHandle(this.options, { type: "join_lobby", ...options });
  }

  async listLobbies(options: LobbyListOptions): Promise<LobbyPage> {
    const identity = await this.options.identity(options.userId, options.sessionId);
    const credentials = await controllerCredentials(this.options, options, identity);
    const base = controllerHttpUrl(credentials.controllerUrl);
    const params = [
      `queueId=${encodeURIComponent(options.queueId)}`,
      `protocolHash=${encodeURIComponent(options.protocolHash)}`,
      ...(options.limit !== undefined ? [`limit=${encodeURIComponent(String(options.limit))}`] : []),
      ...(options.cursor ? [`cursor=${encodeURIComponent(options.cursor)}`] : []),
    ];
    const url = `${base}/lobbies?${params.join("&")}`;
    const response = await this.options.fetchImpl(url, {
      headers: { authorization: `Bearer ${credentials.accessToken}` },
    });
    const payload = await response.json() as { items?: unknown; nextCursor?: unknown; error?: unknown };
    if (!response.ok) throw multiplayerError(String(payload.error || `lobby_list_failed_${response.status}`), "lobby", false);
    if (!Array.isArray(payload.items)) throw multiplayerError("invalid_lobby_list", "lobby", false);
    return {
      items: payload.items as LobbySummary[],
      ...(typeof payload.nextCursor === "string" ? { nextCursor: payload.nextCursor } : {}),
    };
  }
}

type LobbyHandleRequest = ({ type: "create_lobby" } & CreateLobbyOptions)
  | ({ type: "join_lobby" } & JoinLobbyOptions);

export class LobbyHandle {
  rttMs?: number;
  private socket?: WebSocket;
  private cancelled = false;
  private finished = false;
  private readySettled = false;
  private currentLobbyId?: string;
  private currentSnapshot?: LobbySnapshot;
  private credentials?: { accessToken: string; controllerUrl: string };
  private connectionAttempt = 0;
  private reconnectStartedAt?: number;
  private retryCurrentAttempt?: (error: GameAlgoMultiplayerError) => void;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private connectionTimer?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private readonly changedListeners = new Set<(lobby: LobbySnapshot) => void>();
  private readonly matchedListeners = new Set<(match: MatchedRoom) => void>();
  private readonly errorListeners = new Set<(error: Error) => void>();
  private readonly lobbyPromise: Promise<LobbySnapshot>;
  private resolveLobby!: (lobby: LobbySnapshot) => void;
  private rejectLobby!: (error: Error) => void;
  private readonly matchedPromise: Promise<MatchedRoom>;
  private resolveMatched!: (match: MatchedRoom) => void;
  private rejectMatched!: (error: Error) => void;
  private readonly client: GameAlgoMatchmakingClientOptions;
  private readonly request: LobbyHandleRequest;

  constructor(
    client: GameAlgoMatchmakingClientOptions,
    request: LobbyHandleRequest,
  ) {
    this.client = client;
    this.request = request;
    this.rttMs = request.rttMs;
    this.lobbyPromise = new Promise<LobbySnapshot>((resolve, reject) => {
      this.resolveLobby = resolve;
      this.rejectLobby = reject;
    });
    this.matchedPromise = new Promise<MatchedRoom>((resolve, reject) => {
      this.resolveMatched = resolve;
      this.rejectMatched = reject;
    });
    void this.lobbyPromise.catch(() => undefined);
    void this.matchedPromise.catch(() => undefined);
    void this.connect();
  }

  get snapshot(): LobbySnapshot | undefined { return this.currentSnapshot; }
  waitForLobby(): Promise<LobbySnapshot> { return this.lobbyPromise; }
  waitForMatched(): Promise<MatchedRoom> { return this.matchedPromise; }

  onChanged(listener: (lobby: LobbySnapshot) => void): () => void {
    this.changedListeners.add(listener);
    return () => this.changedListeners.delete(listener);
  }

  onMatched(listener: (match: MatchedRoom) => void): () => void {
    this.matchedListeners.add(listener);
    return () => this.matchedListeners.delete(listener);
  }

  onError(listener: (error: Error) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  start(): void { this.send({ type: "lobby_start" }); }
  cancelMatchmaking(): void { this.send({ type: "lobby_cancel_matchmaking" }); }
  closeLobby(): void { this.send({ type: "lobby_close" }); }
  kick(memberId: string): void {
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(memberId)) throw multiplayerError("invalid_lobby_member_id", "lobby", false);
    this.send({ type: "lobby_kick", memberId });
  }

  leave(): void {
    if (this.cancelled || this.finished) return;
    this.cancelled = true;
    this.finished = true;
    this.clearTimers();
    if (this.socket?.readyState === 1) this.socket.send(JSON.stringify({ type: "cancel" }));
    this.socket?.close(1000, "lobby_left");
    const error = multiplayerError("lobby_left", "lobby", false);
    if (!this.readySettled) this.rejectLobby(error);
    this.rejectMatched(error);
  }

  private async connect(): Promise<void> {
    try {
      const identity = await this.client.identity(this.request.userId, this.request.sessionId);
      this.credentials = await controllerCredentials(this.client, this.request, identity, () => this.cancelled);
      if (this.cancelled || this.finished) return;
      this.openLobbySocket();
    } catch (error) {
      this.fail(asMultiplayerError(error, "lobby", "lobby_connection_failed", true));
    }
  }

  private openLobbySocket(): void {
    if (this.cancelled || this.finished || !this.credentials) return;
    const socket = (this.client.socketFactory ?? defaultSocketFactory)(this.credentials.controllerUrl);
    this.socket = socket;
    let attemptFinished = false;
    const failAttempt = (error: GameAlgoMultiplayerError): void => {
      if (attemptFinished || this.cancelled || this.finished || this.socket !== socket) return;
      attemptFinished = true;
      this.retryCurrentAttempt = undefined;
      clearTimeout(this.connectionTimer);
      this.connectionTimer = undefined;
      this.stopHeartbeat();
      this.socket = undefined;
      socket.close(1000, "lobby_retry");
      if (!error.retryable) {
        this.fail(error);
        return;
      }
      if (this.readySettled && this.currentLobbyId) {
        const startedAt = this.reconnectStartedAt ?? Date.now();
        this.reconnectStartedAt = startedAt;
        const reconnectWindowMs = boundedInteger(this.request.lobbyReconnectWindowMs, 10_000, 0, 60_000);
        if (reconnectWindowMs > 0 && Date.now() - startedAt < reconnectWindowMs) {
          const delayMs = Math.min(2_000, boundedInteger(this.request.retryDelayMs, 250, 50, 5_000) * 2 ** this.connectionAttempt);
          this.connectionAttempt += 1;
          this.retryTimer = setTimeout(() => this.openLobbySocket(), delayMs);
          return;
        }
        this.fail(error);
        return;
      }
      const retries = boundedInteger(this.request.connectionRetries, 2, 0, 5);
      if (this.connectionAttempt < retries) {
        const delayMs = Math.min(5_000, boundedInteger(this.request.retryDelayMs, 250, 50, 5_000) * 2 ** this.connectionAttempt);
        this.connectionAttempt += 1;
        this.retryTimer = setTimeout(() => this.openLobbySocket(), delayMs);
        return;
      }
      this.fail(error);
    };
    this.retryCurrentAttempt = failAttempt;
    this.connectionTimer = setTimeout(
      () => failAttempt(multiplayerError("lobby_connection_timeout", "lobby", true)),
      boundedInteger(this.request.connectionTimeoutMs, 8_000, 1_000, 30_000),
    );
    socket.addEventListener("open", () => {
      if (this.socket !== socket || this.cancelled || this.finished) return;
      clearTimeout(this.connectionTimer);
      this.connectionTimer = undefined;
      if (this.readySettled && this.currentLobbyId) {
        socket.send(JSON.stringify({
          type: "join_lobby",
          accessToken: this.credentials!.accessToken,
          lobbyId: this.currentLobbyId,
          protocolHash: this.request.protocolHash,
          rating: this.request.rating,
          canHost: this.request.canHost !== false,
          foreground: this.request.foreground !== false,
          rttMs: this.rttMs ?? this.request.rttMs,
          deviceScore: this.request.deviceScore,
          profile: this.request.profile,
        }));
      } else {
        socket.send(JSON.stringify({
          type: this.request.type,
          accessToken: this.credentials!.accessToken,
          queueId: "queueId" in this.request ? this.request.queueId : undefined,
          lobbyId: "lobbyId" in this.request ? this.request.lobbyId : undefined,
          roomCode: "roomCode" in this.request ? this.request.roomCode : undefined,
          protocolHash: this.request.protocolHash,
          visibility: "visibility" in this.request ? this.request.visibility : undefined,
          metadata: "metadata" in this.request ? this.request.metadata : undefined,
          rating: this.request.rating,
          canHost: this.request.canHost !== false,
          foreground: this.request.foreground !== false,
          rttMs: this.rttMs ?? this.request.rttMs,
          deviceScore: this.request.deviceScore,
          profile: this.request.profile,
        }));
      }
      this.startHeartbeat(socket);
    });
    socket.addEventListener("message", (event) => {
      if (this.socket === socket) this.onMessage(String(event.data));
    });
    socket.addEventListener("error", () => {
      if (this.socket === socket) failAttempt(multiplayerError("lobby_connection_failed", "lobby", true));
    });
    socket.addEventListener("close", (event) => {
      if (this.socket !== socket) return;
      clearTimeout(this.connectionTimer);
      this.connectionTimer = undefined;
      this.stopHeartbeat();
      if (!this.cancelled && !this.finished && event.code !== 1000) {
        failAttempt(multiplayerError(event.reason || "lobby_connection_closed", "lobby", true));
      }
    });
  }

  private startHeartbeat(socket: WebSocket): void {
    this.stopHeartbeat();
    const intervalMs = boundedInteger(this.request.heartbeatIntervalMs, 10_000, 50, 30_000);
    this.heartbeatTimer = setInterval(() => {
      if (this.socket !== socket || socket.readyState !== 1) return;
      try {
        socket.send(JSON.stringify({
          type: "heartbeat",
          sentAt: Date.now(),
          ...(this.rttMs !== undefined ? { rttMs: this.rttMs } : {}),
        }));
      } catch {
        // Ignore transient send errors while socket is closing.
      }
    }, intervalMs);
  }

  private stopHeartbeat(): void {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
  }

  private clearTimers(): void {
    clearTimeout(this.retryTimer);
    clearTimeout(this.connectionTimer);
    this.stopHeartbeat();
    this.retryTimer = undefined;
    this.connectionTimer = undefined;
  }

  private onMessage(raw: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(raw) as Record<string, unknown>;
    } catch (error) {
      return this.fail(multiplayerError("invalid_lobby_message", "lobby", false, error));
    }
    if (message.type === "heartbeat_ack") {
      this.rttMs = updateRttEwma(this.rttMs, message.sentAt);
      return;
    }
    if (message.type === "lobby_snapshot") {
      const lobby = message.lobby as LobbySnapshot;
      if (!lobby?.lobbyId) return this.fail(multiplayerError("invalid_lobby_snapshot", "lobby", false));
      this.currentLobbyId = lobby.lobbyId;
      this.currentSnapshot = lobby;
      this.connectionAttempt = 0;
      this.reconnectStartedAt = undefined;
      if (!this.readySettled) {
        this.readySettled = true;
        this.resolveLobby(lobby);
      }
      for (const listener of this.changedListeners) listener(lobby);
      return;
    }
    if (message.type === "matched") {
      const match = message as unknown as MatchedRoom;
      if (!match.ticket || !match.relayUrl) return this.fail(multiplayerError("invalid_matched_message", "lobby", false));
      this.finished = true;
      this.clearTimers();
      this.resolveMatched(match);
      for (const listener of this.matchedListeners) listener(match);
      this.socket?.close(1000, "matched");
      return;
    }
    if (message.type === "lobby_error" || message.type === "lobby_start_retrying") {
      const code = String(message.code || "lobby_failed");
      const error = multiplayerError(code, "lobby", retryableMultiplayerCode(code));
      for (const listener of this.errorListeners) listener(error);
      return;
    }
    if (message.type === "lobby_closed") {
      return this.fail(multiplayerError(String(message.reason || "lobby_closed"), "lobby", false));
    }
    if (message.type === "error") {
      const code = String(message.code || "lobby_failed");
      const error = multiplayerError(code, "lobby", retryableMultiplayerCode(code), undefined, extractErrorDetails(message));
      if (!this.readySettled && error.retryable && this.retryCurrentAttempt) {
        this.retryCurrentAttempt(error);
        return;
      }
      this.fail(error);
    }
  }

  private send(message: Record<string, unknown>): void {
    if (this.socket?.readyState !== 1) throw multiplayerError("lobby_connection_unavailable", "lobby", true);
    this.socket.send(JSON.stringify(message));
  }

  private fail(error: Error): void {
    if (this.finished) return;
    this.finished = true;
    this.retryCurrentAttempt = undefined;
    this.clearTimers();
    this.socket?.close(1000, "lobby_failed");
    if (!this.readySettled) this.rejectLobby(error);
    this.rejectMatched(error);
    for (const listener of this.errorListeners) listener(error);
  }
}

export class MatchHandle {
  rttMs?: number;
  private socket?: WebSocket;
  private cancelled = false;
  private finished = false;
  private connectionAttempt = 0;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private connectionTimer?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private credentials?: { accessToken: string; controllerUrl: string };
  private readonly matchedListeners = new Set<(match: MatchedRoom) => void>();
  private readonly errorListeners = new Set<(error: Error) => void>();
  private readonly matchedPromise: Promise<MatchedRoom>;
  private resolveMatched!: (match: MatchedRoom) => void;
  private rejectMatched!: (error: Error) => void;
  private readonly client: GameAlgoMatchmakingClientOptions;
  private readonly options: MatchJoinOptions;

  constructor(client: GameAlgoMatchmakingClientOptions, options: MatchJoinOptions) {
    this.client = client;
    this.options = options;
    this.rttMs = options.rttMs;
    this.matchedPromise = new Promise<MatchedRoom>((resolve, reject) => {
      this.resolveMatched = resolve;
      this.rejectMatched = reject;
    });
    void this.matchedPromise.catch(() => undefined);
    void this.start();
  }

  onMatched(listener: (match: MatchedRoom) => void): () => void {
    this.matchedListeners.add(listener);
    return () => this.matchedListeners.delete(listener);
  }

  onError(listener: (error: Error) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  waitForMatched(): Promise<MatchedRoom> {
    return this.matchedPromise;
  }

  cancel(): void {
    if (this.cancelled || this.finished) return;
    this.cancelled = true;
    this.clearConnectionTimers();
    if (this.socket?.readyState === 1) this.socket.send(JSON.stringify({ type: "cancel" }));
    this.socket?.close(1000, "cancelled");
    this.rejectMatched(multiplayerError("match_cancelled", "match", false));
  }

  private async start(): Promise<void> {
    try {
      const identity = await this.client.identity(this.options.userId, this.options.sessionId);
      this.credentials = await controllerCredentials(this.client, this.options, identity, () => this.cancelled);
      if (this.cancelled) return;
      this.openMatchSocket();
    } catch (error) {
      this.fail(asMultiplayerError(error, "token", "multiplayer_access_token_failed", true));
    }
  }

  private openMatchSocket(): void {
    if (this.cancelled || this.finished || !this.credentials) return;
    const socket = (this.client.socketFactory ?? defaultSocketFactory)(this.credentials.controllerUrl);
    this.socket = socket;
    let attemptFinished = false;
    const failAttempt = (error: GameAlgoMultiplayerError): void => {
      if (attemptFinished || this.cancelled || this.finished || this.socket !== socket) return;
      attemptFinished = true;
      clearTimeout(this.connectionTimer);
      this.connectionTimer = undefined;
      this.stopHeartbeat();
      this.socket = undefined;
      socket.close(1000, "match_retry");
      const retries = boundedInteger(this.options.connectionRetries, 2, 0, 5);
      if (error.retryable && this.connectionAttempt < retries) {
        const delay = boundedInteger(this.options.retryDelayMs, 250, 50, 5_000) * 2 ** this.connectionAttempt;
        this.connectionAttempt += 1;
        this.retryTimer = setTimeout(() => this.openMatchSocket(), Math.min(5_000, delay));
        return;
      }
      this.fail(error);
    };
    this.connectionTimer = setTimeout(() => failAttempt(
      multiplayerError("match_connection_timeout", "match", true),
    ), boundedInteger(this.options.connectionTimeoutMs, 8_000, 1_000, 30_000));
    socket.addEventListener("open", () => {
      if (this.socket !== socket || this.cancelled || this.finished) return;
      clearTimeout(this.connectionTimer);
      this.connectionTimer = undefined;
      socket.send(JSON.stringify({
        type: "join",
        accessToken: this.credentials!.accessToken,
        queueId: this.options.queueId,
        protocolHash: this.options.protocolHash,
        rating: this.options.rating,
        canHost: this.options.canHost !== false,
        foreground: this.options.foreground !== false,
        rttMs: this.rttMs ?? this.options.rttMs,
        deviceScore: this.options.deviceScore,
        profile: this.options.profile,
      }));
      this.startHeartbeat(socket);
    });
    socket.addEventListener("message", (event) => {
      if (this.socket === socket) this.onMessage(String(event.data));
    });
    socket.addEventListener("error", () => {
      if (this.socket === socket) failAttempt(multiplayerError("match_connection_failed", "match", true));
    });
    socket.addEventListener("close", (event) => {
      if (this.socket !== socket) return;
      this.stopHeartbeat();
      if (!this.cancelled && !this.finished && event.code !== 1000) {
        failAttempt(multiplayerError(event.reason || "match_connection_closed", "match", true));
      }
    });
  }

  private startHeartbeat(socket: WebSocket): void {
    this.stopHeartbeat();
    const intervalMs = boundedInteger(this.options.heartbeatIntervalMs, 10_000, 50, 30_000);
    this.heartbeatTimer = setInterval(() => {
      if (this.socket !== socket || socket.readyState !== 1) return;
      try {
        socket.send(JSON.stringify({
          type: "heartbeat",
          sentAt: Date.now(),
          ...(this.rttMs !== undefined ? { rttMs: this.rttMs } : {}),
        }));
      } catch {
        // Ignore transient send errors while socket is closing.
      }
    }, intervalMs);
  }

  private stopHeartbeat(): void {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
  }

  private onMessage(raw: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return this.fail(multiplayerError("invalid_match_message", "match", false));
    }
    if (message.type === "heartbeat_ack") {
      this.rttMs = updateRttEwma(this.rttMs, message.sentAt);
      return;
    }
    if (message.type === "matched") {
      const match = message as unknown as MatchedRoom;
      if (!match.ticket || !match.relayUrl) return this.fail(multiplayerError("invalid_matched_message", "match", false));
      this.finished = true;
      this.clearConnectionTimers();
      this.resolveMatched(match);
      for (const listener of this.matchedListeners) listener(match);
      this.socket?.close(1000, "matched");
      return;
    }
    if (message.type === "error") {
      const code = String(message.code || "match_failed");
      this.fail(multiplayerError(code, "match", retryableMultiplayerCode(code)));
    }
  }

  private fail(error: Error): void {
    if (this.cancelled || this.finished) return;
    this.finished = true;
    this.clearConnectionTimers();
    this.socket?.close(1000, "match_failed");
    this.rejectMatched(error);
    for (const listener of this.errorListeners) listener(error);
  }

  private clearConnectionTimers(): void {
    clearTimeout(this.retryTimer);
    clearTimeout(this.connectionTimer);
    this.stopHeartbeat();
    this.retryTimer = undefined;
    this.connectionTimer = undefined;
  }
}

export type ConnectRoomOptions = {
  socketFactory?: MultiplayerSocketFactory;
  fetchImpl?: typeof fetch;
  reconnect?: boolean;
  reconnectWindowMs?: number;
  connectRetries?: number;
  connectTimeoutMs?: number;
  retryDelayMs?: number;
  hostYieldDelayMs?: number;
  statePublishIntervalMs?: number;
};

export type MultiplayerRoomState = {
  sharedState?: Record<string, unknown>;
  seatState?: Record<string, unknown>;
  stateRevision: number;
};

export type MultiplayerAuthority = "host" | "server";

export type MultiplayerRoomMember = {
  seat: number;
  userId?: string;
  connected: boolean;
  canHost: boolean;
  approved?: boolean;
  teamIndex?: number;
  profile?: PlayerProfile;
};

export type MultiplayerPresenceOptions = {
  /** Minimum send interval in ms (50–1000, default 100). First change after idle sends immediately. */
  intervalMs?: number;
  /** Flush immediately without waiting for the throttle window (e.g. on zone change). */
  immediate?: boolean;
};

export type MultiplayerPresenceEvent = {
  seat: number;
  presence: Record<string, unknown> | null;
  all: ReadonlyMap<number, Record<string, unknown>>;
};

export type MultiplayerEventSendOptions = {
  /** Target recipient(s): `"all"` (default), single `{ seat }`, or multicast `{ seats }`. */
  to?: "all" | { seat: number } | { seats: readonly number[] };
  /** Mark frame as volatile so Relay may drop it under egress pressure without blocking reliable traffic. */
  volatile?: boolean;
};

export type MultiplayerRawSendOptions = {
  /** Host-only recipient routing: `"all"` (default), single `{ seat }`, or multicast `{ seats }`. */
  to?: "all" | { seat: number } | { seats: readonly number[] };
  /** Request reliable delivery with ACK (for non-host peer-to-host frames). */
  reliable?: boolean;
  /** Mark frame as volatile so Relay may drop it under egress pressure without blocking reliable traffic. */
  volatile?: boolean;
};

export type MultiplayerRawMessage = {
  seat: number;
  data: Uint8Array;
  sequence: number;
  reliable: boolean;
  volatile: boolean;
};

export type MultiplayerJoinRequestEvent = {
  seat: number;
  userId?: string;
  profile?: PlayerProfile;
};

export type MultiplayerMemberAdmittedEvent = {
  seat: number;
  userId?: string;
  profile?: PlayerProfile;
};

export type MultiplayerSnapshotUploadOptions = {
  targetSeat?: number;
  ttlMs?: number;
  contentEncoding?: string;
};

export type MultiplayerSnapshotUploadResult = {
  snapshotId: string;
  sizeBytes: number;
  expiresAt: string;
  targetSeat?: number;
};

export type MultiplayerSnapshotDownloadResult = {
  data: Uint8Array;
  contentEncoding?: string;
  expiresAt?: string;
};

export type MultiplayerSnapshotReadyEvent = {
  snapshotId: string;
  fromSeat: number;
  targetSeat?: number;
  sizeBytes: number;
  expiresAt: string;
  contentEncoding?: string;
};

export type MultiplayerRoomStats = {
  txBytes: number;
  rxBytes: number;
  txFrames: number;
  rxFrames: number;
  rateLimitedCount: number;
  rateLimitedByCategory: Record<string, number>;
  rttMs?: number;
  phase: string;
  hostEpoch: number;
};

export type MultiplayerChunkEvent =
  | {
      type: "full" | "delta";
      chunkId: number;
      revision: number;
      data: unknown | Uint8Array;
      rawBinary: boolean;
      volatile: boolean;
    }
  | {
      type: "evict";
      evictedIds: number[];
    };

type RoomEventMap = {
  initialized: Record<string, unknown>;
  input: { seat: number; input: Record<string, unknown>; sequence: number };
  inputAcknowledged: { sequence: number };
  state: MultiplayerRoomState;
  presence: MultiplayerPresenceEvent;
  event: { type: string; payload: Record<string, unknown> };
  raw: MultiplayerRawMessage;
  chunk: MultiplayerChunkEvent;
  peerChanged: { type: string; seat: number; reason?: string };
  joinRequest: MultiplayerJoinRequestEvent;
  memberAdmitted: MultiplayerMemberAdmittedEvent;
  kicked: { reason: string };
  snapshotReady: MultiplayerSnapshotReadyEvent;
  phase: { phase: string };
  paused: { reason?: string };
  resumed: undefined;
  expiring: { remainingMs: number };
  becomeHost: Record<string, unknown> | undefined;
  closed: { reason: string };
  error: Error;
};

export async function connectRoom(
  relayUrl: string,
  ticket: string,
  protocol: MultiplayerProtocol,
  options: ConnectRoomOptions = {},
): Promise<MultiplayerRoom> {
  const room = new MultiplayerRoom(relayUrl, ticket, protocol, options);
  await room.connect();
  return room;
}

export class MultiplayerRoom {
  id = "";
  seat = -1;
  isHost = false;
  authority: MultiplayerAuthority = "host";
  hostEpoch = 0;
  phase = "connecting";
  approved = true;
  requireHostApproval = false;
  allowHostMigration = true;
  features: readonly string[] = [];
  teamIndex?: number;
  rttMs?: number;
  roster: MultiplayerRoomMember[] = [];
  readonly protocolId: string;
  readonly protocolVersion: number;

  get isServerAuthoritative(): boolean {
    return this.authority === "server";
  }

  /** Latest ephemeral presence per seat (self + peers). Pure Relay memory; 0 worker CPU. */
  get presence(): ReadonlyMap<number, Record<string, unknown>> {
    return this.presenceMap;
  }

  private socket?: WebSocket;
  private sessionToken?: string;
  private hostSeat = -1;
  private sequence = 0;
  private stateRevision = 0;
  private closed = false;
  private reconnectEnabled: boolean;
  private reconnectStartedAt?: number;
  private reconnectAttempt = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private visibilityYieldTimer?: ReturnType<typeof setTimeout>;
  private hostYieldPending = false;
  private pendingHostRecovery = false;
  private readonly lastReliableInputSequenceBySeat = new Map<number, number>();
  private reliableInputQueue?: MultiplayerInputQueue;
  private sharedState?: Record<string, unknown>;
  private sharedStateRevision = 0;
  private seatStateRevision = 0;
  private keyTable: string[] = [];
  private lastResyncSentAt = 0;
  private seatState?: Record<string, unknown>;
  private pendingState?: { sharedState: Record<string, unknown>; seatStates?: Record<number, Record<string, unknown>> };
  private stateTimer?: ReturnType<typeof setTimeout>;
  private lastStateSentAt = 0;
  private pendingHostState?: Record<string, unknown>;
  private hostStateTimer?: ReturnType<typeof setTimeout>;
  private lastHostStateSentAt = 0;
  private readonly presenceMap = new Map<number, Record<string, unknown>>();
  private localPresenceValue: Record<string, unknown> | null = null;
  private pendingPresenceBytes?: Uint8Array;
  private pendingPresenceKey: string | null | undefined = undefined;
  private lastSentPresenceKey: string | null = null;
  private presenceDirty = false;
  private presenceTimer?: ReturnType<typeof setTimeout>;
  private lastPresenceSentAt = 0;
  private lastDedupedInputKey?: string;
  private canHostPreference?: boolean;
  private txBytes = 0;
  private rxBytes = 0;
  private txFrames = 0;
  private rxFrames = 0;
  private rateLimitedCount = 0;
  private readonly rateLimitedByCategory = new Map<string, number>();
  private lifecycleAttached = false;
  private readonly onPageHide = (event?: Event): void => {
    clearTimeout(this.visibilityYieldTimer);
    this.visibilityYieldTimer = undefined;
    if (this.closed || this.socket?.readyState !== 1) return;
    const persisted = Boolean((event as { persisted?: unknown } | undefined)?.persisted);
    if (persisted) {
      if (!this.isHost || !this.allowHostMigration || this.phase !== "active") return;
      if (!this.roster.some((member) => member.seat !== this.seat && member.connected && member.canHost)) return;
      try {
        this.yieldHost();
      } catch {
        // Best-effort handoff before bfcache suspend.
      }
      return;
    }
    try {
      if (this.isHost && this.pendingHostState) this.flushHostState();
      this.sendControl({ type: "leave" });
    } catch {
      // Best-effort instant leave during page teardown.
    }
  };
  private readonly onVisibilityChange = (): void => {
    if (typeof document === "undefined") return;
    if (document.visibilityState !== "hidden") {
      clearTimeout(this.visibilityYieldTimer);
      this.visibilityYieldTimer = undefined;
      return;
    }
    if (!this.isHost || !this.allowHostMigration || this.phase !== "active" || this.socket?.readyState !== 1) return;
    if (this.visibilityYieldTimer) return;
    const attemptYield = (): void => {
      this.visibilityYieldTimer = undefined;
      if (typeof document === "undefined" || document.visibilityState !== "hidden") return;
      if (!this.isHost || !this.allowHostMigration || this.phase !== "active" || this.socket?.readyState !== 1) return;
      if (!this.roster.some((member) => member.seat !== this.seat && member.connected && member.canHost)) return;
      try {
        this.yieldHost();
      } catch (error) {
        this.emit("error", asError(error));
      }
    };
    const delayMs = boundedInteger(this.options.hostYieldDelayMs, 1_500, 0, 10_000);
    if (delayMs === 0) attemptYield();
    else this.visibilityYieldTimer = setTimeout(attemptYield, delayMs);
  };
  private readonly listeners = new Map<keyof RoomEventMap, Set<(value: never) => unknown>>();
  private readonly relayUrl: string;
  private readonly ticket: string;
  private readonly protocol: MultiplayerProtocol;
  private readonly options: ConnectRoomOptions;
  private readonly statePublishIntervalMs: number;
  private deflateHistory: Uint8Array = new Uint8Array(0);
  private deflateSeq = 0;

  constructor(
    relayUrl: string,
    ticket: string,
    protocol: MultiplayerProtocol,
    options: ConnectRoomOptions,
  ) {
    this.relayUrl = relayUrl;
    this.ticket = ticket;
    this.protocol = protocol;
    this.options = options;
    this.protocolId = protocol.id;
    this.protocolVersion = protocol.version;
    this.reconnectEnabled = options.reconnect !== false;
    this.statePublishIntervalMs = boundedInteger(options.statePublishIntervalMs, 100, 33, 1_000);
  }

  async connect(): Promise<void> {
    const retries = boundedInteger(this.options.connectRetries, 1, 0, 3);
    let lastError: GameAlgoMultiplayerError | undefined;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        await this.openSocket({ type: "join", ticket: this.ticket, features: [...ROOM_WIRE_FEATURES] });
        return;
      } catch (error) {
        lastError = asMultiplayerError(error, "room_join", "room_connection_failed", true);
        if (!lastError.retryable || attempt >= retries) throw lastError;
        await delay(boundedInteger(this.options.retryDelayMs, 250, 50, 5_000) * 2 ** attempt);
      }
    }
    throw lastError ?? multiplayerError("room_connection_failed", "room_join", true);
  }

  async initialize(initData: Record<string, unknown>): Promise<void> {
    this.requireHost();
    this.sendFrame(MultiplayerMessageType.roomInit, this.protocol.encodeRoomInit(initData), NO_TARGET_SEAT, ROOM_INIT_PAYLOAD_LIMIT_BYTES);
  }

  async ready(): Promise<void> {
    this.sendControl({ type: "ready" });
  }

  createInputQueue(options: InputQueueOptions): MultiplayerInputQueue {
    const delivery = options.delivery ?? "latest";
    if (delivery === "reliable" && this.reliableInputQueue) {
      throw multiplayerError("reliable_input_queue_exists", "input", false);
    }
    const queue = new MultiplayerInputQueue(this, options, () => {
      if (this.reliableInputQueue === queue) this.reliableInputQueue = undefined;
    });
    if (delivery === "reliable") this.reliableInputQueue = queue;
    return queue;
  }

  publishState(value: { sharedState: Record<string, unknown>; seatStates?: Record<number, Record<string, unknown>> }): void {
    this.requireHost();
    if (this.hostYieldPending) return;
    this.pendingState = value;
    const wait = Math.max(0, this.statePublishIntervalMs - (Date.now() - this.lastStateSentAt));
    if (wait === 0) this.flushState();
    else if (!this.stateTimer) this.stateTimer = setTimeout(() => this.flushState(true), wait);
  }

  commitHostState(value: Record<string, unknown>): void {
    this.requireHost();
    if (this.hostYieldPending) return;
    this.pendingHostState = value;
    const wait = Math.max(0, 500 - (Date.now() - this.lastHostStateSentAt));
    if (wait === 0) this.flushHostState();
    else if (!this.hostStateTimer) this.hostStateTimer = setTimeout(() => this.flushHostState(true), wait);
  }

  sendEvent(type: string, payload: Record<string, unknown>, options: MultiplayerEventSendOptions = {}): void {
    this.requireHost();
    if (this.hostYieldPending) return;
    const routing = resolveEventRouting(options);
    if (!routing) return;
    this.sendFrame(
      MultiplayerMessageType.gameEvent,
      this.protocol.encodeEvent(type, payload),
      routing.targetSeat,
      GAME_EVENT_PAYLOAD_LIMIT_BYTES,
      undefined,
      routing.flags,
      routing.targetMask,
    );
  }

  /**
   * Sends a zero-overhead raw binary frame bypassing JSON/schema encoding.
   * - Host calls broadcast/multicast up to 8 KiB (`to`: `"all"` | `{ seat }` | `{ seats }`, `volatile`).
   * - Non-host calls send up to 4 KiB to the Host (`reliable`, `volatile`).
   * Delivered to `onRaw` on receivers supporting `binary1`.
   */
  sendRaw(data: Uint8Array | ArrayBuffer, options: MultiplayerRawSendOptions = {}): number {
    const bytes = toUint8Array(data);
    if (this.isHost) {
      if (this.hostYieldPending) return this.sequence;
      const routing = resolveEventRouting(options);
      if (!routing) return this.sequence;
      const sequence = ++this.sequence;
      this.sendFrame(
        MultiplayerMessageType.gameEvent,
        bytes,
        routing.targetSeat,
        GAME_EVENT_PAYLOAD_LIMIT_BYTES,
        sequence,
        routing.flags | RAW_BINARY_FLAG,
        routing.targetMask,
      );
      return sequence;
    }
    const sequence = ++this.sequence;
    let flags = RAW_BINARY_FLAG;
    if (options.reliable) flags |= RELIABLE_INPUT_FLAG;
    if (options.volatile) flags |= VOLATILE_FLAG;
    this.sendFrame(
      MultiplayerMessageType.inputBatch,
      bytes,
      NO_TARGET_SEAT,
      INPUT_PAYLOAD_LIMIT_BYTES,
      sequence,
      flags,
    );
    return sequence;
  }

  /** Approves a pending guest seat in a `requireHostApproval: true` Host room. */
  admit(seat: number): void {
    this.requireHost();
    if (!Number.isInteger(seat) || seat < 0) throw new Error("invalid_target_seat");
    this.sendControl({ type: "admit", seat, hostEpoch: this.hostEpoch });
  }

  /** Kicks a seat from a Host room (works for both pending and admitted members). */
  kick(seat: number, reason?: string): void {
    this.requireHost();
    if (!Number.isInteger(seat) || seat < 0) throw new Error("invalid_target_seat");
    this.sendControl({
      type: "kick",
      seat,
      hostEpoch: this.hostEpoch,
      ...(typeof reason === "string" && reason.trim() ? { reason: reason.trim() } : {}),
    });
  }

  /**
   * Uploads an ephemeral binary join snapshot (up to 2 MiB) via Relay HTTP channel.
   * Automatically notifies the target seat (or all peers) via WS `snapshot_ready`.
   */
  async uploadSnapshot(
    data: Uint8Array | ArrayBuffer,
    options: MultiplayerSnapshotUploadOptions = {},
  ): Promise<MultiplayerSnapshotUploadResult> {
    this.requireHost();
    if (!this.sessionToken) throw multiplayerError("room_not_connected", "room_active", true);
    const bytes = toUint8Array(data);
    if (bytes.byteLength === 0) throw multiplayerError("empty_snapshot", "room_active", false);
    if (bytes.byteLength > ROOM_SNAPSHOT_MAX_BYTES) throw multiplayerError("snapshot_too_large", "room_active", false);
    const fetchImpl = this.options.fetchImpl ?? defaultFetchImpl();
    const params: string[] = [];
    if (options.targetSeat !== undefined) params.push(`targetSeat=${encodeURIComponent(String(options.targetSeat))}`);
    if (options.ttlMs !== undefined) params.push(`ttlMs=${encodeURIComponent(String(Math.floor(options.ttlMs)))}`);
    if (options.contentEncoding) params.push(`encoding=${encodeURIComponent(options.contentEncoding)}`);
    const query = params.length > 0 ? `?${params.join("&")}` : "";
    const url = relaySnapshotUrl(this.relayUrl, query);
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.sessionToken}`,
      "content-type": "application/octet-stream",
    };
    const response = await fetchImpl(url, {
      method: "POST",
      headers,
      body: bytes as unknown as BodyInit,
    });
    const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) {
      const code = typeof payload.error === "string" ? payload.error : `snapshot_upload_failed_${response.status}`;
      throw multiplayerError(code, "room_active", response.status === 429 || response.status >= 500, undefined, payload);
    }
    this.txBytes += bytes.byteLength;
    return {
      snapshotId: String(payload.snapshotId),
      sizeBytes: Number(payload.sizeBytes ?? bytes.byteLength),
      expiresAt: String(payload.expiresAt ?? ""),
      ...(Number.isSafeInteger(payload.targetSeat) ? { targetSeat: Number(payload.targetSeat) } : {}),
    };
  }

  /** Downloads an ephemeral binary join snapshot from the Relay HTTP channel. */
  async downloadSnapshot(snapshotId: string): Promise<MultiplayerSnapshotDownloadResult> {
    if (!this.sessionToken) throw multiplayerError("room_not_connected", "room_active", true);
    if (!snapshotId || typeof snapshotId !== "string") throw multiplayerError("invalid_snapshot_id", "room_active", false);
    const fetchImpl = this.options.fetchImpl ?? defaultFetchImpl();
    const url = relaySnapshotUrl(this.relayUrl, `/${encodeURIComponent(snapshotId)}`);
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { authorization: `Bearer ${this.sessionToken}` },
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
      const code = typeof payload.error === "string" ? payload.error : `snapshot_download_failed_${response.status}`;
      throw multiplayerError(code, "room_active", response.status === 429 || response.status >= 500, undefined, payload);
    }
    const buf = new Uint8Array(await response.arrayBuffer());
    this.rxBytes += buf.byteLength;
    const contentEncoding = response.headers.get("x-snapshot-encoding") ?? undefined;
    const expiresAt = response.headers.get("x-snapshot-expires-at") ?? undefined;
    return {
      data: buf,
      ...(contentEncoding ? { contentEncoding } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    };
  }

  /** Returns local traffic, frame, RTT, and rate-limit statistics for diagnostics. */
  getStats(): MultiplayerRoomStats {
    const rateLimitedByCategory: Record<string, number> = {};
    for (const [key, count] of this.rateLimitedByCategory) {
      rateLimitedByCategory[key] = count;
    }
    return {
      txBytes: this.txBytes,
      rxBytes: this.rxBytes,
      txFrames: this.txFrames,
      rxFrames: this.rxFrames,
      rateLimitedCount: this.rateLimitedCount,
      rateLimitedByCategory,
      ...(this.rttMs !== undefined ? { rttMs: this.rttMs } : {}),
      phase: this.phase,
      hostEpoch: this.hostEpoch,
    };
  }

  yieldHost(): void {
    this.requireHost();
    if (this.pendingHostState) this.flushHostState();
    clearTimeout(this.stateTimer);
    this.stateTimer = undefined;
    this.pendingState = undefined;
    this.hostYieldPending = true;
    this.sendControl({ type: "host_yield", hostEpoch: this.hostEpoch });
  }

  setHostEligibility(canHost: boolean): void {
    this.canHostPreference = canHost === true;
    this.roster = this.roster.map((member) => member.seat === this.seat ? { ...member, canHost: this.canHostPreference! } : member);
    if (this.socket?.readyState !== 1) return;
    this.sendControl({ type: "host_eligibility", canHost: this.canHostPreference });
    if (!this.canHostPreference && this.isHost && this.allowHostMigration && this.phase === "active"
      && this.roster.some((member) => member.seat !== this.seat && member.connected && member.canHost)) {
      this.yieldHost();
    }
  }

  close(reason = "host_closed"): void {
    if (this.isHost && this.socket?.readyState === 1) this.sendControl({ type: "close_room", hostEpoch: this.hostEpoch, reason });
    this.disconnect({ reconnect: false, reason, skipLeaveMessage: true });
  }

  disconnect(options: { reconnect?: boolean; reason?: string; skipLeaveMessage?: boolean } = {}): void {
    this.reconnectEnabled = options.reconnect === true;
    if (!this.reconnectEnabled) {
      if (!options.skipLeaveMessage && !this.closed && this.socket?.readyState === 1) {
        try {
          if (this.isHost && this.pendingHostState) this.flushHostState();
          this.sendControl({ type: "leave" });
        } catch {
          // Best-effort leave notification before closing socket.
        }
      }
      this.closed = true;
      this.detachLifecycle();
    }
    this.clearTimers(!this.reconnectEnabled);
    this.socket?.close(1000, options.reason ?? "client_disconnect");
  }

  onInitialized(listener: (value: Record<string, unknown>) => void): () => void { return this.on("initialized", listener); }
  onInput(listener: (value: RoomEventMap["input"]) => void): () => void { return this.on("input", listener); }
  onInputAcknowledged(listener: (value: RoomEventMap["inputAcknowledged"]) => void): () => void { return this.on("inputAcknowledged", listener); }
  onState(listener: (value: MultiplayerRoomState) => void): () => void { return this.on("state", listener); }
  onPresence(listener: (value: MultiplayerPresenceEvent) => void): () => void { return this.on("presence", listener); }
  onEvent(listener: (value: RoomEventMap["event"]) => void): () => void { return this.on("event", listener); }
  onRaw(listener: (value: MultiplayerRawMessage) => void): () => void { return this.on("raw", listener); }
  onChunk(listener: (value: MultiplayerChunkEvent) => void): () => void { return this.on("chunk", listener); }
  onPeerChanged(listener: (value: RoomEventMap["peerChanged"]) => void): () => void { return this.on("peerChanged", listener); }
  onJoinRequest(listener: (value: MultiplayerJoinRequestEvent) => void): () => void { return this.on("joinRequest", listener); }
  onMemberAdmitted(listener: (value: MultiplayerMemberAdmittedEvent) => void): () => void { return this.on("memberAdmitted", listener); }
  onKicked(listener: (value: RoomEventMap["kicked"]) => void): () => void { return this.on("kicked", listener); }
  onSnapshotReady(listener: (value: MultiplayerSnapshotReadyEvent) => void): () => void { return this.on("snapshotReady", listener); }
  onPhase(listener: (value: RoomEventMap["phase"]) => void): () => void { return this.on("phase", listener); }
  onPaused(listener: (value: RoomEventMap["paused"]) => void): () => void { return this.on("paused", listener); }
  onResumed(listener: () => void): () => void { return this.on("resumed", listener); }
  onExpiring(listener: (value: RoomEventMap["expiring"]) => void): () => void { return this.on("expiring", listener); }
  onBecomeHost(listener: (hostState: Record<string, unknown> | undefined) => void | Promise<void>): () => void { return this.on("becomeHost", listener); }
  onClosed(listener: (value: RoomEventMap["closed"]) => void): () => void { return this.on("closed", listener); }
  onError(listener: (error: Error) => void): () => void { return this.on("error", listener); }

  /**
   * Publishes ephemeral visual/positional presence (e.g. open-world avatar x/y/zone/pose) via Relay memory.
   * Automatically deduplicates unchanged payloads and throttles updates (default 100ms, leading+trailing).
   * Bypasses L3 QuickJS worker hooks completely (0 worker CPU and does not prevent 30s room hibernation).
   */
  setPresence(value: Record<string, unknown> | null, options: MultiplayerPresenceOptions = {}): void {
    if (this.closed) return;
    if (value === null) {
      clearTimeout(this.presenceTimer);
      this.presenceTimer = undefined;
      this.localPresenceValue = null;
      if (this.seat >= 0) this.presenceMap.delete(this.seat);
      if (this.lastSentPresenceKey === null && !this.presenceDirty) {
        this.pendingPresenceBytes = undefined;
        this.pendingPresenceKey = undefined;
        return;
      }
      this.pendingPresenceBytes = new Uint8Array();
      this.pendingPresenceKey = null;
      this.presenceDirty = true;
      if (this.approved && this.phase === "active" && this.socket?.readyState === 1) {
        this.flushPresence();
      }
      return;
    }
    if (typeof value !== "object" || Array.isArray(value)) {
      throw new Error("invalid_presence_payload");
    }
    const canonical = canonicalJsonString(value);
    const bytes = encodeUtf8(canonical);
    if (bytes.byteLength > PRESENCE_PAYLOAD_LIMIT_BYTES) {
      throw new Error("payload_too_large");
    }
    this.localPresenceValue = value;
    if (this.seat >= 0) this.presenceMap.set(this.seat, value);
    if (canonical === this.lastSentPresenceKey) {
      clearTimeout(this.presenceTimer);
      this.presenceTimer = undefined;
      this.pendingPresenceBytes = undefined;
      this.pendingPresenceKey = undefined;
      this.presenceDirty = false;
      return;
    }
    this.pendingPresenceBytes = bytes;
    this.pendingPresenceKey = canonical;
    this.presenceDirty = true;
    if (!this.approved || this.phase !== "active" || this.socket?.readyState !== 1) return;
    const intervalMs = boundedInteger(options.intervalMs, 100, 50, 1_000);
    const wait = options.immediate === true ? 0 : Math.max(0, intervalMs - (Date.now() - this.lastPresenceSentAt));
    if (wait === 0) {
      this.flushPresence();
    } else if (!this.presenceTimer) {
      this.presenceTimer = setTimeout(() => this.flushPresence(), wait);
    }
  }

  /** Clears this client's presence immediately so peers remove its ephemeral state. */
  clearPresence(): void {
    this.setPresence(null, { immediate: true });
  }

  /**
   * Sends a single discrete input directly (handy for turn-based L3 server-authoritative rooms).
   * Pass `{ dedupe: true }` for idempotent state snapshots so unchanged payloads are skipped.
   * Returns the frame sequence number.
   */
  sendInput(value: Record<string, unknown>, options: { reliable?: boolean; dedupe?: boolean } = {}): number {
    let dedupeKey: string | undefined;
    if (options.dedupe === true) {
      dedupeKey = canonicalJsonString(value);
      if (dedupeKey === this.lastDedupedInputKey) return this.sequence;
    } else {
      this.lastDedupedInputKey = undefined;
    }
    const payload = this.protocol.encodeInput(value);
    const sequence = ++this.sequence;
    this.sendFrame(
      MultiplayerMessageType.inputBatch,
      payload,
      NO_TARGET_SEAT,
      INPUT_PAYLOAD_LIMIT_BYTES,
      sequence,
      options.reliable ? RELIABLE_INPUT_FLAG : 0,
    );
    if (dedupeKey !== undefined) this.lastDedupedInputKey = dedupeKey;
    return sequence;
  }

  sendAggregatedInput(
    value: Record<string, unknown>,
    firstSequence: number,
    lastSequence: number,
    options: { reliable?: boolean } = {},
  ): void {
    const payload = this.protocol.encodeInput(value);
    this.sendFrame(
      MultiplayerMessageType.inputBatch,
      payload,
      NO_TARGET_SEAT,
      INPUT_PAYLOAD_LIMIT_BYTES,
      lastSequence || firstSequence,
      options.reliable ? RELIABLE_INPUT_FLAG : 0,
    );
  }

  private openSocket(authentication: Record<string, unknown>): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = (this.options.socketFactory ?? defaultSocketFactory)(this.relayUrl);
      this.socket = socket;
      // Reset connection-scoped deflate1 history on every join / resume socket.
      this.deflateHistory = new Uint8Array(0);
      this.deflateSeq = 0;
      socket.binaryType = "arraybuffer";
      let welcomed = false;
      let settled = false;
      const rejectJoin = (error: GameAlgoMultiplayerError): void => {
        if (settled || welcomed) return;
        settled = true;
        clearTimeout(connectionTimer);
        socket.close(1000, "room_join_failed");
        reject(error);
      };
      const connectionTimer = setTimeout(() => rejectJoin(
        multiplayerError("room_connection_timeout", "room_join", true),
      ), boundedInteger(this.options.connectTimeoutMs, 8_000, 1_000, 30_000));
      socket.addEventListener("open", () => {
        if (this.socket !== socket) return;
        socket.send(JSON.stringify(authentication));
      });
      socket.addEventListener("message", (event) => {
        if (this.socket !== socket) return;
        if (typeof event.data === "string") {
          let message: Record<string, unknown>;
          try {
            message = JSON.parse(event.data) as Record<string, unknown>;
          } catch (error) {
            if (!welcomed) return rejectJoin(multiplayerError("invalid_room_message", "room_join", false, error));
            return this.emit("error", multiplayerError("invalid_room_message", "room_active", false, error));
          }
          if (message.type === "welcome" && !welcomed) {
            welcomed = true;
            settled = true;
            clearTimeout(connectionTimer);
            this.applyWelcome(message);
            this.attachLifecycle();
            this.startHeartbeat();
            resolve();
          } else if (!welcomed && message.type === "error") {
            const code = String(message.code || "room_connection_failed");
            rejectJoin(multiplayerError(code, "room_join", retryableMultiplayerCode(code), undefined, extractErrorDetails(message)));
          } else {
            void this.onControl(message);
          }
          return;
        }
        if (event.data instanceof ArrayBuffer || Object.prototype.toString.call(event.data) === "[object ArrayBuffer]") {
          void this.onBinary(event.data as ArrayBuffer).catch((error) => this.emit("error", asError(error)));
          return;
        }
        if (ArrayBuffer.isView(event.data)) {
          const view = event.data as ArrayBufferView;
          void this.onBinary(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
            .catch((error) => this.emit("error", asError(error)));
          return;
        }
        const data = typeof Blob !== "undefined" && event.data instanceof Blob
          ? event.data.arrayBuffer()
          : Promise.resolve(event.data as ArrayBuffer);
        void Promise.resolve(data).then((buffer) => {
          if (this.socket === socket) return this.onBinary(buffer);
        }).catch((error) => this.emit("error", asError(error)));
      });
      socket.addEventListener("error", () => {
        if (this.socket !== socket) return;
        if (!welcomed) rejectJoin(multiplayerError("room_connection_failed", "room_join", true));
        else this.emit("error", multiplayerError("room_connection_failed", "room_active", true));
      });
      socket.addEventListener("close", (event) => {
        clearTimeout(connectionTimer);
        if (this.socket !== socket) return;
        this.stopHeartbeat();
        if (!welcomed) {
          rejectJoin(multiplayerError(event.reason || "room_connection_closed", "room_join", true));
          return;
        }
        if (!this.closed && this.reconnectEnabled && this.sessionToken) {
          this.clearTimers(false);
          this.scheduleReconnect();
        } else if (!this.closed) {
          this.clearTimers(true);
          this.emit("closed", { reason: event.reason || "connection_closed" });
        }
      });
    });
  }

  private applyWelcome(message: Record<string, unknown>): void {
    this.id = String(message.roomId);
    this.seat = Number(message.seat);
    this.hostSeat = Number(message.hostSeat);
    this.hostEpoch = Number(message.hostEpoch);
    this.phase = String(message.phase || "joining");
    this.teamIndex = Number.isSafeInteger(message.teamIndex) ? Number(message.teamIndex) : undefined;
    this.roster = parseRoster(message.roster);
    this.authority = message.authority === "server" || this.hostSeat === SERVER_HOST_SEAT ? "server" : "host";
    this.isHost = this.authority === "host" && this.seat === this.hostSeat;
    this.approved = message.approved !== false;
    this.requireHostApproval = message.requireHostApproval === true;
    this.allowHostMigration = this.authority === "host" ? message.allowHostMigration !== false : false;
    this.features = Array.isArray(message.features)
      ? message.features.filter((value): value is string => typeof value === "string")
      : [];
    if (!this.isHost) {
      this.pendingState = undefined;
      this.pendingHostState = undefined;
    }
    this.hostYieldPending = false;
    this.sessionToken = String(message.sessionToken);
    this.keyTable = [];
    this.sharedStateRevision = 0;
    this.seatStateRevision = 0;
    this.lastDedupedInputKey = undefined;
    this.presenceMap.clear();
    if (this.localPresenceValue !== null && this.seat >= 0) {
      this.presenceMap.set(this.seat, this.localPresenceValue);
      const canonical = canonicalJsonString(this.localPresenceValue);
      this.pendingPresenceBytes = encodeUtf8(canonical);
      this.pendingPresenceKey = canonical;
      this.lastSentPresenceKey = null;
      this.presenceDirty = true;
    }
    this.reconnectStartedAt = undefined;
    this.reconnectAttempt = 0;
    this.flushPendingOnActive();
  }

  private async onControl(message: Record<string, unknown>): Promise<void> {
    if (message.type === "key_table") {
      this.applyKeyTableSync(message);
      return;
    }
    if (message.type === "heartbeat_ack") {
      this.rttMs = updateRttEwma(this.rttMs, message.sentAt);
      return;
    }
    if (message.type === "error") {
      const code = String(message.code || "multiplayer_error");
      const details = extractErrorDetails(message);
      if (code === "rate_limited") {
        this.rateLimitedCount += 1;
        const category = typeof details?.category === "string" && details.category ? details.category : "unknown";
        this.rateLimitedByCategory.set(category, (this.rateLimitedByCategory.get(category) ?? 0) + 1);
      }
      if (this.hostYieldPending && (code === "no_host_candidate" || code === "host_state_unavailable" || code === "not_host" || code === "stale_host_epoch" || code === "host_migration_disabled")) {
        this.hostYieldPending = false;
      }
      return this.emit("error", multiplayerError(code, "room_active", retryableMultiplayerCode(code), undefined, details));
    }
    if (message.type === "join_request") {
      const seat = Number(message.seat);
      const userId = typeof message.userId === "string" && message.userId ? message.userId : undefined;
      const profile = message.profile && typeof message.profile === "object" && !Array.isArray(message.profile)
        ? (message.profile as PlayerProfile)
        : undefined;
      if (Number.isSafeInteger(seat) && !this.roster.some((member) => member.seat === seat)) {
        this.roster = [
          ...this.roster,
          { seat, ...(userId ? { userId } : {}), connected: true, canHost: false, approved: false, ...(profile ? { profile } : {}) },
        ];
      }
      return this.emit("joinRequest", { seat, ...(userId ? { userId } : {}), ...(profile ? { profile } : {}) });
    }
    if (message.type === "join_request_cancelled") {
      const seat = Number(message.seat);
      if (Number.isSafeInteger(seat)) {
        this.roster = this.roster.filter((member) => member.seat !== seat || member.approved);
      }
      return;
    }
    if (message.type === "member_admitted") {
      const seat = Number(message.seat);
      const userId = typeof message.userId === "string" && message.userId ? message.userId : undefined;
      const profile = message.profile && typeof message.profile === "object" && !Array.isArray(message.profile)
        ? (message.profile as PlayerProfile)
        : undefined;
      if (seat === this.seat) {
        this.approved = true;
        if (Array.isArray(message.roster)) {
          this.roster = parseRoster(message.roster);
        }
        this.flushPendingOnActive();
      }
      if (Number.isSafeInteger(seat)) {
        if (this.roster.some((member) => member.seat === seat)) {
          this.roster = this.roster.map((member) => member.seat === seat ? { ...member, approved: true } : member);
        } else {
          this.roster = [
            ...this.roster,
            { seat, ...(userId ? { userId } : {}), connected: true, canHost: false, approved: true, ...(profile ? { profile } : {}) },
          ];
        }
      }
      return this.emit("memberAdmitted", { seat, ...(userId ? { userId } : {}), ...(profile ? { profile } : {}) });
    }
    if (message.type === "kicked") {
      const reason = String(message.reason || "kicked");
      this.closed = true;
      this.reconnectEnabled = false;
      this.clearTimers(true);
      this.detachLifecycle();
      this.emit("kicked", { reason });
      this.emit("closed", { reason });
      return;
    }
    if (message.type === "peer_kicked") {
      const seat = Number(message.seat);
      const reason = typeof message.reason === "string" ? message.reason : "kicked";
      this.roster = this.roster.filter((member) => member.seat !== seat);
      if (this.presenceMap.delete(seat)) {
        this.emit("presence", { seat, presence: null, all: this.presenceMap });
      }
      return this.emit("peerChanged", { type: "peer_kicked", seat, reason });
    }
    if (message.type === "snapshot_ready") {
      const snapshotId = typeof message.snapshotId === "string" ? message.snapshotId : "";
      if (!snapshotId) return;
      return this.emit("snapshotReady", {
        snapshotId,
        fromSeat: Number(message.fromSeat ?? this.hostSeat),
        ...(Number.isSafeInteger(message.targetSeat) ? { targetSeat: Number(message.targetSeat) } : {}),
        sizeBytes: Number(message.sizeBytes ?? 0),
        expiresAt: typeof message.expiresAt === "string" ? message.expiresAt : "",
        ...(typeof message.contentEncoding === "string" && message.contentEncoding ? { contentEncoding: message.contentEncoding } : {}),
      });
    }
    if (message.type === "peer_joined" || message.type === "peer_disconnected" || message.type === "peer_reconnected" || message.type === "peer_ready") {
      const reason = typeof message.reason === "string" ? message.reason : undefined;
      if (message.type !== "peer_ready") {
        const seat = Number(message.seat);
        const connected = message.type !== "peer_disconnected";
        const exists = this.roster.some((member) => member.seat === seat);
        if (exists) {
          this.roster = this.roster.map((member) => member.seat === seat
            ? { ...member, connected, ...(reason === "left" ? { canHost: false } : {}) }
            : member);
        } else if (message.type === "peer_joined" && Number.isSafeInteger(seat)) {
          this.roster = [
            ...this.roster,
            {
              seat,
              ...(typeof message.userId === "string" && message.userId ? { userId: message.userId } : {}),
              connected: true,
              canHost: message.canHost === true,
              ...(Number.isSafeInteger(message.teamIndex) ? { teamIndex: Number(message.teamIndex) } : {}),
              ...(message.profile && typeof message.profile === "object" && !Array.isArray(message.profile)
                ? { profile: message.profile as PlayerProfile }
                : {}),
            },
          ];
        }
      }
      if (message.type === "peer_disconnected" && reason === "left") {
        const seat = Number(message.seat);
        if (this.presenceMap.delete(seat)) {
          this.emit("presence", { seat, presence: null, all: this.presenceMap });
        }
      }
      return this.emit("peerChanged", {
        type: String(message.type),
        seat: Number(message.seat),
        ...(reason ? { reason } : {}),
      });
    }
    if (message.type === "room_expiring") {
      const remainingMs = Number(message.remainingMs);
      if (Number.isFinite(remainingMs)) return this.emit("expiring", { remainingMs });
      return;
    }
    if (message.type === "room_phase") {
      this.phase = String(message.phase);
      this.flushPendingOnActive();
      return this.emit("phase", { phase: this.phase });
    }
    if (message.type === "room_paused") return this.emit("paused", { reason: typeof message.reason === "string" ? message.reason : undefined });
    if (message.type === "room_resumed") return this.emit("resumed", undefined);
    if (message.type === "host_changed") {
      this.hostSeat = Number(message.hostSeat);
      this.hostEpoch = Number(message.hostEpoch);
      this.isHost = this.seat === this.hostSeat;
      if (!this.isHost) {
        this.pendingState = undefined;
        this.pendingHostState = undefined;
      }
      this.hostYieldPending = false;
      this.startHeartbeat();
      return;
    }
    if (message.type === "host_migrating") {
      this.hostSeat = Number(message.hostSeat);
      this.hostEpoch = Number(message.hostEpoch);
      this.isHost = this.seat === this.hostSeat;
      if (!this.isHost) {
        this.pendingState = undefined;
        this.pendingHostState = undefined;
      }
      this.hostYieldPending = false;
      this.startHeartbeat();
      return;
    }
    if (message.type === "become_host") {
      this.isHost = true;
      this.hostYieldPending = false;
      this.hostSeat = this.seat;
      this.hostEpoch = Number(message.hostEpoch);
      this.pendingHostRecovery = message.recovery === true;
      this.startHeartbeat();
      if (!this.pendingHostRecovery) await this.emitAsync("becomeHost", undefined);
      return;
    }
    if (message.type === "room_closed") {
      this.closed = true;
      this.reconnectEnabled = false;
      this.clearTimers(true);
      this.detachLifecycle();
      this.emit("closed", { reason: String(message.reason || "room_closed") });
    }
  }

  private async onBinary(value: ArrayBuffer | Uint8Array): Promise<void> {
    this.rxBytes += value.byteLength;
    this.rxFrames += 1;
    const rawFrame = decodeMultiplayerFrame(value);
    return this.handleDecodedFrame(rawFrame, 0);
  }

  private async handleDecodedFrame(rawFrame: ReturnType<typeof decodeMultiplayerFrame>, depth: number): Promise<void> {
    if (rawFrame.type === MultiplayerMessageType.deflateStream) {
      if (depth > 0) throw new Error("nested_deflate_stream");
      const expectedSeq = (this.deflateSeq + 1) & 0xffff;
      let plain: Uint8Array;
      try {
        if (rawFrame.sequence !== expectedSeq) {
          throw new Error(`deflate_seq_mismatch:${rawFrame.sequence}:${expectedSeq}`);
        }
        plain = inflateRawWithDictionary(rawFrame.payload, this.deflateHistory);
        this.deflateSeq = expectedSeq;
        this.deflateHistory = appendDeflateHistory(this.deflateHistory, plain);
      } catch (err) {
        // Trigger clean reconnect/resume with a fresh empty sliding window instead of getting stuck.
        if (this.socket && this.socket.readyState === 1) {
          try {
            this.socket.close(4008, "deflate_desync");
          } catch {
            // Ignore close errors.
          }
        }
        throw err;
      }
      return this.handleDecodedFrame(decodeMultiplayerFrame(plain), depth + 1);
    }
    if (rawFrame.type === MultiplayerMessageType.batch) {
      if (depth > 1) throw new Error("nested_batch_frame");
      const innerFrames = decodeBatchFramePayload(rawFrame.payload);
      for (let i = 0; i < innerFrames.length; i += 1) {
        await this.handleDecodedFrame(decodeMultiplayerFrame(innerFrames[i]), depth + 1);
      }
      return;
    }
    const frame = (rawFrame.flags & COMPRESSED_FLAG) !== 0
      ? { ...rawFrame, flags: rawFrame.flags & ~COMPRESSED_FLAG, payload: gunzipBytes(rawFrame.payload) }
      : rawFrame;
    if (frame.type === MultiplayerMessageType.roomInit) return this.emit("initialized", this.protocol.decodeRoomInit(frame.payload));
    if (frame.type === MultiplayerMessageType.sharedState) {
      const isKeyTable = (frame.flags & KEYTABLE_STATE_FLAG) !== 0;
      const isDelta = (frame.flags & DELTA_STATE_FLAG) !== 0;
      if (!isKeyTable && !isDelta) {
        this.sharedState = this.protocol.decodeSharedState(frame.payload);
        this.sharedStateRevision = frame.stateRevision;
        return this.emitState(frame.stateRevision);
      }
      if (isDelta) {
        if (this.sharedState === undefined || frame.sequence !== this.sharedStateRevision) {
          this.requestResync();
          return;
        }
        let patch: unknown;
        try {
          patch = decodeKeyTableValue(frame.payload, this.keyTable);
        } catch (error) {
          if (error instanceof Error && error.message === "key_table_out_of_sync") {
            this.requestResync();
            return;
          }
          throw error;
        }
        try {
          this.sharedState = applyStatePatch(this.sharedState, patch) as Record<string, unknown>;
        } catch {
          this.requestResync();
          return;
        }
        this.sharedStateRevision = frame.stateRevision;
        return this.emitState(frame.stateRevision);
      }
      let decoded: unknown;
      try {
        decoded = decodeKeyTableValue(frame.payload, this.keyTable);
      } catch (error) {
        if (error instanceof Error && error.message === "key_table_out_of_sync") {
          this.requestResync();
          return;
        }
        throw error;
      }
      this.sharedState = decoded as Record<string, unknown>;
      this.sharedStateRevision = frame.stateRevision;
      return this.emitState(frame.stateRevision);
    }
    if (frame.type === MultiplayerMessageType.seatState) {
      const isKeyTable = (frame.flags & KEYTABLE_STATE_FLAG) !== 0;
      const isDelta = (frame.flags & DELTA_STATE_FLAG) !== 0;
      if (!isKeyTable && !isDelta) {
        this.seatState = this.protocol.decodeSeatState(frame.payload);
        this.seatStateRevision = frame.stateRevision;
        return this.emitState(frame.stateRevision);
      }
      if (isDelta) {
        if (this.seatState === undefined || frame.sequence !== this.seatStateRevision) {
          this.requestResync();
          return;
        }
        let patch: unknown;
        try {
          patch = decodeKeyTableValue(frame.payload, this.keyTable);
        } catch (error) {
          if (error instanceof Error && error.message === "key_table_out_of_sync") {
            this.requestResync();
            return;
          }
          throw error;
        }
        try {
          this.seatState = applyStatePatch(this.seatState, patch) as Record<string, unknown>;
        } catch {
          this.requestResync();
          return;
        }
        this.seatStateRevision = frame.stateRevision;
        return this.emitState(this.sharedStateRevision > 0 ? this.stateRevision : frame.stateRevision);
      }
      let decoded: unknown;
      try {
        decoded = decodeKeyTableValue(frame.payload, this.keyTable);
      } catch (error) {
        if (error instanceof Error && error.message === "key_table_out_of_sync") {
          this.requestResync();
          return;
        }
        throw error;
      }
      this.seatState = decoded as Record<string, unknown>;
      this.seatStateRevision = frame.stateRevision;
      return this.emitState(this.sharedStateRevision > 0 ? this.stateRevision : frame.stateRevision);
    }
    if (frame.type === MultiplayerMessageType.inputBatch) {
      if (!this.isHost || this.hostYieldPending || frame.hostEpoch !== this.hostEpoch) return;
      const reliable = (frame.flags & RELIABLE_INPUT_FLAG) !== 0;
      const isRawBinary = (frame.flags & RAW_BINARY_FLAG) !== 0;
      const previous = this.lastReliableInputSequenceBySeat.get(frame.targetSeat) ?? 0;
      if (!reliable || frame.sequence > previous) {
        if (reliable) this.lastReliableInputSequenceBySeat.set(frame.targetSeat, frame.sequence);
        if (isRawBinary) {
          this.emit("raw", {
            seat: frame.targetSeat,
            data: frame.payload,
            sequence: frame.sequence,
            reliable,
            volatile: (frame.flags & VOLATILE_FLAG) !== 0,
          });
        } else {
          const input = this.protocol.decodeInput(frame.payload);
          this.emit("input", { seat: frame.targetSeat, input, sequence: frame.sequence });
        }
      }
      if (reliable) {
        this.sendFrame(MultiplayerMessageType.inputAck, new Uint8Array(), frame.targetSeat, 0, frame.sequence);
      }
      return;
    }
    if (frame.type === MultiplayerMessageType.inputAck) {
      return this.emit("inputAcknowledged", { sequence: frame.sequence });
    }
    if (frame.type === MultiplayerMessageType.gameEvent) {
      if ((frame.flags & RAW_BINARY_FLAG) !== 0) {
        return this.emit("raw", {
          seat: this.hostSeat,
          data: frame.payload,
          sequence: frame.sequence,
          reliable: false,
          volatile: (frame.flags & VOLATILE_FLAG) !== 0,
        });
      }
      return this.emit("event", this.protocol.decodeEvent(frame.payload));
    }
    if (frame.type === MultiplayerMessageType.presence) {
      const seat = frame.targetSeat;
      if ((frame.flags & PRESENCE_CLEAR_FLAG) !== 0 || frame.payload.byteLength === 0) {
        if (this.presenceMap.delete(seat)) {
          this.emit("presence", { seat, presence: null, all: this.presenceMap });
        }
        return;
      }
      const decoded = decodePresencePayload(frame.payload);
      if (!decoded) return;
      this.presenceMap.set(seat, decoded);
      this.emit("presence", { seat, presence: decoded, all: this.presenceMap });
      return;
    }
    if (frame.type === MultiplayerMessageType.chunkFull || frame.type === MultiplayerMessageType.chunkDelta) {
      const { chunkId, body } = decodeChunkFramePayload(frame.payload);
      const rawBinary = (frame.flags & RAW_BINARY_FLAG) !== 0;
      const data = rawBinary
        ? body
        : (body.byteLength > 0 ? JSON.parse(decodeUtf8(body)) : null);
      this.emit("chunk", {
        type: frame.type === MultiplayerMessageType.chunkFull ? "full" : "delta",
        chunkId,
        revision: frame.stateRevision,
        data,
        rawBinary,
        volatile: (frame.flags & VOLATILE_FLAG) !== 0,
      });
      return;
    }
    if (frame.type === MultiplayerMessageType.chunkEvict) {
      const evictedIds = decodeChunkEvictPayload(frame.payload);
      this.emit("chunk", { type: "evict", evictedIds });
      return;
    }
    if (frame.type === MultiplayerMessageType.hostRecovery) {
      const state = this.protocol.decodeHostState(frame.payload);
      this.pendingHostRecovery = false;
      await this.emitAsync("becomeHost", state);
      this.sendControl({ type: "host_ready", hostEpoch: this.hostEpoch });
    }
  }

  private emitState(stateRevision: number): void {
    this.stateRevision = Math.max(this.stateRevision, stateRevision);
    this.emit("state", { sharedState: this.sharedState, seatState: this.seatState, stateRevision: this.stateRevision });
  }

  private flushPendingOnActive(): void {
    if (this.phase !== "active" || this.closed || this.socket?.readyState !== 1) return;
    if (this.presenceDirty) this.flushPresence();
    if (this.isHost && !this.hostYieldPending) {
      if (this.pendingState) this.flushState(true);
      if (this.pendingHostState) this.flushHostState(true);
    }
  }

  private flushState(fromTimer = false): void {
    clearTimeout(this.stateTimer);
    this.stateTimer = undefined;
    if (!this.pendingState || !this.isHost || this.hostYieldPending || this.closed) return;
    if (this.socket?.readyState !== 1) {
      if (!fromTimer && !this.reconnectEnabled) throw new Error("room_connection_unavailable");
      return;
    }
    const state = this.pendingState;
    try {
      const sharedPayload = this.protocol.encodeSharedState(state.sharedState);
      if (sharedPayload.byteLength > SHARED_STATE_PAYLOAD_LIMIT_BYTES) throw new Error("payload_too_large");
      const seatEntries = Object.entries(state.seatStates ?? {}).map(([seat, value]) => {
        const payload = this.protocol.encodeSeatState(value);
        if (payload.byteLength > SEAT_STATE_PAYLOAD_LIMIT_BYTES) throw new Error("payload_too_large");
        return { seat: Number(seat), payload };
      });
      this.stateRevision += 1;
      this.sendFrame(MultiplayerMessageType.sharedState, sharedPayload, NO_TARGET_SEAT, SHARED_STATE_PAYLOAD_LIMIT_BYTES);
      for (const entry of seatEntries) {
        this.sendFrame(MultiplayerMessageType.seatState, entry.payload, entry.seat, SEAT_STATE_PAYLOAD_LIMIT_BYTES);
      }
      this.pendingState = undefined;
      this.lastStateSentAt = Date.now();
    } catch (error) {
      if (!fromTimer) throw error;
      if (error instanceof Error && error.message === "room_connection_unavailable") return;
      this.pendingState = undefined;
      this.emit("error", asError(error));
    }
  }

  private flushHostState(fromTimer = false): void {
    clearTimeout(this.hostStateTimer);
    this.hostStateTimer = undefined;
    if (!this.pendingHostState || !this.isHost || this.hostYieldPending || this.closed) return;
    if (this.socket?.readyState !== 1) {
      if (!fromTimer && !this.reconnectEnabled) throw new Error("room_connection_unavailable");
      return;
    }
    const state = this.pendingHostState;
    try {
      const payload = this.protocol.encodeHostState(state);
      this.sendFrame(MultiplayerMessageType.hostState, payload, NO_TARGET_SEAT, HOST_STATE_PAYLOAD_LIMIT_BYTES);
      this.pendingHostState = undefined;
      this.lastHostStateSentAt = Date.now();
    } catch (error) {
      if (!fromTimer) throw error;
      if (error instanceof Error && error.message === "room_connection_unavailable") return;
      this.pendingHostState = undefined;
      this.emit("error", asError(error));
    }
  }

  private flushPresence(): void {
    clearTimeout(this.presenceTimer);
    this.presenceTimer = undefined;
    if (!this.presenceDirty || !this.approved || this.closed || this.phase !== "active" || this.socket?.readyState !== 1) return;
    const bytes = this.pendingPresenceBytes;
    const key = this.pendingPresenceKey;
    if (bytes === undefined || key === undefined) {
      this.presenceDirty = false;
      return;
    }
    try {
      this.sendFrame(
        MultiplayerMessageType.presence,
        bytes,
        NO_TARGET_SEAT,
        PRESENCE_PAYLOAD_LIMIT_BYTES,
        undefined,
        key === null ? PRESENCE_CLEAR_FLAG : 0,
      );
      this.lastSentPresenceKey = key;
      this.lastPresenceSentAt = Date.now();
      this.presenceDirty = false;
      this.pendingPresenceBytes = undefined;
      this.pendingPresenceKey = undefined;
    } catch {
      // Keep dirty flag so reconnect/active transition retries automatically.
    }
  }

  private sendFrame(
    type: number,
    payload: Uint8Array,
    targetSeat: number,
    limit: number,
    sequence?: number,
    flags = 0,
    targetMask = 0,
  ): void {
    if (payload.byteLength > limit) throw new Error("payload_too_large");
    if (this.socket?.readyState !== 1) throw new Error("room_connection_unavailable");
    const encoded = encodeMultiplayerFrame({
      type,
      flags,
      targetSeat,
      targetMask,
      hostEpoch: this.hostEpoch,
      sequence: sequence ?? ++this.sequence,
      stateRevision: this.stateRevision,
      payload,
    });
    this.socket.send(encoded);
    this.txBytes += encoded.byteLength;
    this.txFrames += 1;
  }

  private sendControl(message: Record<string, unknown>): void {
    if (this.socket?.readyState !== 1) throw new Error("room_connection_unavailable");
    const encoded = JSON.stringify(message);
    this.socket.send(encoded);
    this.txBytes += encoded.length;
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const interval = this.isHost ? 2_000 : 5_000;
    this.sendHeartbeat();
    this.heartbeatTimer = setInterval(() => this.sendHeartbeat(), interval);
  }

  private sendHeartbeat(): void {
    if (this.socket?.readyState !== 1) return;
    try {
      this.sendControl({
        type: "heartbeat",
        sentAt: Date.now(),
        foreground: typeof document === "undefined" || document.visibilityState !== "hidden",
        ...(this.canHostPreference !== undefined ? { canHost: this.canHostPreference } : {}),
        ...(this.rttMs !== undefined ? { rttMs: this.rttMs } : {}),
      });
    } catch {
      // Ignore transient send errors while socket is closing.
    }
  }

  private stopHeartbeat(): void {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
  }

  private clearTimers(dropPending = false): void {
    this.stopHeartbeat();
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.stateTimer);
    clearTimeout(this.hostStateTimer);
    clearTimeout(this.presenceTimer);
    clearTimeout(this.visibilityYieldTimer);
    this.reconnectTimer = undefined;
    this.stateTimer = undefined;
    this.hostStateTimer = undefined;
    this.presenceTimer = undefined;
    this.visibilityYieldTimer = undefined;
    if (dropPending) {
      this.pendingState = undefined;
      this.pendingHostState = undefined;
      this.pendingPresenceBytes = undefined;
      this.pendingPresenceKey = undefined;
      this.presenceDirty = false;
    }
  }

  private applyKeyTableSync(message: Record<string, unknown>): void {
    const incoming = Array.isArray(message.keys)
      ? message.keys.filter((item): item is string => typeof item === "string")
      : [];
    if (message.reset === true) {
      this.keyTable = incoming;
      return;
    }
    const from = Number(message.from);
    if (Number.isInteger(from) && from === this.keyTable.length) {
      this.keyTable.push(...incoming);
      return;
    }
    this.requestResync();
  }

  private requestResync(): void {
    const now = Date.now();
    if (now - this.lastResyncSentAt < 250 || this.socket?.readyState !== 1) return;
    this.lastResyncSentAt = now;
    try {
      this.sendControl({ type: "resync" });
    } catch {
      // Best-effort resync request.
    }
  }

  private scheduleReconnect(): void {
    const startedAt = this.reconnectStartedAt ?? Date.now();
    this.reconnectStartedAt = startedAt;
    if (Date.now() - startedAt >= (this.options.reconnectWindowMs ?? 30_000)) {
      this.closed = true;
      this.clearTimers(true);
      this.detachLifecycle();
      return this.emit("closed", { reason: "reconnect_expired" });
    }
    const delayMs = Math.min(2_000, 250 * 2 ** this.reconnectAttempt);
    this.reconnectAttempt += 1;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closed || !this.reconnectEnabled || !this.sessionToken) return;
      void this.openSocket({ type: "resume", sessionToken: this.sessionToken, features: [...ROOM_WIRE_FEATURES] }).catch(() => {
        if (!this.closed && this.reconnectEnabled) this.scheduleReconnect();
      });
    }, delayMs);
  }

  private requireHost(): void {
    if (!this.isHost) throw new Error("not_host");
  }

  private attachLifecycle(): void {
    if (this.lifecycleAttached) return;
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", this.onPageHide);
    }
    this.lifecycleAttached = true;
  }

  private detachLifecycle(): void {
    if (!this.lifecycleAttached) return;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", this.onPageHide);
    }
    this.lifecycleAttached = false;
  }

  private on<K extends keyof RoomEventMap>(type: K, listener: (value: RoomEventMap[K]) => unknown): () => void {
    let listeners = this.listeners.get(type);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(type, listeners);
    }
    listeners.add(listener as (value: never) => unknown);
    return () => listeners!.delete(listener as (value: never) => unknown);
  }

  private emit<K extends keyof RoomEventMap>(type: K, value: RoomEventMap[K]): void {
    for (const listener of this.listeners.get(type) ?? []) {
      try { void listener(value as never); } catch (error) { if (type !== "error") this.emit("error", asError(error)); }
    }
  }

  private async emitAsync<K extends keyof RoomEventMap>(type: K, value: RoomEventMap[K]): Promise<void> {
    const results = Array.from(this.listeners.get(type) ?? []).map(async (listener) => listener(value as never));
    try {
      await Promise.all(results);
    } catch (error) {
      this.emit("error", asError(error));
      throw error;
    }
  }
}

export type InputQueueOptions = {
  intervalMs?: number;
  leadingEdge?: boolean;
  maxQueuedInputs?: number;
  delivery?: "latest" | "reliable";
  /**
   * Skip sending when the aggregated payload is identical to the previous sent payload.
   * Defaults to `true` for `delivery: "latest"` (continuous state/movement) so idle frames
   * do not waste worker CPU or block L3 hibernation, and `false` for `delivery: "reliable"`.
   */
  dedupe?: boolean;
  ackTimeoutMs?: number;
  aggregate: (inputs: readonly Record<string, unknown>[]) => Record<string, unknown> | undefined;
  onError?: (error: Error) => void;
};

export class MultiplayerInputQueue {
  private readonly values: Array<{ sequence: number; value: Record<string, unknown> }> = [];
  private inFlight?: {
    values: Array<{ sequence: number; value: Record<string, unknown> }>;
    aggregate: Record<string, unknown>;
    firstSequence: number;
    lastSequence: number;
    nextAttemptAt: number;
  };
  private nextSequence = 0;
  private readonly intervalMs: number;
  private readonly leadingEdge: boolean;
  private lastFlushAt = 0;
  private trailingTimer?: ReturnType<typeof setTimeout>;
  private lastSentKey?: string;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly room: MultiplayerRoom;
  private readonly options: InputQueueOptions;
  private readonly delivery: "latest" | "reliable";
  private readonly dedupe: boolean;
  private readonly unsubscribeAck: () => void;
  private readonly unsubscribePhase: () => void;
  private readonly release: () => void;
  private closed = false;

  constructor(room: MultiplayerRoom, options: InputQueueOptions, release: () => void = () => undefined) {
    this.room = room;
    this.options = options;
    this.release = release;
    this.delivery = options.delivery ?? "latest";
    this.intervalMs = Math.max(16, Math.floor(options.intervalMs ?? 50));
    this.leadingEdge = options.leadingEdge === true;
    this.dedupe = options.dedupe ?? (this.delivery === "latest");
    this.unsubscribeAck = room.onInputAcknowledged(({ sequence }) => this.acknowledge(sequence));
    this.unsubscribePhase = room.onPhase(({ phase }) => {
      if (phase !== "active") {
        this.lastSentKey = undefined;
        return;
      }
      if (this.delivery !== "reliable") return;
      if (this.inFlight) this.inFlight.nextAttemptAt = 0;
      this.flush();
    });
    this.timer = setInterval(() => {
      if (this.leadingEdge && !this.inFlight && Date.now() - this.lastFlushAt < this.intervalMs) return;
      this.flush();
    }, this.intervalMs);
  }

  push(value: Record<string, unknown>): void {
    const maximum = Math.max(1, this.options.maxQueuedInputs ?? 128);
    const queued = this.values.length + (this.inFlight?.values.length ?? 0);
    if (queued >= maximum) {
      if (this.delivery === "reliable") {
        this.options.onError?.(multiplayerError("input_queue_full", "input", true));
        return;
      }
      this.values.shift();
    }
    this.values.push({ sequence: ++this.nextSequence, value });
    if (this.leadingEdge && !this.closed && this.room.phase === "active" && !this.inFlight) {
      const wait = Math.max(0, this.intervalMs - (Date.now() - this.lastFlushAt));
      if (wait === 0) {
        clearTimeout(this.trailingTimer);
        this.trailingTimer = undefined;
        this.flush();
      } else if (!this.trailingTimer) {
        this.trailingTimer = setTimeout(() => {
          this.trailingTimer = undefined;
          this.flush();
        }, wait);
      }
    }
  }

  flush(): void {
    clearTimeout(this.trailingTimer);
    this.trailingTimer = undefined;
    if (this.room.phase !== "active") return;
    if (this.inFlight) {
      if (Date.now() >= this.inFlight.nextAttemptAt) this.transmitReliable(this.inFlight);
      return;
    }
    if (this.values.length === 0) return;
    const pending = this.values.splice(0);
    let result: Record<string, unknown> | undefined;
    try {
      result = this.options.aggregate(pending.map((item) => item.value));
    } catch (error) {
      this.options.onError?.(asError(error));
      return;
    }
    if (!result) return;
    const dedupeKey = this.dedupe ? canonicalJsonString(result) : undefined;
    if (this.dedupe && dedupeKey === this.lastSentKey) return;
    const firstSequence = pending[0].sequence;
    const lastSequence = pending[pending.length - 1].sequence;
    if (this.delivery === "reliable") {
      this.lastFlushAt = Date.now();
      this.inFlight = {
        values: pending,
        aggregate: result,
        firstSequence,
        lastSequence,
        nextAttemptAt: 0,
      };
      if (dedupeKey !== undefined) this.lastSentKey = dedupeKey;
      this.transmitReliable(this.inFlight);
      return;
    }
    try {
      this.room.sendAggregatedInput(result, firstSequence, lastSequence);
      this.lastFlushAt = Date.now();
      if (dedupeKey !== undefined) this.lastSentKey = dedupeKey;
    } catch (error) {
      this.values.unshift(...pending);
      this.options.onError?.(asMultiplayerError(error, "input", "input_send_failed", true));
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.trailingTimer);
    this.trailingTimer = undefined;
    clearInterval(this.timer);
    this.unsubscribeAck();
    this.unsubscribePhase();
    this.inFlight = undefined;
    this.release();
  }

  private transmitReliable(batch: NonNullable<MultiplayerInputQueue["inFlight"]>): void {
    const retryMs = boundedInteger(this.options.ackTimeoutMs, 3_000, 250, 10_000);
    batch.nextAttemptAt = Date.now() + retryMs;
    try {
      this.room.sendAggregatedInput(
        batch.aggregate,
        batch.firstSequence,
        batch.lastSequence,
        { reliable: true },
      );
    } catch (error) {
      this.options.onError?.(asMultiplayerError(error, "input", "input_send_failed", true));
    }
  }

  private acknowledge(sequence: number): void {
    if (!this.inFlight || sequence < this.inFlight.lastSequence) return;
    this.inFlight = undefined;
    this.flush();
  }
}

function defaultFetchImpl(): typeof fetch {
  const fetchImpl = globalThis.fetch?.bind(globalThis);
  if (!fetchImpl) throw new Error("fetchImpl is required");
  return fetchImpl;
}

function defaultSocketFactory(url: string): WebSocket {
  if (typeof WebSocket === "undefined") throw new Error("WebSocket is required");
  return new WebSocket(url);
}

function apiUrl(baseUrl: string, path: string): string {
  const parsed = parseHttpBaseUrl(baseUrl);
  const basePath = parsed.pathname.replace(/\/+$/, "");
  const cleanPath = path.replace(/^\/+/, "");
  return `${parsed.origin}${basePath}/${cleanPath}`;
}

async function controllerCredentials(
  client: GameAlgoMatchmakingClientOptions,
  options: LobbyAuthOptions,
  identity: { userId: string; sessionId: string },
  cancelled?: () => boolean,
): Promise<{ accessToken: string; controllerUrl: string }> {
  if (cancelled?.()) throw multiplayerError("match_cancelled", "match", false);
  const explicitControllerUrl = options.controllerUrl ?? client.controllerUrl;
  if (options.accessToken && (options.useCloudToken || options.cloudToken !== undefined)) {
    throw multiplayerError("multiplayer_conflicting_credentials", "token", false);
  }
  if (options.accessToken && explicitControllerUrl) {
    return { accessToken: options.accessToken, controllerUrl: explicitControllerUrl };
  }
  // Retry a transient API failure with the same credential. Do not restart anonymous
  // negotiation or resolve a different host account in the middle of a join.
  const issue = (token?: string) => {
    const send = () => issueControllerToken(client, options, identity, token);
    return cancelled ? retryOperation(
      send, boundedInteger(options.connectionRetries, 2, 0, 5),
      boundedInteger(options.retryDelayMs, 250, 50, 5_000), cancelled,
    ) : send();
  };
  if (options.cloudToken !== undefined) {
    const token = typeof options.cloudToken === "string" ? options.cloudToken.trim() : "";
    if (!token) throw multiplayerError("cloud_token_invalid", "token", false);
    return issue(token);
  }
  if (!options.useCloudToken) {
    try {
      return await issue();
    } catch (error) {
      // Don't prompt for login on generic 401s, invalid game keys, or transport failures.
      if (options.useCloudToken === false || !(error instanceof GameAlgoMultiplayerError)
        || error.code !== "multiplayer_cloud_token_required") throw error;
    }
  }
  if (cancelled?.()) throw multiplayerError("match_cancelled", "match", false);
  const session = await client.cloudSession?.(false);
  if (!session?.token || !session.ownerId) throw multiplayerError("multiplayer_cloud_token_required", "token", false);
  try {
    return await issue(session.token);
  } catch (error) {
    if (cancelled?.() || !(error instanceof GameAlgoMultiplayerError) || error.code !== "cloud_token_invalid") throw error;
    const next = await client.cloudSession?.(true);
    if (!next?.token || next.ownerId !== session.ownerId) throw error;
    return issue(next.token);
  }
}

async function issueControllerToken(
  client: GameAlgoMatchmakingClientOptions,
  options: LobbyAuthOptions,
  identity: { userId: string; sessionId: string },
  cloudToken?: string,
): Promise<{ accessToken: string; controllerUrl: string }> {
  const url = apiUrl(client.apiBaseUrl, "/v1/multiplayer/access-token");
  const fetchImpl = client.fetchImpl ?? defaultFetchImpl();
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      "content-type": "application/json", "X-GameAlgo-Key": client.gameKey,
      ...(cloudToken ? { "X-GameAlgo-Cloud-Token": cloudToken } : {}),
    },
    // An explicit userId is an assertion. Never submit the device ID as the cloud identity.
    body: JSON.stringify({ userId: cloudToken ? options.userId : identity.userId, sessionId: identity.sessionId, region: options.region }),
  });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      let code: unknown;
      try { code = (await response.json())?.error; } catch { /* preserve the existing HTTP error */ }
      if ((response.status === 401 && (code === "multiplayer_cloud_token_required" || code === "cloud_token_invalid"))
        || (response.status === 403 && (code === "multiplayer_identity_mismatch" || code === "multiplayer_player_banned"))) {
        throw multiplayerError(code, "token", false);
      }
    }
    throw multiplayerError(
      `multiplayer_access_token_failed_${response.status}`,
      "token",
      response.status === 408 || response.status === 429 || response.status >= 500,
    );
  }
  const payload = await response.json() as { accessToken?: unknown; controllerUrl?: unknown; cloudVerified?: boolean };
  if (cloudToken && payload.cloudVerified !== true) throw multiplayerError("multiplayer_cloud_unverified", "token", false);
  if (typeof payload.accessToken !== "string") throw multiplayerError("multiplayer_access_token_missing", "token", false);
  const controllerUrl = typeof payload.controllerUrl === "string" ? payload.controllerUrl : client.controllerUrl;
  if (!controllerUrl) throw multiplayerError("multiplayer_controller_url_missing", "token", false);
  return { accessToken: payload.accessToken, controllerUrl };
}

function controllerHttpUrl(controllerUrl: string): string {
  let normalized = controllerUrl.trim();
  if (/^ws:\/\//i.test(normalized)) normalized = `http://${normalized.slice(5)}`;
  else if (/^wss:\/\//i.test(normalized)) normalized = `https://${normalized.slice(6)}`;
  else if (!/^https?:\/\//i.test(normalized)) throw new Error("invalid multiplayer controller URL");
  const parsed = parseHttpBaseUrl(normalized);
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function multiplayerError(
  code: string,
  phase: MultiplayerErrorPhase,
  retryable: boolean,
  cause?: unknown,
  details?: Record<string, unknown>,
): GameAlgoMultiplayerError {
  return new GameAlgoMultiplayerError(code, phase, { retryable, cause, details });
}

function extractErrorDetails(message: Record<string, unknown>): Record<string, unknown> | undefined {
  const details: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(message)) {
    if (key === "type" || key === "code" || value === undefined) continue;
    details[key] = value;
  }
  return Object.keys(details).length > 0 ? details : undefined;
}

function parseRoster(raw: unknown): MultiplayerRoomMember[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((value) => {
    if (typeof value !== "object" || value === null) return [];
    const item = value as Record<string, unknown>;
    if (!Number.isSafeInteger(item.seat)) return [];
    return [{
      seat: Number(item.seat),
      ...(typeof item.userId === "string" && item.userId ? { userId: item.userId } : {}),
      connected: item.connected === true,
      canHost: item.canHost === true,
      approved: item.approved !== false,
      ...(Number.isSafeInteger(item.teamIndex) ? { teamIndex: Number(item.teamIndex) } : {}),
      ...(item.profile && typeof item.profile === "object" && !Array.isArray(item.profile)
        ? { profile: item.profile as PlayerProfile }
        : {}),
    }];
  });
}

function resolveEventRouting(
  options: MultiplayerEventSendOptions,
): { targetSeat: number; targetMask: number; flags: number } | null {
  const volatileFlag = options.volatile === true ? VOLATILE_FLAG : 0;
  const seats = typeof options.to === "object" && options.to !== null && "seats" in options.to ? options.to.seats : undefined;
  if (seats !== undefined) {
    if (seats.length === 0) return null;
    const targetMask = seatsToBitmask(seats);
    if (targetMask === 0) return null;
    return { targetSeat: NO_TARGET_SEAT, targetMask, flags: MULTICAST_MASK_FLAG | volatileFlag };
  }
  const targetSeat = typeof options.to === "object" && options.to !== null && "seat" in options.to
    ? options.to.seat
    : NO_TARGET_SEAT;
  return { targetSeat, targetMask: 0, flags: volatileFlag };
}

function toUint8Array(data: Uint8Array | ArrayBuffer): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer || Object.prototype.toString.call(data) === "[object ArrayBuffer]") {
    return new Uint8Array(data);
  }
  throw new Error("invalid_binary_payload");
}

function relaySnapshotUrl(relayUrl: string, suffix: string): string {
  let normalized = relayUrl.trim();
  if (/^ws:\/\//i.test(normalized)) normalized = `http://${normalized.slice(5)}`;
  else if (/^wss:\/\//i.test(normalized)) normalized = `https://${normalized.slice(6)}`;
  else if (!/^https?:\/\//i.test(normalized)) throw new Error("invalid multiplayer relay URL");
  const parsed = parseHttpBaseUrl(normalized);
  const basePath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${basePath}/snapshots${suffix}`;
}

function asMultiplayerError(
  error: unknown,
  phase: MultiplayerErrorPhase,
  fallbackCode: string,
  retryable: boolean,
): GameAlgoMultiplayerError {
  if (error instanceof GameAlgoMultiplayerError) return error;
  const code = error instanceof Error && /^[a-z][a-z0-9_]{1,127}$/.test(error.message)
    ? error.message
    : fallbackCode;
  return multiplayerError(code, phase, retryable, error);
}

function retryableMultiplayerCode(code: string): boolean {
  return new Set([
    "match_connection_failed",
    "match_connection_closed",
    "match_connection_timeout",
    "lobby_connection_failed",
    "lobby_connection_closed",
    "lobby_connection_timeout",
    "lobby_member_disconnected",
    "relay_unavailable",
    "relay_draining",
    "room_not_active",
    "room_connection_failed",
    "room_connection_closed",
    "room_connection_timeout",
    "host_unavailable",
    "heartbeat_timeout",
  ]).has(code);
}

function updateRttEwma(current: number | undefined, sentAt: unknown): number | undefined {
  if (typeof sentAt !== "number" || !Number.isFinite(sentAt)) return current;
  const sample = Math.max(0, Math.min(60_000, Date.now() - sentAt));
  return current === undefined ? Math.round(sample) : Math.round(current * 0.7 + sample * 0.3);
}

function boundedInteger(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.floor(value!)));
}

async function retryOperation<T>(
  operation: () => Promise<T>,
  retries: number,
  delayMs: number,
  cancelled: () => boolean,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (cancelled()) throw multiplayerError("match_cancelled", "match", false);
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      const typed = asMultiplayerError(error, "token", "multiplayer_access_token_failed", true);
      if (!typed.retryable || attempt >= retries) throw typed;
      await delay(Math.min(5_000, delayMs * 2 ** attempt));
    }
  }
  throw asMultiplayerError(lastError, "token", "multiplayer_access_token_failed", true);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function canonicalJsonString(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonString(item === undefined ? null : item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const v = obj[key];
    if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJsonString(v)}`);
  }
  return `{${parts.join(",")}}`;
}

function decodePresencePayload(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const text = typeof TextDecoder !== "undefined"
      ? new TextDecoder("utf-8", { fatal: true }).decode(bytes)
      : decodeUtf8Fallback(bytes);
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function decodeUtf8Fallback(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const b0 = bytes[i++];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++];
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      const b3 = bytes[i++];
      const cp = (((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f)) - 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else {
      out += "\ufffd";
    }
  }
  return out;
}
