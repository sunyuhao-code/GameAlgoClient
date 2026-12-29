import type { MultiplayerSocketFactory } from "./multiplayer.ts";

export interface MiniGameSocketTask {
  send(options: { data: string | ArrayBuffer; fail?: (error: unknown) => void }): void;
  close(options?: { code?: number; reason?: string }): void;
  onOpen(callback: (event?: unknown) => void): void;
  onMessage(callback: (event: { data: string | ArrayBuffer }) => void): void;
  onError(callback: (event?: unknown) => void): void;
  onClose(callback: (event: { code?: number; reason?: string }) => void): void;
}

export interface MiniGameSocketHost {
  connectSocket?(options: { url: string }): MiniGameSocketTask;
}

/**
 * Adapts WeChat (`wx.connectSocket`) or Douyin (`tt.connectSocket`) SocketTask
 * to the standard WebSocket interface expected by `GameAlgoMatchmakingClient` and `connectRoom`.
 */
export function createMiniGameSocketFactory(host: MiniGameSocketHost): MultiplayerSocketFactory {
  return (url: string): WebSocket => {
    if (typeof host.connectSocket !== "function") {
      throw new Error("Mini-game host does not expose connectSocket");
    }
    const task = host.connectSocket({ url });
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const dispatch = (type: string, event: unknown): void => {
      for (const listener of listeners.get(type) ?? []) {
        listener(event);
      }
    };
    const adapter = {
      readyState: 0,
      binaryType: "arraybuffer",
      addEventListener(type: string, listener: (event: unknown) => void): void {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(listener);
      },
      removeEventListener(type: string, listener: (event: unknown) => void): void {
        listeners.get(type)?.delete(listener);
      },
      send(data: string | ArrayBufferLike | ArrayBufferView): void {
        if (adapter.readyState !== 1) throw new Error("room_connection_unavailable");
        if (typeof data === "string") {
          task.send({ data });
          return;
        }
        if (ArrayBuffer.isView(data)) {
          const copy = new Uint8Array(data.byteLength);
          copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
          task.send({ data: copy.buffer });
          return;
        }
        task.send({ data: data as ArrayBuffer });
      },
      close(code = 1000, reason = ""): void {
        if (adapter.readyState === 3) return;
        adapter.readyState = 2;
        task.close({ code, reason });
      },
    };
    task.onOpen((event) => {
      adapter.readyState = 1;
      dispatch("open", event ?? {});
    });
    task.onMessage((event) => {
      dispatch("message", { data: event?.data });
    });
    task.onError((event) => {
      dispatch("error", event ?? {});
    });
    task.onClose((event) => {
      adapter.readyState = 3;
      dispatch("close", { code: event?.code ?? 1000, reason: event?.reason ?? "" });
    });
    return adapter as unknown as WebSocket;
  };
}
