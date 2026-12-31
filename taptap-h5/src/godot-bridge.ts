import type {
  LiveOpsStateOptions, LiveOpsPlayerInput, LiveOpsRequestOptions,
  LiveOpsFeedbackInput, LiveOpsLedgerInput, LiveOpsCrashInput,
} from "../../rest-api/src/liveops.ts";
import { GameAlgoApiError } from "../../rest-api/src/core-client.ts";
import type {
  ConfigFileResponse,
  CurrencySource,
  FetchConfigOptions,
  GameAlgoSnapshot,
  JsonValue,
  UserAttributionInput,
} from "../../rest-api/src/types.ts";
import {
  GAMEALGO_WEB_SDK_VERSION,
  GameAlgoWebClient,
  type GameAlgoRewardVideoCloseResult,
  type GameAlgoWebClientOptions,
  type GameAlgoWebUrlAttributionOptions,
} from "./index.ts";

export const GODOT_BRIDGE_GLOBAL_NAME = "__gameAlgoGodotBridge";
export const DEFAULT_GODOT_TAPTAP_H5_BASE_URL = "https://game-algo-sdk.dictapis.cn";

export type GodotBridgeReceiver = (kind: "response" | "event", reqId: string, payloadJson: string) => void;

export type GodotTapTapH5Bridge = Readonly<{
  version: string;
  setReceiver: (receiver: GodotBridgeReceiver | null | undefined) => boolean;
  callSync: (method: string, argsJson?: string) => string;
  callAsync: (reqId: string, method: string, argsJson?: string) => void;
}>;

export type GodotBridgeDeps = {
  clientFactory?: (options: GameAlgoWebClientOptions) => GameAlgoWebClient;
};

type BridgeErrorPayload = {
  code: string;
  message: string;
  status?: number;
};

type BridgeSyncResponse =
  | { ok: true; data: unknown }
  | { ok: false; error: BridgeErrorPayload };

