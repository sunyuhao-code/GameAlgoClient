import type { JsonValue } from "../../rest-api/src/types.ts";
import { resolveCocosNative, type CocosEngineContext, type CocosJsbBridgeLike, type CocosReflectionLike } from "./runtime.ts";

export const COCOS_JSB_REPLY_CHANNEL = "gamepropel_cocos_reply";
export const COCOS_ANDROID_BRIDGE_CLASS = "com/gamepropel/cocos/GamePropelCocosBridge";
export const COCOS_IOS_BRIDGE_CLASS = "GamePropelCocosBridge";

export type CocosNativePlatform = "android" | "ios";

export interface CocosBridgeEnvelope<T = JsonValue> {
  id?: string | null;
  ok: boolean;
  result?: T;
  error?: string;
}

export interface CocosNativeTransport {
  initialize(inputJson: string): string;
  read(inputJson: string): string;
  send(inputJson: string): void;
  getForegroundTimeMs(): number;
  subscribe(listener: (replyJson: string) => void): () => void;
}

interface GlobalReceiveHost {
  __gamepropelCocosReceive?: (replyJson: string) => void;
}

export function createJsbNativeTransport(
  platform: CocosNativePlatform,
  cocos?: CocosEngineContext,
): CocosNativeTransport {
  const nativeNs = resolveCocosNative(cocos);
  const reflection: CocosReflectionLike | undefined = nativeNs?.reflection;
  if (!reflection || typeof reflection.callStaticMethod !== "function") {
    throw new Error(
      `Cocos native reflection is unavailable on ${platform}; pass { cocos: { native } } from 'cc' on native builds`,
    );
  }
  const bridge: CocosJsbBridgeLike | undefined = nativeNs?.bridge;

  const callSync = (method: string, androidSig: string, iosSelector: string, arg?: string): string => {
    const raw = platform === "android"
      ? (arg !== undefined
        ? reflection.callStaticMethod(COCOS_ANDROID_BRIDGE_CLASS, method, androidSig, arg)
        : reflection.callStaticMethod(COCOS_ANDROID_BRIDGE_CLASS, method, androidSig))
      : (arg !== undefined
        ? reflection.callStaticMethod(COCOS_IOS_BRIDGE_CLASS, iosSelector, arg)
        : reflection.callStaticMethod(COCOS_IOS_BRIDGE_CLASS, iosSelector));
    return typeof raw === "string" ? raw : String(raw ?? "");
  };

  return {
    initialize(inputJson: string): string {
      return callSync("initialize", "(Ljava/lang/String;)Ljava/lang/String;", "initialize:", inputJson);
    },
    read(inputJson: string): string {
      return callSync("read", "(Ljava/lang/String;)Ljava/lang/String;", "read:", inputJson);
    },
    send(inputJson: string): void {
      if (platform === "android") {
        reflection.callStaticMethod(COCOS_ANDROID_BRIDGE_CLASS, "send", "(Ljava/lang/String;)V", inputJson);
      } else {
        reflection.callStaticMethod(COCOS_IOS_BRIDGE_CLASS, "send:", inputJson);
      }
    },
    getForegroundTimeMs(): number {
      const raw = callSync("getForegroundTimeMs", "()Ljava/lang/String;", "getForegroundTimeMs");
      const parsed = Number(raw);
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
    },
    subscribe(listener: (replyJson: string) => void): () => void {
      const g = globalThis as unknown as GlobalReceiveHost;
      const previousGlobal = g.__gamepropelCocosReceive;
      g.__gamepropelCocosReceive = (replyJson: string) => {
        listener(replyJson);
        previousGlobal?.(replyJson);
      };

      let unhookBridge = (): void => undefined;
      if (bridge) {
        const previousOnNative = bridge.onNative ?? null;
        const chained = (arg0: string, arg1?: string): void => {
          if (arg0 === COCOS_JSB_REPLY_CHANNEL && typeof arg1 === "string") {
            listener(arg1);
            return;
          }
          previousOnNative?.(arg0, arg1);
        };
        bridge.onNative = chained;
        unhookBridge = () => {
          if (bridge.onNative === chained) {
            bridge.onNative = previousOnNative;
          }
        };
      }

      return () => {
        unhookBridge();
        if (g.__gamepropelCocosReceive) {
          g.__gamepropelCocosReceive = previousGlobal;
        }
      };
    },
  };
}

