import { utf8Bytes, type PerformanceEvent, type PerformanceSinkResult } from "./protocol.ts";

export interface PerformanceBatch { version: 1; userId: string; contextId: string; platform: string; events: readonly PerformanceEvent[] }
export interface PerformanceReply { status: number; body: unknown; retryAfterMs?: number }
export interface PerformanceDeliveryOptions {
  userId: string; contextId: string; sessionId: string; platform: string;
  send(batch: PerformanceBatch): Promise<PerformanceReply>;
  now(): number;
  random?: () => number;
}
/** Independent, memory-only admission queue. The host calls flush periodically.
 * One in-flight request; immutable identity and event IDs survive every retry.
 */
export function createPerformanceDelivery(options: PerformanceDeliveryOptions) {
  for (const key of ["userId", "contextId", "sessionId", "platform"] as const)
    if (typeof options[key] !== "string" || !options[key].length || options[key].length > 256) throw new Error(`Invalid performance delivery ${key}`);
  const identity = { userId: options.userId, contextId: options.contextId, platform: options.platform };
  const sessionId = options.sessionId;
  const queue: Array<{ event: PerformanceEvent; attempts: number }> = [];
  let busy: Promise<void> | undefined, stopped = false, next = 0, failures = 0, delivered = 0, dropped = 0;
  function prune() {
    if (busy) return;
    const now = options.now();
    for (let i = queue.length-1; i >= 0; i--) if (now-Date.parse(queue[i].event.occurredAt) >= 86400000 || queue[i].attempts >= 8) { queue.splice(i,1); dropped++; }
  }
  const sink = (event: PerformanceEvent): PerformanceSinkResult => {
    if (stopped) return "drop";
    let raw: string;
    try { raw = JSON.stringify(event); } catch { dropped++; return "drop"; }
    if (event.sessionId !== sessionId || utf8Bytes(raw) > 4096 || !Number.isFinite(Date.parse(event.occurredAt)) || options.now()-Date.parse(event.occurredAt) >= 86400000) { dropped++; return "drop"; }
    const existing = queue.find(x => x.event.id === event.id);
    if (existing) return JSON.stringify(existing.event) === raw ? "accepted" : "drop";
    prune();
    if (queue.length >= 64) return "retry";
    queue.push({ event: JSON.parse(raw), attempts: 0 });
    return "accepted";
  };
  function flush(): Promise<void> {
    if (busy) return busy;
    if (stopped || options.now() < next) return Promise.resolve();
    prune();
    const batch = queue.slice(0,16);
    if (!batch.length) return Promise.resolve();
    for (const item of batch) item.attempts++;
    const ids = new Set(batch.map(x => x.event.id));
    const forget = () => { for (let i = queue.length-1; i >= 0; i--) if (ids.has(queue[i].event.id)) queue.splice(i,1); };
    busy = Promise.resolve().then(async () => {
      let retryAfter = 0;
      try {
        const reply = await options.send({ version: 1, ...identity, events: batch.map(x => JSON.parse(JSON.stringify(x.event))) });
        if (stopped) return;
        retryAfter = Number.isFinite(reply.retryAfterMs) ? Math.min(300000, Math.max(0, reply.retryAfterMs!)) : 0;
        if (reply.status >= 200 && reply.status < 300) {
          const body = reply.body as { version?: unknown; results?: Array<{ id: string; status: string }> };
          if (body?.version !== 1 || !Array.isArray(body.results) || body.results.length !== batch.length || new Set(body.results.map(x => x?.id)).size !== batch.length || body.results.some(x => !x || !ids.has(x.id) || !["stored","duplicate","dropped"].includes(x.status))) throw new Error("Invalid performance acknowledgement");
          for (const result of body.results) if (result.status === "dropped") dropped++; else delivered++;
          forget(); failures = 0; next = 0; return;
        }
        // Authentication, disabled endpoint and invalid envelopes are terminal for this batch.
        if (reply.status >= 400 && reply.status < 500 && ![408,425,429].includes(reply.status)) { dropped += batch.length; forget(); failures = 0; next = 0; return; }
      } catch { /* A timeout or lost acknowledgement retains the original IDs. */ }
      failures++;
      const jitter = 0.8 + Math.max(0,Math.min(1,(options.random ?? Math.random)()))*0.4;
      next = options.now()+Math.max(retryAfter,Math.min(60000,1000*2**Math.min(failures-1,6))*jitter);
    }).finally(() => { busy = undefined; });
    return busy;
  }
  return { sink, flush,
    dispose() { stopped = true; dropped += queue.length; queue.length = 0; },
    status() { return { pending: queue.length, inFlight: !!busy, delivered, dropped, failures, nextAttemptAt: next, stopped }; },
  };
}
export type PerformanceDelivery = ReturnType<typeof createPerformanceDelivery>;
