import { PerformanceCollector } from "./collector.ts";
import type { PerformanceCollectorOptions } from "./collector.ts";
import type { PerformanceEvent, PerformanceSinkResult } from "./protocol.ts";

export * from "./protocol.ts";
export { PerformanceCollector, FrameAccumulator } from "./public-core.ts";

export interface ManualPerformanceOptions extends PerformanceCollectorOptions {
  sink?: (event: PerformanceEvent) => PerformanceSinkResult | Promise<PerformanceSinkResult>;
  defer?: (callback: () => void) => void;
}

/** No DOM, timers, client or transport. The application owns frame/lifecycle clocks. */
export function createManualPerformanceMonitor(options: ManualPerformanceOptions) {
  const collector = new PerformanceCollector(options);
  let deferred = false;
  let sinkPending = false;
  let sinkFailures = 0;
  const defer = options.defer ?? (callback => { void Promise.resolve().then(callback); });
  function transfer(): void {
    if (sinkPending || !options.sink) return;
    sinkPending = true;
    // One underlying call at a time, even when a sink never settles. Disposal is
    // synchronous and bounded; it never awaits user-supplied work.
    void (async () => {
      try {
        for (let i = 0; i < 32; i++) {
          const event = collector.pending()[0];
          if (!event) break;
          if (options.wallNow() - Date.parse(event.occurredAt) > 86_400_000) { collector.settle(event.id, false); continue; }
          const result = await options.sink!(event);
          if (result === "accepted" || result === "drop") collector.settle(event.id, result === "accepted");
          else { sinkFailures++; break; }
        }
      } catch { sinkFailures++; }
      finally { sinkPending = false; }
    })();
  }
  return {
    frame(timestampMs = options.now()) {
      if (!collector.frame(timestampMs) || deferred) return;
      deferred = true;
      defer(() => { deferred = false; if (collector.windowDue) { collector.closeWindow("interval"); transfer(); } });
    },
    setScene(scene: string) { collector.setScene(scene); },
    pause(reason: string) { collector.pause(reason); transfer(); },
    resume(reason: string) { collector.resume(reason); },
    markReady() { collector.markReady(); },
    startLoading(name: string) { collector.startLoading(name); },
    endLoading(name: string) { collector.endLoading(name); },
    reportError(error: unknown, kind: "error" | "unhandledrejection" = "error", context = {}) { collector.error(kind, error, context); transfer(); },
    breadcrumb(label: string) { collector.breadcrumb(label); },
    reportRenderFault(kind: Parameters<PerformanceCollector["renderFault"]>[0], elapsedMs?: number) { collector.renderFault(kind, elapsedMs); transfer(); },
    flushFaults() { collector.flushFaults(); transfer(); },
    setCapabilities(capabilities: { longTasks: boolean; runtimeErrors: boolean }) { collector.setCapabilities(capabilities); },
    flush() { collector.closeWindow("manual"); transfer(); },
    dispose() { collector.dispose(); transfer(); },
    pendingEvents() { return collector.pending(); },
    settle(id: string, accepted: boolean) { collector.settle(id, accepted); },
    status() { return { ...collector.status(), sinkPending, sinkFailures }; },
  };
}

export type ManualPerformanceMonitor = ReturnType<typeof createManualPerformanceMonitor>;