function cleanString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safeJsonClone(value: unknown): unknown {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

function serializeError(error: unknown, fallbackCode = "bridge_error"): BridgeErrorPayload {
  if (error instanceof GameAlgoApiError) {
    return {
      code: error.code || fallbackCode,
      message: error.message || "Request failed",
      status: error.status,
    };
  }
  if (error instanceof Error) {
    const withCode = error as Error & { code?: unknown; errCode?: unknown; status?: unknown };
    const code = typeof withCode.code === "string" && withCode.code
      ? withCode.code
      : (typeof withCode.errCode === "string" || typeof withCode.errCode === "number")
        ? String(withCode.errCode)
        : fallbackCode;
    return {
      code,
      message: error.message || "Unexpected error",
      ...(typeof withCode.status === "number" ? { status: withCode.status } : {}),
    };
  }
  if (isPlainObject(error)) {
    const rawCode = error.code ?? error.errCode ?? error.errorCode;
    const rawMsg = error.message ?? error.errMsg ?? error.errorMessage;
    return {
      code: typeof rawCode === "string" || typeof rawCode === "number" ? String(rawCode) : fallbackCode,
      message: typeof rawMsg === "string" && rawMsg.trim() ? rawMsg.trim() : JSON.stringify(error),
    };
  }
  return {
    code: fallbackCode,
    message: typeof error === "string" && error.trim() ? error.trim() : "Unexpected error",
  };
}

function parseArgsJson(argsJson?: string): Record<string, unknown> {
  if (argsJson === undefined || argsJson === null || argsJson === "") return {};
  if (typeof argsJson !== "string") {
    throw new Error("Bridge arguments must be a JSON string");
  }
  const parsed: unknown = JSON.parse(argsJson);
  if (!isPlainObject(parsed)) {
    throw new Error("Bridge arguments JSON must decode to an object");
  }
  return parsed;
}

function pick<T = unknown>(obj: Record<string, unknown>, camel: string, snake: string): T | undefined {
  if (obj[camel] !== undefined) return obj[camel] as T;
  if (obj[snake] !== undefined) return obj[snake] as T;
  return undefined;
}

function serializeSnapshot(snapshot: GameAlgoSnapshot): Record<string, unknown> {
  const configFiles: Record<string, ConfigFileResponse> = {};
  for (const [name, file] of snapshot.configFiles.entries()) {
    configFiles[name] = file;
  }
  return {
    config: snapshot.config ?? null,
    configFiles,
    updatedAt: snapshot.updatedAt,
  };
}

function buildDeviceContext(args: Record<string, unknown>): Record<string, JsonValue> {
  const rawDevice = isPlainObject(args.device) ? (safeJsonClone(args.device) as Record<string, JsonValue>) : {};
  const godotVersion = cleanString(pick(args, "godotVersion", "godot_version"));
  return {
    ...rawDevice,
    runtime: "godot",
    ...(godotVersion ? { godotVersion } : {}),
  };
}

function buildClientOptions(
  args: Record<string, unknown>,
  emitEvent: (eventName: string, data: unknown) => void,
): GameAlgoWebClientOptions {
  const gameKey = cleanString(pick(args, "gameKey", "game_key"));
  if (!gameKey) {
    throw Object.assign(new Error("gameKey is required"), { code: "invalid_game_key" });
  }
  const rawBaseUrl = cleanString(pick(args, "baseUrl", "base_url"));
  const baseUrl = rawBaseUrl || DEFAULT_GODOT_TAPTAP_H5_BASE_URL;
  const integrationVersion = pick<number>(args, "experimentIntegrationVersion", "experiment_integration_version");
  if (typeof integrationVersion !== "number" || !Number.isInteger(integrationVersion) || integrationVersion <= 0) {
    throw Object.assign(
      new Error("experimentIntegrationVersion must be a positive integer"),
      { code: "invalid_experiment_integration_version" },
    );
  }

  const appVersion = cleanString(pick(args, "appVersion", "app_version"));
  const userId = cleanString(pick(args, "userId", "user_id"));
  const userCreatedAt = cleanString(pick(args, "userCreatedAt", "user_created_at"));
  const accountUserId = cleanString(pick(args, "accountUserId", "account_user_id"));
  const accountUserCreatedAt = cleanString(pick(args, "accountUserCreatedAt", "account_user_created_at"));
  const sessionId = cleanString(pick(args, "sessionId", "session_id"));
  const timezone = cleanString(pick(args, "timezone", "timezone"));
  const isDebug = pick<boolean>(args, "isDebug", "is_debug");
  const isOldUser = pick<boolean>(args, "isOldUser", "is_old_user");
  const preloadRaw = pick<unknown>(args, "preloadConfigFiles", "preload_config_files");
  let preloadConfigFiles: boolean | string[] | undefined;
  if (preloadRaw === "all" || preloadRaw === true) preloadConfigFiles = true;
  else if (preloadRaw === "none" || preloadRaw === false) preloadConfigFiles = false;
  else if (Array.isArray(preloadRaw)) preloadConfigFiles = preloadRaw.map(String);

  const autoLifecycle = pick<boolean>(args, "autoLifecycle", "auto_lifecycle");
  const autoSessionLifecycle = pick<boolean>(args, "autoSessionLifecycle", "auto_session_lifecycle");
  const autoSessionHeartbeat = pick<boolean>(args, "autoSessionHeartbeat", "auto_session_heartbeat");
  const autoUrlAttribution = pick<boolean | GameAlgoWebUrlAttributionOptions>(args, "autoUrlAttribution", "auto_url_attribution");
  const eventFlushIntervalMs = pick<number>(args, "eventFlushIntervalMs", "event_flush_interval_ms");
  const emitLogs = Boolean(pick<boolean>(args, "emitLogs", "emit_logs") ?? true);

  return {
    gameKey,
    baseUrl,
    experimentIntegrationVersion: integrationVersion,
    ...(appVersion ? { appVersion } : {}),
    ...(userId ? { userId } : {}),
    ...(userCreatedAt ? { userCreatedAt } : {}),
    ...(accountUserId ? { accountUserId } : {}),
    ...(accountUserCreatedAt ? { accountUserCreatedAt } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(timezone ? { timezone } : {}),
    ...(typeof isDebug === "boolean" ? { isDebug } : {}),
    ...(typeof isOldUser === "boolean" ? { isOldUser } : {}),
    ...(preloadConfigFiles !== undefined ? { preloadConfigFiles } : {}),
    ...(typeof autoLifecycle === "boolean" ? { autoLifecycle } : {}),
    ...(typeof autoSessionLifecycle === "boolean" ? { autoSessionLifecycle } : {}),
    ...(typeof autoSessionHeartbeat === "boolean" ? { autoSessionHeartbeat } : {}),
    ...(autoUrlAttribution !== undefined ? { autoUrlAttribution } : {}),
    ...(typeof eventFlushIntervalMs === "number" && eventFlushIntervalMs > 0 ? { eventFlushIntervalMs } : {}),
    device: buildDeviceContext(args),
    logger: emitLogs ? (message: string) => emitEvent("sdk_log", { message }) : false,
  };
}

export function createGodotTapTapH5Bridge(deps: GodotBridgeDeps = {}): GodotTapTapH5Bridge {
  const createClient = deps.clientFactory ?? ((options: GameAlgoWebClientOptions) => GameAlgoWebClient.init(options));
  let receiver: GodotBridgeReceiver | null = null;
  let client: GameAlgoWebClient | null = null;
  let clientGeneration = 0;

  const emit = (kind: "response" | "event", reqId: string, payload: unknown): void => {
    if (!receiver) return;
    try {
      receiver(kind, reqId, JSON.stringify(payload));
    } catch {
      // Never let Godot callback exceptions crash browser event loops.
    }
  };

  const emitEvent = (eventName: string, data: unknown): void => {
    emit("event", eventName, data);
  };

  const requireClient = (): GameAlgoWebClient => {
    if (!client) {
      throw Object.assign(new Error("GameAlgo TapTap H5 client is not initialized"), { code: "not_initialized" });
    }
    return client;
  };

  const emitSnapshotUpdates = (activeClient: GameAlgoWebClient): void => {
    const snap = serializeSnapshot(activeClient.snapshotValue());
    const config = snap.config as { experiments?: Array<{ key?: string }> } | null;
    if (config) {
      emitEvent("config_refreshed", { config, snapshot: snap });
      if (Array.isArray(config.experiments)) {
        for (const assignment of config.experiments) {
          emitEvent("assignment_updated", { assignment });
        }
      }
    }
  };

  function handleSync(method: string, args: Record<string, unknown>): unknown {
    switch (method) {
      case "is_initialized":
        return client !== null;

      case "init": {
        if (client) {
          try { client.close(); } catch { /* ignore */ }
          client = null;
        }
        const options = buildClientOptions(args, emitEvent);
        const created = createClient(options);
        client = created;
        const generation = ++clientGeneration;
        const readyTimeoutMs = Number(pick<number>(args, "readyTimeoutMs", "ready_timeout_ms") ?? 15_000);
        void created.waitForReady(readyTimeoutMs).then((ready) => {
          if (client !== created || clientGeneration !== generation) return;
          const snap = serializeSnapshot(created.snapshotValue());
          emitEvent("sdk_ready", { ready, snapshot: snap });
          if (ready) {
            emitSnapshotUpdates(created);
          }
        }).catch(() => undefined);
        return {
          initialized: true,
          sdkVersion: GAMEALGO_WEB_SDK_VERSION,
          platform: "web",
          sessionId: created.tracker.currentSessionId(),
        };
      }

      case "close": {
        if (client) {
          client.close();
          client = null;
          clientGeneration += 1;
        }
        return true;
      }

      case "snapshot":
        return serializeSnapshot(requireClient().snapshotValue());

      case "assignment_for_key": {
        const key = cleanString(args.key);
        if (!key) return null;
        return requireClient().executor(key).assignment() ?? null;
      }

      case "get_config_file": {
        const name = cleanString(args.name);
        if (!name) return null;
        return requireClient().snapshotValue().configFiles.get(name) ?? null;
      }

      case "get_foreground_time_ms":
        return requireClient().getForegroundTimeMs();

      case "current_session_id":
        return requireClient().tracker.currentSessionId();

      case "current_context_id":
        return requireClient().snapshotValue().config?.contextId ?? "";

      case "identify": {
        const active = requireClient();
        const userId = cleanString(pick(args, "userId", "user_id"));
        const sessionId = cleanString(pick(args, "sessionId", "session_id")) || undefined;
        const userCreatedAt = cleanString(pick(args, "userCreatedAt", "user_created_at")) || undefined;
        const accountUserId = cleanString(pick(args, "accountUserId", "account_user_id")) || undefined;
        if (!userId) throw Object.assign(new Error("userId is required"), { code: "invalid_user_id" });
        active.tracker.identify(userId, sessionId, userCreatedAt, accountUserId);
        return { sessionId: active.tracker.currentSessionId() };
      }

      case "new_session": {
        const active = requireClient();
        const sessionId = cleanString(pick(args, "sessionId", "session_id")) || undefined;
        const nextSessionId = active.tracker.newSession(sessionId);
        return { sessionId: nextSessionId };
      }

      case "track": {
        const eventType = cleanString(pick(args, "eventType", "event_type"));
        const payload = (args.payload ?? {}) as JsonValue;
        return requireClient().tracker.track(eventType, payload);
      }

      case "track_level_start":
        return requireClient().tracker.trackLevelStart((args.payload ?? {}) as JsonValue);

      case "track_level_end":
        return requireClient().tracker.trackLevelEnd((args.payload ?? {}) as JsonValue);

      case "track_milestone": {
        const milestoneType = cleanString(pick(args, "milestoneType", "milestone_type"));
        const milestonePoint = cleanString(pick(args, "milestonePoint", "milestone_point"));
        return requireClient().tracker.trackMilestone(milestoneType, milestonePoint, (args.payload ?? {}) as JsonValue);
      }

      case "track_ad_offer": {
        const adPlacementId = cleanString(pick(args, "adPlacementId", "ad_placement_id"));
        return requireClient().trackAdOffer(adPlacementId, (args.payload ?? {}) as JsonValue);
      }

      case "track_ad_fail": {
        const adPlacementId = cleanString(pick(args, "adPlacementId", "ad_placement_id"));
        const errorOrReason = args.error ?? (cleanString(args.reason) || "unknown");
        return requireClient().trackAdFail(adPlacementId, errorOrReason, (args.payload ?? {}) as Record<string, JsonValue>);
      }

      case "track_reward_ad_close": {
        const adPlacementId = cleanString(pick(args, "adPlacementId", "ad_placement_id"));
        const closeResult = pick(args, "closeResult", "close_result") ?? args.result;
        return requireClient().trackRewardAdClose(adPlacementId, closeResult, (args.payload ?? {}) as Record<string, JsonValue>);
      }

      case "track_ad_placement": {
        const adPlacementId = cleanString(pick(args, "adPlacementId", "ad_placement_id"));
        const revenue = Number(args.revenue ?? 0);
        const network = cleanString(args.network) || "taptap";
        return requireClient().tracker.trackAdPlacement(
          adPlacementId,
          Number.isFinite(revenue) ? revenue : 0,
          network,
          (args.payload ?? {}) as JsonValue,
        );
      }

      case "track_purchase": {
        const productId = cleanString(pick(args, "productId", "product_id")) || undefined;
        const revenue = args.revenue !== undefined ? Number(args.revenue) : undefined;
        const currency = cleanString(args.currency) || undefined;
        return requireClient().tracker.trackPurchase(productId, revenue, currency, (args.payload ?? {}) as JsonValue);
      }

      case "track_currency": {
        const currency = cleanString(args.currency);
        const delta = Number(args.delta);
        const source = cleanString(pick(args, "source", "reason")) || undefined;
        const rawBalance = pick<number>(args, "balanceAfter", "balance_after") ?? pick<number>(args, "balance", "balance");
        const balanceAfter = typeof rawBalance === "number" && Number.isFinite(rawBalance) ? rawBalance : undefined;
        return requireClient().trackCurrency(currency, delta, source as CurrencySource | string | undefined, balanceAfter);
      }

      case "track_currency_gain": {
        const currency = cleanString(args.currency);
        const amount = Number(args.amount);
        const source = cleanString(pick(args, "source", "reason")) || undefined;
        const rawBalance = pick<number>(args, "balanceAfter", "balance_after") ?? pick<number>(args, "balance", "balance");
        const balanceAfter = typeof rawBalance === "number" && Number.isFinite(rawBalance) ? rawBalance : undefined;
        return requireClient().trackCurrencyGain(currency, amount, source as CurrencySource | string | undefined, balanceAfter);
      }

      case "track_currency_spend": {
        const currency = cleanString(args.currency);
        const amount = Number(args.amount);
        const rawBalance = pick<number>(args, "balanceAfter", "balance_after") ?? pick<number>(args, "balance", "balance");
        const balanceAfter = typeof rawBalance === "number" && Number.isFinite(rawBalance) ? rawBalance : undefined;
        return requireClient().trackCurrencySpend(currency, amount, balanceAfter);
      }

      case "set_page": {
        const pageName = cleanString(pick(args, "pageName", "page_name"));
        const phase = cleanString(args.phase);
        requireClient().tracker.setPage(pageName, phase ? { phase: phase as never } : undefined);
        return true;
      }

      case "set_session_state": {
        const patch = isPlainObject(args.patch) ? args.patch : {};
        requireClient().tracker.setSessionState(patch as never);
        return true;
      }

      case "clear_session_state": {
        const keys = Array.isArray(args.keys) ? args.keys.map(String) : undefined;
        requireClient().tracker.clearSessionState(keys);
        return true;
      }

      case "track_session_end": {
        const active = requireClient();
        const ok = active.tracker.trackSessionEnd((args.payload ?? {}) as JsonValue);
        const flushImmediately = pick<boolean>(args, "flushImmediately", "flush_immediately") !== false;
        if (ok && flushImmediately) {
          void active.flush().catch(() => undefined);
        }
        return ok;
      }

      case "preload_ad_space": {
        const rawAdUnitId = pick(args, "adUnitId", "ad_unit_id");
        const adUnitId = cleanString(rawAdUnitId);
        if (rawAdUnitId !== undefined && !adUnitId) {
          throw Object.assign(new Error("adUnitId must be a non-empty string"), { code: "invalid_ad_unit_id" });
        }
        const rawOrientation = args.orientation;
        const orientation = rawOrientation === "portrait" || rawOrientation === "landscape" ? rawOrientation : undefined;
        if (rawOrientation !== undefined && !orientation) {
          throw Object.assign(new Error("orientation must be portrait or landscape"), { code: "invalid_orientation" });
        }
        // TapTap H5 SDK v3 no longer preloads ads automatically; host owns ad loading.
        requireClient();
        return true;
      }

      default:
        throw Object.assign(new Error(`Unknown sync bridge method: ${method}`), { code: "unknown_method" });
    }
  }

  async function handleAsync(method: string, args: Record<string, unknown>): Promise<unknown> {
    const active = requireClient();
    switch (method) {
      case "wait_for_ready": {
        const timeoutMs = Number(pick<number>(args, "timeoutMs", "timeout_ms") ?? 5_000);
        const ready = await active.waitForReady(Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 5_000);
        return { ready, snapshot: serializeSnapshot(active.snapshotValue()) };
      }

      case "fetch_config":
      case "refresh": {
        const fetchOptions: FetchConfigOptions = {
          ...(typeof args.forceRefresh === "boolean" || typeof args.force_refresh === "boolean"
            ? { forceRefresh: Boolean(pick<boolean>(args, "forceRefresh", "force_refresh")) }
            : { forceRefresh: true }),
        };
        const userId = cleanString(pick(args, "userId", "user_id"));
        if (userId) fetchOptions.userId = userId;
        const accountUserId = cleanString(pick(args, "accountUserId", "account_user_id"));
        if (accountUserId) fetchOptions.accountUserId = accountUserId;
        const config = await active.fetchConfig(fetchOptions);
        emitSnapshotUpdates(active);
        return config;
      }

      case "get_live_ops_state":
        return active.getLiveOpsState(args.options as LiveOpsStateOptions);
      case "sync_live_ops_player":
        return active.syncLiveOpsPlayer(args.body as LiveOpsPlayerInput, args.options as LiveOpsRequestOptions);
      case "list_live_ops_mail":
        return active.listLiveOpsMail(args.options as LiveOpsRequestOptions);
      case "claim_live_ops_mail":
        return active.claimLiveOpsMail(cleanString(args.mailId), args.options as LiveOpsRequestOptions);
      case "redeem_live_ops_code":
        return active.redeemLiveOpsCode(cleanString(args.code), args.options as LiveOpsRequestOptions);
      case "submit_live_ops_feedback":
        return active.submitLiveOpsFeedback(args.body as LiveOpsFeedbackInput, args.options as LiveOpsRequestOptions);
      case "record_live_ops_ledger":
        return active.recordLiveOpsLedger(args.body as LiveOpsLedgerInput, args.options as LiveOpsRequestOptions);
      case "report_live_ops_crash":
        return active.reportLiveOpsCrash(args.body as LiveOpsCrashInput);

      case "fetch_config_file": {
        const name = cleanString(args.name);
        if (!name) throw Object.assign(new Error("name is required"), { code: "invalid_file_name" });
        return await active.fetchConfigFile(name);
      }

      case "user_identity": {
        const explicitUserId = cleanString(pick(args, "userId", "user_id")) || undefined;
        return await active.userIdentity(explicitUserId);
      }

      case "flush": {
        await active.flush();
        return { flushed: true };
      }

      case "sync_url_attribution": {
        const options = isPlainObject(args.options) ? (args.options as GameAlgoWebUrlAttributionOptions) : {};
        return await active.syncUrlAttribution(options);
      }

      case "set_attribution": {
        const input = (isPlainObject(args.input) ? args.input : args) as unknown as UserAttributionInput;
        return await active.setAttribution(input);
      }

      case "show_reward_video_ad": {
        const adPlacementId = cleanString(pick(args, "adPlacementId", "ad_placement_id"));
        const rawAdUnitId = pick(args, "adUnitId", "ad_unit_id");
        const adUnitId = cleanString(rawAdUnitId);
        const rawOrientation = args.orientation;
        const orientation = rawOrientation === "portrait" || rawOrientation === "landscape" ? rawOrientation : undefined;
        const payload = isPlainObject(args.payload) ? (args.payload as Record<string, JsonValue>) : {};
        return await new Promise<Record<string, unknown>>((resolve) => {
          let settled = false;
          let ad: {
            show?: () => unknown;
            onClose?: (cb: (result?: GameAlgoRewardVideoCloseResult) => void) => void;
            offClose?: (cb: (result?: GameAlgoRewardVideoCloseResult) => void) => void;
            onError?: (cb: (...values: unknown[]) => void) => void;
            offError?: (cb: (...values: unknown[]) => void) => void;
          } | undefined;
          let onCloseListener: ((result?: GameAlgoRewardVideoCloseResult) => void) | undefined;
          let onErrorListener: ((...values: unknown[]) => void) | undefined;
          const detach = (): void => {
            try { if (onCloseListener) ad?.offClose?.(onCloseListener); } catch { /* ignore */ }
            try { if (onErrorListener) ad?.offError?.(onErrorListener); } catch { /* ignore */ }
          };
          const finish = (
            eventName: "reward_ad_closed" | "reward_ad_error",
            eventPayload: Record<string, unknown>,
            outcome: Record<string, unknown>,
          ): void => {
            if (settled) return;
            settled = true;
            detach();
            emitEvent(eventName, eventPayload);
            resolve(outcome);
          };
          if (rawAdUnitId !== undefined && !adUnitId) {
            const err = serializeError("adUnitId must be a non-empty string", "invalid_ad_unit_id");
            const outcome = { closed: false, isEnded: false, error: err };
            finish("reward_ad_error", { adPlacementId, adUnitId, error: err }, outcome);
            return;
          }
          if (rawOrientation !== undefined && !orientation) {
            const err = serializeError("orientation must be portrait or landscape", "invalid_orientation");
            const outcome = { closed: false, isEnded: false, error: err };
            finish("reward_ad_error", { adPlacementId, adUnitId, error: err }, outcome);
            return;
          }
          const tap = (globalThis as { tap?: { createRewardedVideoAd?: (opts: Record<string, unknown>) => typeof ad } }).tap;
          if (typeof tap?.createRewardedVideoAd !== "function") {
            const err = serializeError("TapTap rewarded video ad API is unavailable", "host_unavailable");
            active.trackAdFail(adPlacementId, { reason: "host_unavailable", message: err.message }, payload);
            finish("reward_ad_error", { adPlacementId, adUnitId, error: err }, { closed: false, isEnded: false, error: err });
            return;
          }
          try {
            const createOptions: Record<string, unknown> = {
              ...(adUnitId ? { adUnitId } : {}),
              ...(orientation ? { orientation } : {}),
            };
            ad = tap.createRewardedVideoAd(createOptions);
            if (typeof ad?.show !== "function" || typeof ad?.onClose !== "function") {
              throw new Error("Incomplete Host rewarded ad API");
            }
            onCloseListener = (result?: GameAlgoRewardVideoCloseResult) => {
              if (settled) return;
              active.trackRewardAdClose(adPlacementId, result, payload);
              const outcome = {
                closed: true,
                isEnded: Boolean(result?.isEnded),
                result: safeJsonClone(result ?? {}),
              };
              finish("reward_ad_closed", { adPlacementId, adUnitId, ...outcome }, outcome);
            };
            onErrorListener = (...values: unknown[]) => {
              if (settled) return;
              const rawError = values[0] ?? "Rewarded video ad failed";
              active.trackAdFail(adPlacementId, rawError, payload);
              const err = serializeError(rawError, "ad_error");
              finish("reward_ad_error", { adPlacementId, adUnitId, error: err }, { closed: false, isEnded: false, error: err });
            };
            ad.onClose(onCloseListener);
            ad.onError?.(onErrorListener);
            void Promise.resolve(ad.show()).catch((error: unknown) => {
              if (settled) return;
              active.trackAdFail(adPlacementId, error, payload);
              const err = serializeError(error, "ad_error");
              finish("reward_ad_error", { adPlacementId, adUnitId, error: err }, { closed: false, isEnded: false, error: err });
            });
          } catch (error: unknown) {
            active.trackAdFail(adPlacementId, error, payload);
            const err = serializeError(error, "ad_error");
            finish("reward_ad_error", { adPlacementId, adUnitId, error: err }, { closed: false, isEnded: false, error: err });
          }
        });
      }

      default:
        throw Object.assign(new Error(`Unknown async bridge method: ${method}`), { code: "unknown_method" });
    }
  }

  return Object.freeze({
    version: GAMEALGO_WEB_SDK_VERSION,

    setReceiver(next: GodotBridgeReceiver | null | undefined): boolean {
      receiver = typeof next === "function" ? next : null;
      return receiver !== null;
    },

    callSync(method: string, argsJson?: string): string {
      try {
        const args = parseArgsJson(argsJson);
        const data = handleSync(method, args);
        const response: BridgeSyncResponse = { ok: true, data };
        return JSON.stringify(response);
      } catch (error) {
        const response: BridgeSyncResponse = { ok: false, error: serializeError(error) };
        return JSON.stringify(response);
      }
    },

    callAsync(reqId: string, method: string, argsJson?: string): void {
      void (async () => {
        try {
          const args = parseArgsJson(argsJson);
          const data = await handleAsync(method, args);
          emit("response", reqId, { ok: true, data });
        } catch (error) {
          emit("response", reqId, { ok: false, error: serializeError(error) });
        }
      })();
    },
  });
}

export function installGodotTapTapH5Bridge(
  target: Record<string, unknown> = globalThis as Record<string, unknown>,
  deps: GodotBridgeDeps = {},
): GodotTapTapH5Bridge {
  const existing = target[GODOT_BRIDGE_GLOBAL_NAME] as GodotTapTapH5Bridge | undefined;
  if (existing && typeof existing.callSync === "function" && typeof existing.callAsync === "function") {
    return existing;
  }
  const bridge = createGodotTapTapH5Bridge(deps);
  Object.defineProperty(target, GODOT_BRIDGE_GLOBAL_NAME, {
    value: bridge,
    enumerable: true,
    writable: false,
    configurable: true,
  });
  return bridge;
}
