import { createPerformanceDelivery, type PerformanceDeliveryOptions, type PerformanceBatch, type PerformanceReply } from "../src/delivery.ts";

export type PerformanceHttpOptions = Omit<PerformanceDeliveryOptions, "send" | "now"> & {
  baseUrl: string; gameKey: string; allowLocalHttp?: boolean; now?: () => number;
};
export function performanceEndpoint(baseUrl: string, allowLocalHttp = false): string {
  // Miniapp hosts need not provide the browser URL global. Accept a deliberately
  // small absolute-URL grammar without credentials, escapes in the host or fragments.
  const match = /^(https?):\/\/(\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::([0-9]{1,5}))?(\/[^?#\s\\]*)?$/.exec(baseUrl);
  if (!match || (match[3] && (+match[3] < 1 || +match[3] > 65535)) || !(match[1] === "https" || (allowLocalHttp && ["localhost","127.0.0.1","[::1]"].includes(match[2])))) throw new Error("Performance delivery requires HTTPS (local HTTP must be explicit)");
  return `${baseUrl.replace(/\/+$/, "")}/v1/performance/batch`;
}
async function readAcknowledgement(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > 16384) { await reader.cancel(); throw new Error("Performance acknowledgement too large"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}
/** Explicit browser/headless opt-in; never imported by a default SDK entry. */
export function createFetchPerformanceDelivery(options: PerformanceHttpOptions & { fetch?: typeof fetch; autoStart?: boolean }) {
  const endpoint = performanceEndpoint(options.baseUrl, options.allowLocalHttp);
  if (!options.gameKey) throw new Error("Performance delivery requires a game key");
  const gameKey = options.gameKey;
  const send = options.fetch ?? globalThis.fetch;
  const controllers = new Set<AbortController>();
  const delivery = createPerformanceDelivery({ ...options, now: options.now ?? Date.now, send: async batch => {
    const controller = new AbortController(); controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await send(endpoint, { method: "POST", redirect: "error", credentials: "omit", signal: controller.signal, headers: { "content-type": "application/json", "X-GameAlgo-Key": gameKey }, body: JSON.stringify(batch) });
      const text = await readAcknowledgement(response);
      let body: unknown; try { body = JSON.parse(text); } catch { body = null; }
      const retry = response.headers.get("retry-after");
      return { status: response.status, body, retryAfterMs: retry ? Number(retry)*1000 : undefined };
    } finally { clearTimeout(timer); controllers.delete(controller); }
  } });
  const interval = options.autoStart === false ? undefined : setInterval(() => { void delivery.flush(); },5000);
  return { ...delivery, dispose() { if (interval !== undefined) clearInterval(interval); delivery.dispose(); for (const c of controllers) c.abort(); } };
}

export type PerformanceRequestHost = { request(options: { url: string; method: "POST"; data: string; header: Record<string,string>; timeout: number; success(reply: { statusCode: number; data: unknown; header?: Record<string,unknown> }): void; fail(error: unknown): void }): { abort?(): void } | void };
export function createMiniappPerformanceDelivery(options: PerformanceHttpOptions & { host: PerformanceRequestHost; autoStart?: boolean }) {
  const endpoint = performanceEndpoint(options.baseUrl, options.allowLocalHttp);
  if (!options.gameKey) throw new Error("Performance delivery requires a game key");
  const gameKey = options.gameKey;
  let handle: ReturnType<PerformanceRequestHost["request"]>;
  const delivery = createPerformanceDelivery({ ...options, now: options.now ?? Date.now, send: (batch: PerformanceBatch) => new Promise<PerformanceReply>((resolve, reject) => {
    handle = options.host.request({ url: endpoint, method: "POST", data: JSON.stringify(batch), header: { "content-type": "application/json", "X-GameAlgo-Key": gameKey }, timeout: 10000,
      success: r => { let body = r.data; if (typeof body === "string") { try { body = body.length <= 16384 ? JSON.parse(body) : null; } catch { body = null; } } resolve({ status: r.statusCode, body, retryAfterMs: Number(r.header?.["Retry-After"] ?? r.header?.["retry-after"])*1000 }); }, fail: reject });
  }) });
  const interval = options.autoStart === false ? undefined : setInterval(() => { void delivery.flush(); }, 5000);
  return { ...delivery, dispose() { if (interval !== undefined) clearInterval(interval); delivery.dispose(); handle?.abort?.(); } };
}
