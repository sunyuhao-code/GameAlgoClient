import type { PerformanceEvent, PerformancePayload, PerformanceSinkResult } from "./protocol.ts";
import { reservePerformanceBudget, type PerformanceBudgetStore } from "./budget.ts";
export * from "./budget.ts";
export const PERFORMANCE_EVENT_TYPES = Object.freeze(["_sdk_perf_environment","_sdk_perf_window","_sdk_perf_loading","_sdk_perf_fault"] as const);

export interface PerformanceDeliveryOptions {
  /** Stable game + user identity, never a session or build ID. */
  scope: string;
  sessionId: string;
  budget: PerformanceBudgetStore;
  /** Public tracker admission only. Its existing queue owns HTTP, ACK and retries. */
  track(type: string, payload: PerformancePayload, options: { sessionId: string; timestamp: string }): boolean | Promise<boolean>;
  /** Must return false after a user/session change; queued records are never relabelled. */
  isCurrentIdentity(): boolean;
  now?: () => number;
}
/** Optional bridge into the existing SDK tracker. No HTTP or second delivery queue. */
export function createPerformanceDelivery(options: PerformanceDeliveryOptions) {
  if (!options.scope.trim() || options.scope.length > 256 || !options.sessionId.trim()) throw new Error("Invalid performance identity");
  const scope=options.scope, session=options.sessionId, now=options.now ?? Date.now;
  let stopped=false, busy=false, accepted=0, dropped=0, limited=0;
  const sink = async (event: PerformanceEvent): Promise<PerformanceSinkResult> => {
    try { if (stopped || event.sessionId !== session || !options.isCurrentIdentity()) { dropped++; return "drop"; } }
    catch { dropped++; return "drop"; }
    if (busy) return "retry";
    busy=true;
    try {
      if (!PERFORMANCE_EVENT_TYPES.includes(event.type) || !Number.isFinite(Date.parse(event.occurredAt)) || now()-Date.parse(event.occurredAt)>=86400000) { dropped++;return "drop"; }
      const decision = await options.budget.transaction(scope, state => reservePerformanceBudget(state,event,now()));
      if (decision !== "allow") { limited++;dropped++;return "drop"; }
      if (stopped || !options.isCurrentIdentity()) { dropped++;return "drop"; }
      const ok=await options.track(event.type,event.payload,{sessionId:session,timestamp:event.occurredAt});
      if (ok) { accepted++;return "accepted"; }
      dropped++;return "drop";
    } catch { dropped++; return "drop"; } // Fail closed; never bypass a broken persistent quota store.
    finally { busy=false; }
  };
  return { sink, dispose() { stopped=true; }, status() { return { accepted, dropped, limited, inFlight:busy, stopped }; } };
}
