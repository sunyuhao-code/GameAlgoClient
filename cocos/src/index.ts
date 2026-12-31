import type * as LiveOps from "../../rest-api/src/liveops.ts";
import {
  extractAdTrackId,
  GamePropelTapTapH5Client,
  type GameAlgoRewardVideoCloseResult,
  type GamePropelTapTapH5ClientOptions,
} from "../../taptap-h5/src/index.ts";
import { GameAlgoWechatClient, type GameAlgoWechatClientOptions } from "../../wechat/src/index.ts";
import { getWechatHost, type WechatHost } from "../../wechat/src/host.ts";
import { GameAlgoWechatTransport } from "../../wechat/src/transport.ts";
import { GamePropelDouyinClient, type GamePropelDouyinClientOptions } from "../../douyin/src/index.ts";
import { getDouyinHost, type DouyinHost } from "../../douyin/src/host.ts";
import { GamePropelDouyinTransport } from "../../douyin/src/transport.ts";
import type { RewardAdSpace, RewardAdSpaceOptions } from "../../rest-api/src/reward-video-manager.ts";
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
  ConfigResponse,
  ContextIdentifierResponse,
  CurrencySource,
  FetchConfigOptions,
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
  UserAttributionInput,
  UserAttributionResponse,
} from "../../rest-api/src/types.ts";
import {
  connectRoom as baseConnectRoom,
  GameAlgoMatchmakingClient,
  type ConnectRoomOptions,
  type MultiplayerRoom,
  type MultiplayerSocketFactory,
} from "../../taptap-h5/src/multiplayer.ts";
import type { MultiplayerProtocol } from "../../taptap-h5/src/multiplayer-protocol.ts";
import {
  CocosNativeClient,
  type CocosConfigReaderView,
  type CocosDDAControllerView,
  type CocosExperimentExecutorView,
  type CocosNativeRewardedAdAdapter,
  type CocosTrackerView,
} from "./native-client.ts";
import type { CocosNativeTransport } from "./native-bridge.ts";
import { resolveCocosSocketFactory } from "./multiplayer-socket.ts";
import {
  buildCocosDeviceMetadata,
  detectCocosTarget,
  subscribeCocosLifecycle,
  type CocosEngineContext,
  type CocosRuntimeTarget,
  type CocosTargetSelection,
} from "./runtime.ts";

export const GAMEPROPEL_COCOS_SDK_VERSION = "2.2.0";
export const GAMEALGO_COCOS_SDK_VERSION = GAMEPROPEL_COCOS_SDK_VERSION;

export interface CocosCapabilities {
  readonly config: boolean;
  readonly parameterExperiments: boolean;
  readonly remoteScripts: boolean;
  readonly rewardedAds: boolean;
  readonly cloudSave: boolean;
  readonly leaderboards: boolean;
  readonly liveOps: boolean;
  readonly multiplayer: boolean;
  readonly nativeBridge: boolean;
}

export type GamePropelCocosAdSpace = RewardAdSpace;
export type GamePropelCocosAdSpaceOptions = RewardAdSpaceOptions;
export type GamePropelCocosRewardVideoCloseResult = GameAlgoRewardVideoCloseResult;

