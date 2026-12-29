import type { JsonValue } from "../../rest-api/src/types.ts";
import type { WechatHost } from "../../wechat/src/host.ts";
import type { DouyinHost } from "../../douyin/src/host.ts";

export type CocosRuntimeTarget = "taptap-h5" | "web" | "wechat" | "douyin" | "android" | "ios";
export type CocosTargetSelection = "auto" | CocosRuntimeTarget;

export interface CocosSysLike {
  readonly isNative?: boolean;
  readonly isBrowser?: boolean;
  readonly os?: string;
  readonly platform?: string;
  readonly osVersion?: string;
  readonly browserType?: string;
  readonly language?: string;
  readonly localStorage?: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  };
}

export interface CocosGameLike {
  readonly EVENT_HIDE?: string;
  readonly EVENT_SHOW?: string;
  on?(event: string, callback: () => void, target?: unknown): void;
  off?(event: string, callback: () => void, target?: unknown): void;
}

export interface CocosReflectionLike {
  callStaticMethod(
    className: string,
    methodName: string,
    ...args: unknown[]
  ): unknown;
}

export interface CocosJsbBridgeLike {
  sendToNative?(arg0: string, arg1?: string): void;
  onNative?: ((arg0: string, arg1?: string) => void) | null;
}

export interface CocosNativeLike {
  readonly reflection?: CocosReflectionLike;
  readonly bridge?: CocosJsbBridgeLike;
}

export interface CocosEngineContext {
  /** Pass `sys` imported from `'cc'` in Cocos Creator 3.x (optional if global `cc.sys` exists). */
  sys?: CocosSysLike;
  /** Pass `game` imported from `'cc'` in Cocos Creator 3.x for hide/show lifecycle hooks. */
  game?: CocosGameLike;
  /** Pass `native` imported from `'cc'` in Cocos Creator 3.x for Android/iOS JSB bridge. */
  native?: CocosNativeLike;
  /** Pass `VERSION` imported from `'cc'` (e.g. `"3.8.5"`) if desired for device metadata. */
  version?: string;
}

interface GlobalCocosLookup {
  cc?: {
    sys?: CocosSysLike;
    game?: CocosGameLike;
    ENGINE_VERSION?: string;
    VERSION?: string;
  };
  native?: CocosNativeLike;
  jsb?: CocosNativeLike;
  wx?: WechatHost;
  tt?: DouyinHost;
  tap?: unknown;
  window?: { tap?: unknown };
  navigator?: { userAgent?: string };
}

function globals(): GlobalCocosLookup {
  return globalThis as unknown as GlobalCocosLookup;
}

export function resolveCocosSys(cocos?: CocosEngineContext): CocosSysLike | undefined {
  return cocos?.sys ?? globals().cc?.sys;
}

export function resolveCocosGame(cocos?: CocosEngineContext): CocosGameLike | undefined {
  return cocos?.game ?? globals().cc?.game;
}

export function resolveCocosNative(cocos?: CocosEngineContext): CocosNativeLike | undefined {
  const g = globals();
  const explicit = cocos?.native;
  const fallback = g.native ?? g.jsb;
  if (!explicit) return fallback;
  return {
    reflection: explicit.reflection ?? fallback?.reflection,
    bridge: explicit.bridge ?? fallback?.bridge,
  };
}