export class CocosNativeBridge {
  readonly platform: CocosNativePlatform;
  private readonly transport: CocosNativeTransport;
  private readonly pending = new Map<string, {
    resolve: (value: JsonValue) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly unsubscribe: () => void;
  private nextId = 0;
  private closed = false;

  constructor(
    platform: CocosNativePlatform,
    options: { cocos?: CocosEngineContext; transport?: CocosNativeTransport } = {},
  ) {
    this.platform = platform;
    this.transport = options.transport ?? createJsbNativeTransport(platform, options.cocos);
    this.unsubscribe = this.transport.subscribe((replyJson) => this.handleReply(replyJson));
  }

  initialize(options: Record<string, unknown>): Record<string, JsonValue> {
    const raw = this.transport.initialize(JSON.stringify(options));
    const parsed = this.parseEnvelope(raw);
    if (!parsed.ok) throw new Error(parsed.error || "Native SDK initialization failed");
    return (parsed.result && typeof parsed.result === "object" && !Array.isArray(parsed.result))
      ? (parsed.result as Record<string, JsonValue>)
      : {};
  }

  read<T extends JsonValue = JsonValue>(method: string, args: Record<string, unknown> = {}): T {
    if (this.closed) throw new Error("GameAlgo client is closed");
    const raw = this.transport.read(JSON.stringify({ method, args }));
    const parsed = this.parseEnvelope<T>(raw);
    if (!parsed.ok) throw new Error(parsed.error || `Native read failed: ${method}`);
    return (parsed.result === undefined ? null : parsed.result) as T;
  }

  send<T extends JsonValue = JsonValue>(
    method: string,
    args: Record<string, unknown> = {},
    timeoutMs = 30_000,
  ): Promise<T> {
    if (this.closed) return Promise.reject(new Error("GameAlgo client is closed"));
    const id = `cc_${++this.nextId}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error(`Native bridge timeout for ${method}`));
      }, Math.max(1_000, timeoutMs));
      (timer as { unref?: () => void }).unref?.();
      this.pending.set(id, {
        resolve: resolve as (value: JsonValue) => void,
        reject,
        timer,
      });
      try {
        this.transport.send(JSON.stringify({ id, method, args }));
      } catch (error) {
        const entry = this.pending.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(id);
        }
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  getForegroundTimeMs(): number {
    if (this.closed) return 0;
    try {
      return this.transport.getForegroundTimeMs();
    } catch {
      return 0;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("GameAlgo client is closed"));
      this.pending.delete(id);
    }
  }

  private handleReply(replyJson: string): void {
    let parsed: CocosBridgeEnvelope;
    try {
      parsed = this.parseEnvelope(replyJson);
    } catch {
      return;
    }
    const id = typeof parsed.id === "string" ? parsed.id : "";
    if (!id) return;
    const entry = this.pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    if (parsed.ok) {
      entry.resolve(parsed.result === undefined ? null : parsed.result);
    } else {
      entry.reject(new Error(parsed.error || "Native bridge error"));
    }
  }

  private parseEnvelope<T = JsonValue>(raw: string): CocosBridgeEnvelope<T> {
    if (!raw || typeof raw !== "string") {
      return { ok: false, error: "Empty response from native bridge" };
    }
    const parsed = JSON.parse(raw) as Partial<CocosBridgeEnvelope<T>>;
    return {
      id: parsed.id ?? null,
      ok: parsed.ok === true,
      result: parsed.result,
      error: typeof parsed.error === "string" ? parsed.error : undefined,
    };
  }
}