export interface GamePropelCocosClientOptions {
  baseUrl: string;
  gameKey: string;
  experimentIntegrationVersion: number;
  /** Target export runtime. Defaults to `"auto"` (detects Native Android/iOS, WeChat, Douyin, TapTap H5 / Web). */
  target?: CocosTargetSelection;
  /** Optional Cocos Creator 3.x module references (`import { sys, game, native, VERSION } from 'cc'`). */
  cocos?: CocosEngineContext;
  appVersion?: string;
  userId?: string;
  accountUserId?: string;
  accountUserCreatedAt?: string;
  isDebug?: boolean;
  isOldUser?: boolean;
  enableLogging?: boolean;
  device?: Record<string, JsonValue>;
  /** Subscribe to Cocos `game.EVENT_HIDE` / `game.EVENT_SHOW` for extra flush safety on Web/H5. Default `true`. */
  autoLifecycle?: boolean;
  autoSessionLifecycle?: boolean;
  requestTimeoutMs?: number;
  eventFlushIntervalMs?: number;
  eventMaxBatchSize?: number;
  eventMaxBatchBytes?: number;
  eventQueueLimit?: number;
  preloadConfigFiles?: boolean | string[];
  fetchImpl?: typeof fetch;
  /** Optional TapTap H5 / Web client overrides. */
  taptap?: Partial<GamePropelTapTapH5ClientOptions>;
  /** Optional WeChat mini-game host override (`wx`) or WeChat-specific options. */
  wx?: WechatHost;
  wechatLoginTimeoutMs?: number;
  /** Optional Douyin mini-game host override (`tt`) or Douyin-specific options. */
  tt?: DouyinHost;
  douyinAdTimeoutMs?: number;
  /** Optional Native Android/iOS JSB transport override (primarily for tests or custom native bridges). */
  nativeTransport?: CocosNativeTransport;
  /** Optional Native Android/iOS rewarded video adapter (e.g. TopOn / MAX / TapADN bridge). */
  nativeAdAdapter?: CocosNativeRewardedAdAdapter;
  /** Optional custom multiplayer Match Controller WebSocket URL. */
  multiplayerControllerUrl?: string;
  /** Optional custom WebSocket factory for multiplayer rooms and matchmaking. */
  multiplayerSocketFactory?: MultiplayerSocketFactory;
}

type JsHostDelegate = GamePropelTapTapH5Client | GameAlgoWechatClient | GamePropelDouyinClient;
type UnderlyingDelegate = JsHostDelegate | CocosNativeClient;

function createMiniGameMultiplayer(
  delegate: GameAlgoWechatClient | GamePropelDouyinClient,
  options: GamePropelCocosClientOptions,
  fetchImpl: typeof fetch,
): GameAlgoMatchmakingClient {
  const socketFactory = resolveCocosSocketFactory({
    explicit: options.multiplayerSocketFactory,
    wx: options.wx,
    tt: options.tt,
  });
  return new GameAlgoMatchmakingClient({
    apiBaseUrl: options.baseUrl,
    gameKey: options.gameKey,
    controllerUrl: options.multiplayerControllerUrl,
    fetchImpl,
    socketFactory,
    identity: async () => {
      const id = await delegate.userIdentity();
      return { userId: id.userId, sessionId: delegate.tracker.currentSessionId() };
    },
  });
}

function createCapabilities(target: CocosRuntimeTarget, options: GamePropelCocosClientOptions): CocosCapabilities {
  if (target === "android" || target === "ios") {
    return Object.freeze({
      config: true,
      parameterExperiments: true,
      remoteScripts: true,
      rewardedAds: Boolean(options.nativeAdAdapter),
      cloudSave: true,
      leaderboards: true,
      liveOps: true,
      multiplayer: true,
      nativeBridge: true,
    });
  }
  return Object.freeze({
    config: true,
    parameterExperiments: true,
    remoteScripts: false,
    rewardedAds: true,
    cloudSave: true,
    leaderboards: true,
    liveOps: true,
    multiplayer: true,
    nativeBridge: false,
  });
}

/**
 * Unified GameGrowth SDK for Cocos Creator 3.x across TapTap H5 / Web,
 * WeChat Mini Game, Douyin Mini Game, and Native Android / iOS (JSB).
 */
export class GamePropelCocosClient {
  readonly target: CocosRuntimeTarget;
  readonly capabilities: CocosCapabilities;
  readonly multiplayer: GameAlgoMatchmakingClient;
  readonly matchmaking: GameAlgoMatchmakingClient;

  private readonly delegate: UnderlyingDelegate;
  private readonly releaseLifecycle: () => void;
  private closed = false;

