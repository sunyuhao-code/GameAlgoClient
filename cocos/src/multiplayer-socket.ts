import type { MultiplayerSocketFactory } from "../../taptap-h5/src/multiplayer.ts";
import { createMiniGameSocketFactory, type MiniGameSocketHost } from "../../taptap-h5/src/minigame-socket.ts";

export { createMiniGameSocketFactory, type MiniGameSocketHost, type MiniGameSocketTask } from "../../taptap-h5/src/minigame-socket.ts";

export function resolveCocosSocketFactory(options: {
  explicit?: MultiplayerSocketFactory;
  wx?: unknown;
  tt?: unknown;
}): MultiplayerSocketFactory | undefined {
  if (options.explicit) return options.explicit;
  if (typeof WebSocket !== "undefined") return undefined;
  const g = globalThis as unknown as { wx?: MiniGameSocketHost; tt?: MiniGameSocketHost };
  const host = (options.tt as MiniGameSocketHost | undefined)
    ?? (options.wx as MiniGameSocketHost | undefined)
    ?? g.tt
    ?? g.wx;
  if (host && typeof host.connectSocket === "function") {
    return createMiniGameSocketFactory(host);
  }
  return undefined;
}
