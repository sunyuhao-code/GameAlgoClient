import { createManualPerformanceMonitor } from "./manual.ts";
import type { ManualPerformanceOptions } from "./manual.ts";

type Handler = (value?: unknown) => void;
export interface MiniappPerformanceHost {
  onShow?: (handler: Handler) => void;
  offShow?: (handler: Handler) => void;
  onHide?: (handler: Handler) => void;
  offHide?: (handler: Handler) => void;
  onError?: (handler: Handler) => void;
  offError?: (handler: Handler) => void;
  onUnhandledRejection?: (handler: Handler) => void;
  offUnhandledRejection?: (handler: Handler) => void;
}

export interface MiniappPerformanceOptions extends Omit<ManualPerformanceOptions, "frameSource"> {
  host?: MiniappPerformanceHost;
  captureErrors?: boolean;
}

export function createMiniappPerformanceMonitor(options: MiniappPerformanceOptions, platform: string) {
  const cleanup: Array<() => void> = [];
  function detach() {
    for (const remove of cleanup.splice(0)) { try { remove(); } catch { /* host teardown */ } }
  }
  const schedule = options.defer ?? (callback => { void Promise.resolve().then(callback); });
  const monitor = createManualPerformanceMonitor({ ...options, frameSource: "engine", environment: { ...options.environment, platform },
    defer: callback => schedule(() => { callback(); if (!monitor.status().active) detach(); }),
  });
  function prune() { if (!monitor.status().active) detach(); }
  const host = options.host;
  function subscribe(on: keyof MiniappPerformanceHost, off: keyof MiniappPerformanceHost, callback: Handler): boolean {
    if (!host?.[on] || !host[off]) return false; // never leave an unremovable listener
    try { host[on]!(callback); cleanup.push(() => host[off]!(callback)); return true; }
    catch { return false; }
  }
  if (monitor.status().active) {
    subscribe("onHide", "offHide", () => { monitor.pause("host:hidden"); prune(); });
    subscribe("onShow", "offShow", () => monitor.resume("host:hidden"));
    if (options.captureErrors !== false) {
      const errors = subscribe("onError", "offError", error => monitor.reportError(error));
      subscribe("onUnhandledRejection", "offUnhandledRejection", value => {
        let reason = value;
        try { if (value && typeof value === "object" && "reason" in value) reason = value.reason; } catch { /* hostile host value */ }
        monitor.reportError(reason, "unhandledrejection");
      });
      monitor.setCapabilities({ longTasks: false, runtimeErrors: errors });
    }
  }
  let disposed = false;
  return { ...monitor,
    // Keep user pause names independent of the host's visibility pause.
    pause(reason: string) { monitor.pause(`game:${reason}`); prune(); },
    resume(reason: string) { monitor.resume(`game:${reason}`); },
    setScene(scene: string) { monitor.setScene(scene); prune(); },
    flush() { monitor.flush(); prune(); },
    dispose() {
      if (disposed) return;
      disposed = true;
      detach();
      monitor.dispose();
    },
  };
}