  constructor(options: GamePropelCocosClientOptions) {
    this.target = detectCocosTarget({
      target: options.target,
      cocos: options.cocos,
      wx: options.wx,
      tt: options.tt,
    });
    this.capabilities = createCapabilities(this.target, options);

    const device = buildCocosDeviceMetadata(options.device, options.cocos);

    if (this.target === "android" || this.target === "ios") {
      const nativeClient = new CocosNativeClient(this.target, {
        baseUrl: options.baseUrl,
        gameKey: options.gameKey,
        experimentIntegrationVersion: options.experimentIntegrationVersion,
        appVersion: options.appVersion,
        accountUserId: options.accountUserId,
        accountUserCreatedAt: options.accountUserCreatedAt,
        isDebug: options.isDebug,
        isOldUser: options.isOldUser,
        enableLogging: options.enableLogging,
        device,
        cocos: options.cocos,
        nativeTransport: options.nativeTransport,
        fetchImpl: options.fetchImpl,
        multiplayerControllerUrl: options.multiplayerControllerUrl,
        multiplayerSocketFactory: options.multiplayerSocketFactory,
        nativeAdAdapter: options.nativeAdAdapter,
      }, GAMEPROPEL_COCOS_SDK_VERSION);
      this.delegate = nativeClient;
      this.multiplayer = nativeClient.multiplayer;
      this.matchmaking = this.multiplayer;
      this.releaseLifecycle = () => undefined;
      return;
    }

    if (this.target === "wechat") {
      const wxHost = getWechatHost(options.wx);
      const wechatOptions: GameAlgoWechatClientOptions = {
        baseUrl: options.baseUrl,
        gameKey: options.gameKey,
        experimentIntegrationVersion: options.experimentIntegrationVersion,
        appVersion: options.appVersion,
        userId: options.userId,
        accountUserId: options.accountUserId,
        accountUserCreatedAt: options.accountUserCreatedAt,
        isDebug: options.isDebug,
        isOldUser: options.isOldUser,
        device,
        wx: wxHost,
        requestTimeoutMs: options.requestTimeoutMs,
        autoLifecycle: options.autoLifecycle,
        autoSessionLifecycle: options.autoSessionLifecycle,
        wechatLoginTimeoutMs: options.wechatLoginTimeoutMs,
        eventFlushIntervalMs: options.eventFlushIntervalMs,
        eventMaxBatchSize: options.eventMaxBatchSize,
        eventMaxBatchBytes: options.eventMaxBatchBytes,
        eventQueueLimit: options.eventQueueLimit,
        preloadConfigFiles: options.preloadConfigFiles,
        logger: options.enableLogging ? undefined : false,
      };
      const wechatClient = GameAlgoWechatClient.init(wechatOptions);
      const transport = new GameAlgoWechatTransport(wxHost, options.requestTimeoutMs);
      this.delegate = wechatClient;
      this.multiplayer = createMiniGameMultiplayer(
        wechatClient,
        options,
        (options.fetchImpl ?? transport.fetch) as unknown as typeof fetch,
      );
      this.matchmaking = this.multiplayer;
      this.releaseLifecycle = () => undefined;
      return;
    }

    if (this.target === "douyin") {
      const ttHost = getDouyinHost(options.tt);
      const douyinOptions: GamePropelDouyinClientOptions = {
        baseUrl: options.baseUrl,
        gameKey: options.gameKey,
        experimentIntegrationVersion: options.experimentIntegrationVersion,
        appVersion: options.appVersion,
        userId: options.userId,
        accountUserId: options.accountUserId,
        accountUserCreatedAt: options.accountUserCreatedAt,
        isDebug: options.isDebug,
        isOldUser: options.isOldUser,
        device,
        tt: ttHost,
        requestTimeoutMs: options.requestTimeoutMs,
        adTimeoutMs: options.douyinAdTimeoutMs,
        autoLifecycle: options.autoLifecycle,
        autoSessionLifecycle: options.autoSessionLifecycle,
        eventFlushIntervalMs: options.eventFlushIntervalMs,
        eventMaxBatchSize: options.eventMaxBatchSize,
        eventMaxBatchBytes: options.eventMaxBatchBytes,
        eventQueueLimit: options.eventQueueLimit,
        preloadConfigFiles: options.preloadConfigFiles,
        logger: options.enableLogging ? undefined : false,
      };
      const douyinClient = GamePropelDouyinClient.init(douyinOptions);
      const transport = new GamePropelDouyinTransport(ttHost, options.requestTimeoutMs);
      this.delegate = douyinClient;
      this.multiplayer = createMiniGameMultiplayer(
        douyinClient,
        options,
        (options.fetchImpl ?? transport.fetch) as unknown as typeof fetch,
      );
      this.matchmaking = this.multiplayer;
      this.releaseLifecycle = () => undefined;
      return;
    }

    // TapTap H5 / Web target
    const h5Options: GamePropelTapTapH5ClientOptions = {
      ...options.taptap,
      baseUrl: options.baseUrl,
      gameKey: options.gameKey,
      experimentIntegrationVersion: options.experimentIntegrationVersion,
      appVersion: options.appVersion ?? options.taptap?.appVersion,
      userId: options.userId ?? options.taptap?.userId,
      accountUserId: options.accountUserId ?? options.taptap?.accountUserId,
      accountUserCreatedAt: options.accountUserCreatedAt ?? options.taptap?.accountUserCreatedAt,
      isDebug: options.isDebug ?? options.taptap?.isDebug,
      isOldUser: options.isOldUser ?? options.taptap?.isOldUser,
      device,
      fetchImpl: options.fetchImpl ?? options.taptap?.fetchImpl,
      eventFlushIntervalMs: options.eventFlushIntervalMs ?? options.taptap?.eventFlushIntervalMs,
      eventMaxBatchSize: options.eventMaxBatchSize ?? options.taptap?.eventMaxBatchSize,
      eventMaxBatchBytes: options.eventMaxBatchBytes ?? options.taptap?.eventMaxBatchBytes,
      eventQueueLimit: options.eventQueueLimit ?? options.taptap?.eventQueueLimit,
      preloadConfigFiles: options.preloadConfigFiles ?? options.taptap?.preloadConfigFiles,
      autoSessionLifecycle: options.autoSessionLifecycle ?? options.taptap?.autoSessionLifecycle,
      multiplayerControllerUrl: options.multiplayerControllerUrl ?? options.taptap?.multiplayerControllerUrl,
      logger: options.enableLogging ? undefined : (options.taptap?.logger ?? false),
    };
    const h5Client = GamePropelTapTapH5Client.init(h5Options);
    this.delegate = h5Client;
    this.multiplayer = options.multiplayerSocketFactory
      ? new GameAlgoMatchmakingClient({
        apiBaseUrl: options.baseUrl,
        gameKey: options.gameKey,
        controllerUrl: options.multiplayerControllerUrl ?? options.taptap?.multiplayerControllerUrl,
        fetchImpl: (options.fetchImpl ?? options.taptap?.fetchImpl ?? fetch.bind(globalThis)) as unknown as typeof fetch,
        socketFactory: options.multiplayerSocketFactory,
        identity: async () => {
          const id = await h5Client.userIdentity();
          return { userId: id.userId, sessionId: h5Client.tracker.currentSessionId() };
        },
      })
      : h5Client.matchmaking;
    this.matchmaking = this.multiplayer;

    this.releaseLifecycle = options.autoLifecycle === false
      ? () => undefined
      : subscribeCocosLifecycle(options.cocos, {
        onHide: () => {
          if (!this.closed) void h5Client.flush().catch(() => undefined);
        },
        onShow: () => {
          if (!this.closed) void h5Client.flush().catch(() => undefined);
        },
      });
  }