export function resolveCocosVersion(cocos?: CocosEngineContext): string | undefined {
  const g = globals();
  const raw = cocos?.version ?? g.cc?.ENGINE_VERSION ?? g.cc?.VERSION;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isWechatHost(candidate: unknown): candidate is WechatHost {
  return Boolean(
    candidate
    && typeof candidate === "object"
    && typeof (candidate as WechatHost).request === "function"
    && typeof (candidate as WechatHost).getStorageSync === "function",
  );
}

function isDouyinHost(candidate: unknown): candidate is DouyinHost {
  return Boolean(
    candidate
    && typeof candidate === "object"
    && typeof (candidate as DouyinHost).request === "function"
    && typeof (candidate as DouyinHost).getStorageSync === "function",
  );
}

function hasTapTapRuntime(): boolean {
  const g = globals();
  return Boolean(g.tap || g.window?.tap);
}

/**
 * Detects the active Cocos Creator 3.x export target without requiring a compile-time
 * import from Cocos Creator's virtual `"cc"` module.
 */
export function detectCocosTarget(options: {
  target?: CocosTargetSelection;
  cocos?: CocosEngineContext;
  wx?: WechatHost;
  tt?: DouyinHost;
} = {}): CocosRuntimeTarget {
  if (options.target && options.target !== "auto") {
    return options.target;
  }

  const sys = resolveCocosSys(options.cocos);
  const platform = typeof sys?.platform === "string" ? sys.platform.toUpperCase() : "";
  const os = typeof sys?.os === "string" ? sys.os.toLowerCase() : "";
  const nativeNamespace = resolveCocosNative(options.cocos);

  // 1. Native Android / iOS JSB builds
  if (sys?.isNative === true || platform === "ANDROID" || platform === "IOS") {
    if (platform === "ANDROID" || os.includes("android")) return "android";
    if (platform === "IOS" || os === "ios" || os.includes("iphone") || os.includes("ipad")) return "ios";
  }

  // 2. Explicit Cocos minigame platform tags
  if (platform === "BYTEDANCE_MINI_GAME" || platform === "DOUYIN_MINI_GAME") return "douyin";
  if (platform === "WECHAT_GAME" || platform === "WECHAT_MINI_PROGRAM") return "wechat";

  // 3. Explicit host object injection or runtime globals
  const g = globals();
  if (options.tt || (!hasTapTapRuntime() && isDouyinHost(g.tt))) return "douyin";
  if (options.wx || (!hasTapTapRuntime() && isWechatHost(g.wx))) return "wechat";

  // 4. Native JSB present even when cc.sys was not passed
  if (nativeNamespace?.reflection && sys?.isBrowser !== true) {
    const ua = g.navigator?.userAgent?.toLowerCase() ?? "";
    if (os.includes("android") || ua.includes("android")) return "android";
    if (os.includes("ios") || ua.includes("iphone") || ua.includes("ipad")) return "ios";
  }

  // 5. TapTap H5 vs generic Web browser
  if (hasTapTapRuntime()) return "taptap-h5";
  return "web";
}

export function buildCocosDeviceMetadata(
  baseDevice: Record<string, JsonValue> | undefined,
  cocos?: CocosEngineContext,
): Record<string, JsonValue> {
  const output: Record<string, JsonValue> = {};
  if (baseDevice) {
    for (const [key, value] of Object.entries(baseDevice)) {
      if (value !== undefined) output[key] = value;
    }
  }
  output.runtime = "cocos";
  output.engine = "cocos";
  const version = resolveCocosVersion(cocos);
  if (version) output.cocosVersion = version;
  const sys = resolveCocosSys(cocos);
  if (typeof sys?.platform === "string" && sys.platform && output.cocosPlatform === undefined) {
    output.cocosPlatform = sys.platform;
  }
  if (typeof sys?.osVersion === "string" && sys.osVersion && output.osVersion === undefined) {
    output.osVersion = sys.osVersion;
  }
  return output;
}

export function subscribeCocosLifecycle(
  cocos: CocosEngineContext | undefined,
  handlers: { onHide: () => void; onShow: () => void },
): () => void {
  const game = resolveCocosGame(cocos);
  if (!game || typeof game.on !== "function") return () => undefined;
  const hideEvent = game.EVENT_HIDE ?? "game_on_hide";
  const showEvent = game.EVENT_SHOW ?? "game_on_show";
  game.on(hideEvent, handlers.onHide);
  game.on(showEvent, handlers.onShow);
  return () => {
    game.off?.(hideEvent, handlers.onHide);
    game.off?.(showEvent, handlers.onShow);
  };
}
