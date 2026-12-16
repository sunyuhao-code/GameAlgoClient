/** Portable performance protocol. No browser, SDK client, storage or transport dependencies. */
export const PERFORMANCE_SCHEMA_VERSION = 1;
export const FRAME_HISTOGRAM_VERSION = 1;
/** Inclusive upper bounds in milliseconds; the last bucket is the overflow bucket. */
export const FRAME_BUCKET_UPPER_MS: readonly number[] = Object.freeze([
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
  25, 34, 50, 75, 100, 150, 250, 500, 1000, 2000, 5000, Infinity,
]);

export type PerformanceValue = string | number | boolean | null;
export type PerformancePayload = Readonly<Record<string, PerformanceValue>>;
export type PerformanceEventType =
  | "_sdk_perf_environment" | "_sdk_perf_window" | "_sdk_perf_loading" | "_sdk_perf_fault";
export type FrameSource = "engine" | "raf" | "display" | "none";
export type WindowCloseReason = "interval" | "manual" | "scene" | "pause" | "dispose" | "budget_exhausted";

export interface PerformanceEvent {
  /** Stable across sink retries. The existing tracker owns HTTP event IDs; monitoring_id + sequence correlates this record. */
  readonly id: string;
  readonly type: PerformanceEventType;
  readonly sessionId: string;
  readonly occurredAt: string;
  readonly payload: PerformancePayload;
}

/** accepted means ownership transferred to the sink, not server acknowledgement. */
export type PerformanceSinkResult = "accepted" | "retry" | "drop";

export function boundedText(value: unknown, limit: number): string {
  return typeof value === "string" ? value.slice(0, limit) : "";
}

export function hash32(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  return hash >>> 0;
}

export function isSessionSampled(key: string, rate: number): boolean {
  return Number.isFinite(rate) && rate > 0 && (rate >= 1 || hash32(key) / 0x100000000 < rate);
}

/** No TextEncoder dependency so native ports can use the same byte-budget fixtures. */
export function utf8Bytes(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes++;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length
      && value.charCodeAt(i + 1) >= 0xdc00 && value.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}