  static init(options: GamePropelCocosClientOptions): GamePropelCocosClient {
    return new GamePropelCocosClient(options);
  }

  /** Access the underlying platform-specific client when host-specific advanced APIs are needed. */
  get underlying(): UnderlyingDelegate {
    return this.delegate;
  }

  get config(): CocosConfigReaderView {
    return this.delegate.config as CocosConfigReaderView;
  }

  get tracker(): CocosTrackerView {
    return this.delegate.tracker as unknown as CocosTrackerView;
  }

  waitForReady(timeoutMs = 5_000): Promise<boolean> {
    return this.delegate.waitForReady(timeoutMs);
  }

  async refresh(options: FetchConfigOptions & { preloadConfigFiles?: boolean | string[] } = {}): Promise<ConfigResponse | void> {
    if (this.delegate instanceof CocosNativeClient) {
      return this.delegate.refresh(options);
    }
    return this.delegate.fetchConfig(options);
  }

  async newSession(sessionId?: string): Promise<void> {
    if (this.delegate instanceof CocosNativeClient) {
      await this.delegate.newSession(sessionId);
      return;
    }
    this.delegate.tracker.newSession(sessionId);
    await this.delegate.fetchConfig({ forceRefresh: true });
  }

  flush(): Promise<void> {
    return this.delegate.flush();
  }

  getForegroundTimeMs(): number {
    return this.delegate.getForegroundTimeMs();
  }

  userIdentity(explicitUserId?: string): Promise<GameAlgoUserIdentity> {
    if (this.delegate instanceof CocosNativeClient) {
      return this.delegate.userIdentity();
    }
    return this.delegate.userIdentity(explicitUserId);
  }

  executor(key: string): CocosExperimentExecutorView {
    return this.delegate.executor(key) as unknown as CocosExperimentExecutorView;
  }

  dda(key: string): CocosDDAControllerView {
    return this.delegate.dda(key) as unknown as CocosDDAControllerView;
  }

  // --- Convenience telemetry shortcuts ---
  trackAdOffer(adPlacementId: string, payload: JsonValue = {}): boolean {
    return this.tracker.trackAdOffer(adPlacementId, payload);
  }

  /**
   * Track a native rewarded video ad close event (`ad_view`).
   * On TapTap H5 / Web, call this inside your native `ad.onClose(res)` callback.
   */
  trackRewardAdClose(
    adPlacementId: string,
    closeResult?: GamePropelCocosRewardVideoCloseResult | unknown,
    payload: Record<string, JsonValue> = {},
  ): boolean {
    if (this.delegate instanceof GamePropelTapTapH5Client) {
      return this.delegate.trackRewardAdClose(adPlacementId, closeResult, payload);
    }
    const merged = JSON.parse(JSON.stringify(payload)) as Record<string, JsonValue>;
    const trackId = extractAdTrackId(closeResult);
    if (trackId) merged.trackId = trackId;
    const resObj = closeResult && typeof closeResult === "object" && !Array.isArray(closeResult)
      ? (closeResult as Record<string, unknown>)
      : undefined;
    merged.rewarded = Boolean(resObj && (resObj.isEnded === true || resObj.success === true));
    const network = this.target === "wechat" ? "wechat" : this.target === "douyin" ? "douyin" : "taptap";
    return this.tracker.trackAdPlacement(adPlacementId, 0, network, merged);
  }

  /**
   * Track a pre-exposure ad failure (`ad_fail`).
   * Accepts an explicit reason string (e.g. `"no_fill"`) or the raw host error object.
   */
  trackAdFail(
    adPlacementId: string,
    errorOrReason: unknown = "unknown",
    payload: Record<string, JsonValue> = {},
  ): boolean {
    if (this.delegate instanceof GamePropelTapTapH5Client) {
      return this.delegate.trackAdFail(adPlacementId, errorOrReason, payload);
    }
    const merged = JSON.parse(JSON.stringify(payload)) as Record<string, JsonValue>;
    if (typeof errorOrReason === "string") {
      return this.tracker.trackAdFail(adPlacementId, errorOrReason || "unknown", merged);
    }
    if (errorOrReason && typeof errorOrReason === "object") {
      const obj = errorOrReason as Record<string, unknown>;
      const rawCode = obj.errorCode ?? obj.errCode ?? obj.code ?? obj.errno;
      if ((typeof rawCode === "string" || typeof rawCode === "number") && merged.errorCode === undefined) {
        merged.errorCode = rawCode;
      }
      const rawMsg = obj.errorMessage ?? obj.errMsg ?? obj.message ?? obj.msg;
      if (typeof rawMsg === "string" && rawMsg.trim() && merged.errorMessage === undefined) {
        merged.errorMessage = rawMsg.trim().slice(0, 256);
      }
      const reason = typeof obj.reason === "string" && obj.reason.trim() ? obj.reason.trim() : "show_failed";
      return this.tracker.trackAdFail(adPlacementId, reason, merged);
    }
    return this.tracker.trackAdFail(adPlacementId, "show_failed", merged);
  }

  trackCurrency(
    currency: string,
    delta: number,
    source?: CurrencySource | string,
    balanceAfter?: number,
  ): boolean {
    return this.tracker.trackCurrency(currency, delta, source, balanceAfter);
  }

  trackCurrencyGain(
    currency: string,
    amount: number,
    source?: CurrencySource | string,
    balanceAfter?: number,
  ): boolean {
    return this.tracker.trackCurrencyGain(currency, amount, source, balanceAfter);
  }

  trackCurrencySpend(
    currency: string,
    amount: number,
    balanceAfter?: number,
  ): boolean {
    return this.tracker.trackCurrencySpend(currency, amount, balanceAfter);
  }

  createAdSpace(options: GamePropelCocosAdSpaceOptions): GamePropelCocosAdSpace {
    if (this.delegate instanceof GamePropelTapTapH5Client) {
      throw new Error(
        "GamePropel Cocos SDK v2 does not wrap TapTap H5/Web ad playback; call native tap.createRewardedVideoAd() directly and report via trackAdOffer() / trackRewardAdClose() / trackAdFail()",
      );
    }
    if (this.delegate instanceof CocosNativeClient) {
      return this.delegate.createAdSpace(options);
    }
    return this.delegate.createAdSpace(options as never);
  }

  // --- Attribution & Native Identifiers ---
  setAttribution(input: UserAttributionInput): Promise<UserAttributionResponse> {
    return this.delegate.setAttribution(input);
  }

  configureAdjustServerCallbackParams(setter: (key: string, value: string) => void): Promise<void> {
    return this.delegate.configureAdjustServerCallbackParams(setter);
  }

  setAdjustAdid(value: string | null, observedAt?: string): Promise<ContextIdentifierResponse> {
    return this.delegate.setAdjustAdid(value, observedAt);
  }

  setFirebaseAppInstanceId(value: string | null, observedAt?: string): Promise<ContextIdentifierResponse> {
    return this.delegate.setFirebaseAppInstanceId(value, observedAt);
  }

  setGoogleAdvertisingId(value: string | null, observedAt?: string): Promise<ContextIdentifierResponse> {
    return this.delegate.setGoogleAdvertisingId(value, observedAt);
  }

  setIdfa(value: string | null, observedAt?: string): Promise<ContextIdentifierResponse> {
    return this.delegate.setIdfa(value, observedAt);
  }

  setIdfv(value: string | null, observedAt?: string): Promise<ContextIdentifierResponse> {
    return this.delegate.setIdfv(value, observedAt);
  }

  setCaid(values: Array<{ caid: string; version: string }>, observedAt?: string): Promise<ContextIdentifierResponse> {
    if (this.delegate instanceof CocosNativeClient) {
      return this.delegate.setCaid(values, observedAt);
    }
    return Promise.reject(new Error(`CAID is only supported on Cocos native iOS (current target: ${this.target})`));
  }

  // --- Live Ops ---
  getLiveOpsState(options: LiveOps.LiveOpsStateOptions = {}): Promise<LiveOps.LiveOpsState> {
    return this.delegate.getLiveOpsState(options);
  }

  syncLiveOpsPlayer(input: LiveOps.LiveOpsPlayerInput = {}, options?: LiveOps.LiveOpsRequestOptions): Promise<LiveOps.LiveOpsSyncResult> {
    return this.delegate.syncLiveOpsPlayer(input, options);
  }

  listLiveOpsMail(options?: LiveOps.LiveOpsRequestOptions): Promise<LiveOps.LiveOpsInbox> {
    return this.delegate.listLiveOpsMail(options);
  }

  claimLiveOpsMail(mailId: string, options?: LiveOps.LiveOpsRequestOptions): Promise<LiveOps.LiveOpsClaimResult> {
    return this.delegate.claimLiveOpsMail(mailId, options);
  }

  redeemLiveOpsCode(code: string, options?: LiveOps.LiveOpsRequestOptions): Promise<LiveOps.LiveOpsRedeemResult> {
    return this.delegate.redeemLiveOpsCode(code, options);
  }

  submitLiveOpsFeedback(input: LiveOps.LiveOpsFeedbackInput, options?: LiveOps.LiveOpsRequestOptions): Promise<LiveOps.LiveOpsFeedbackResult> {
    return this.delegate.submitLiveOpsFeedback(input, options);
  }

  recordLiveOpsLedger(input: LiveOps.LiveOpsLedgerInput, options?: LiveOps.LiveOpsRequestOptions): Promise<LiveOps.LiveOpsLedgerResult> {
    return this.delegate.recordLiveOpsLedger(input, options);
  }

  reportLiveOpsCrash(input: LiveOps.LiveOpsCrashInput, options?: Omit<LiveOps.LiveOpsRequestOptions, "cloudToken">): Promise<LiveOps.LiveOpsCrashResult> {
    return this.delegate.reportLiveOpsCrash(input, options);
  }

  // --- L1 Cloud Save & Managed Cloud Save ---
  getCloudSave<T = JsonValue>(slot: string, options?: CloudSaveGetOptions): Promise<CloudSaveReadResult<T>> {
    return this.delegate.getCloudSave<T>(slot, options);
  }

  putCloudSave<T = JsonValue>(slot: string, data: T, options?: CloudSavePutOptions): Promise<CloudSaveWriteResult> {
    return this.delegate.putCloudSave<T>(slot, data, options);
  }

  updateCloudSave<T = JsonValue>(slot: string, updater: CloudSaveUpdater<T>, options?: CloudSaveUpdateOptions): Promise<CloudSaveWriteResult> {
    return this.delegate.updateCloudSave<T>(slot, updater, options);
  }

  listCloudSaves(options?: CloudSaveListOptions): Promise<CloudSaveListResponse> {
    return this.delegate.listCloudSaves(options);
  }

  deleteCloudSave(slot: string, options?: CloudSaveDeleteOptions): Promise<CloudSaveDeleteResult> {
    return this.delegate.deleteCloudSave(slot, options);
  }

  createCloudSave<T = JsonValue>(slot: string, options: ManagedCloudSaveOptions<T>): ManagedCloudSave<T> {
    return this.delegate.createCloudSave<T>(slot, options);
  }

  // --- Cloud KV / Shares / Actions ---
  getCloudKv<T = JsonValue>(namespace: string, key: string, options?: CloudKvGetOptions): Promise<CloudKvReadResult<T>> {
    return this.delegate.getCloudKv<T>(namespace, key, options);
  }

  queryCloudKvByScore<T = JsonValue>(namespace: string, options?: CloudKvQueryByScoreOptions): Promise<CloudKvQueryResponse<T>> {
    return this.delegate.queryCloudKvByScore<T>(namespace, options);
  }

  createCloudShare<T = JsonValue>(data: T, options?: CloudShareCreateOptions): Promise<CloudShareCreateResult> {
    return this.delegate.createCloudShare<T>(data, options);
  }

  getCloudShare<T = JsonValue>(code: string, options?: CloudShareGetOptions): Promise<CloudShareReadResult<T>> {
    return this.delegate.getCloudShare<T>(code, options);
  }

  invokeCloudAction<T = JsonValue>(
    action: string,
    payload?: Record<string, unknown> | JsonValue,
    options?: CloudActionInvokeOptions,
  ): Promise<CloudActionInvokeResult<T>> {
    return this.delegate.invokeCloudAction<T>(action, payload, options);
  }

  // --- Leaderboards ---
  submitScore(boardKey: string, score: number, options?: LeaderboardSubmitOptions): Promise<LeaderboardSubmitResponse> {
    return this.delegate.submitScore(boardKey, score, options);
  }

  getLeaderboard(boardKey: string, options?: LeaderboardQueryOptions): Promise<LeaderboardResponse> {
    return this.delegate.getLeaderboard(boardKey, options);
  }

  getMyRank(boardKey: string, options?: LeaderboardMyRankOptions): Promise<LeaderboardMyRankResponse> {
    return this.delegate.getMyRank(boardKey, options);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.releaseLifecycle();
    this.delegate.close();
  }
}

export function initGamePropelCocos(options: GamePropelCocosClientOptions): GamePropelCocosClient {
  return GamePropelCocosClient.init(options);
}

export { GamePropelCocosClient as GameAlgoCocosClient };
export type GameAlgoCocosClientOptions = GamePropelCocosClientOptions;
export const initGameAlgoCocos = initGamePropelCocos;

// Runtime detection & JSB bridge exports
export {
  buildCocosDeviceMetadata,
  detectCocosTarget,
  resolveCocosGame,
  resolveCocosNative,
  resolveCocosSys,
  resolveCocosVersion,
  subscribeCocosLifecycle,
  type CocosEngineContext,
  type CocosGameLike,
  type CocosJsbBridgeLike,
  type CocosNativeLike,
  type CocosReflectionLike,
  type CocosRuntimeTarget,
  type CocosSysLike,
  type CocosTargetSelection,
} from "./runtime.ts";

export {
  COCOS_ANDROID_BRIDGE_CLASS,
  COCOS_IOS_BRIDGE_CLASS,
  COCOS_JSB_REPLY_CHANNEL,
  CocosNativeBridge,
  createJsbNativeTransport,
  type CocosBridgeEnvelope,
  type CocosNativePlatform,
  type CocosNativeTransport,
} from "./native-bridge.ts";

export {
  CocosNativeClient,
  type CocosConfigReaderView,
  type CocosDDAControllerView,
  type CocosExperimentExecutorView,
  type CocosNativeClientOptions,
  type CocosNativeIdentitySnapshot,
  type CocosNativeRewardedAdAdapter,
  type CocosTrackerView,
} from "./native-client.ts";

export { createMiniGameSocketFactory, resolveCocosSocketFactory } from "./multiplayer-socket.ts";

/**
 * Connects to a multiplayer room with automatic mini-game SocketTask fallback
 * (`wx.connectSocket` / `tt.connectSocket`) when `globalThis.WebSocket` is absent.
 */
export function connectRoom(
  relayUrl: string,
  ticket: string,
  protocol: MultiplayerProtocol,
  options: ConnectRoomOptions & { wx?: unknown; tt?: unknown } = {},
): Promise<MultiplayerRoom> {
  const socketFactory = resolveCocosSocketFactory({
    explicit: options.socketFactory,
    wx: options.wx,
    tt: options.tt,
  });
  return baseConnectRoom(relayUrl, ticket, protocol, {
    ...options,
    ...(socketFactory ? { socketFactory } : {}),
  });
}

// Multiplayer SDK re-exports (shared protocol + room client across all Cocos targets)
export { defineJsonRoomProtocol, defineMultiplayerProtocol } from "../../taptap-h5/src/multiplayer-protocol.ts";
export { BinaryReader, BinaryWriter } from "../../taptap-h5/src/binary-codec.ts";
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
} from "../../taptap-h5/src/entity-delta.ts";
export { gunzipBytes, inflateRawBytes } from "../../taptap-h5/src/gzip-inflate.ts";
export { SERVER_HOST_SEAT } from "../../taptap-h5/src/multiplayer-wire.ts";
export {
  GameAlgoMatchmakingClient,
  GameAlgoMultiplayerError,
  LobbyHandle,
  MatchHandle,
  MultiplayerInputQueue,
  MultiplayerRoom,
} from "../../taptap-h5/src/multiplayer.ts";
export type {
  JsonRoomProtocolDefinition,
  MultiplayerFieldSchema,
  MultiplayerPrimitive,
  MultiplayerProtocol,
  MultiplayerProtocolDefinition,
  MultiplayerStructSchema,
} from "../../taptap-h5/src/multiplayer-protocol.ts";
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
} from "../../taptap-h5/src/multiplayer.ts";

// Shared core, cloud save, and leaderboard types
export type {
  CloudActionInvokeOptions,
  CloudActionInvokeResult,
  CloudKvGetOptions,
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
  CloudShareCreateOptions,
  CloudShareCreateResult,
  CloudShareGetOptions,
  CloudShareReadResult,
  CloudStorageEnv,
  CloudUserRequestOptions,
  ConfigResponse,
  ContextIdentifierResponse,
  CurrencySource,
  ExperimentAssignment,
  FetchConfigOptions,
  GameAlgoExecutionResult,
  GameAlgoPlayerPhase,
  GameAlgoSessionStatePatch,
  GameAlgoSetPageOptions,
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
  ManagedCloudSave,
  ManagedCloudSaveCloudStatus,
  ManagedCloudSaveConflict,
  ManagedCloudSaveDiagnostics,
  ManagedCloudSaveFlushResult,
  ManagedCloudSaveLoadResult,
  ManagedCloudSaveMergeContext,
  ManagedCloudSaveMergeDecision,
  ManagedCloudSaveOptions,
  ManagedCloudSaveSetResult,
  ManagedCloudSaveSource,
  ManagedCloudSaveSyncState,
  TrackEventOptions,
  UserAttributionInput,
  UserAttributionResponse,
} from "../../rest-api/src/types.ts";

export type * from "../../rest-api/src/liveops.ts";
