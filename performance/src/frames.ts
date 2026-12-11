import { FRAME_BUCKET_UPPER_MS, FRAME_HISTOGRAM_VERSION } from "./protocol.ts";
import type { PerformanceValue } from "./protocol.ts";

/** Constant memory; record() does not allocate, read a clock, or call host APIs. */
export class FrameAccumulator {
  private previous: number | undefined;
  private readonly buckets = new Float64Array(FRAME_BUCKET_UPPER_MS.length);
  count = 0;
  totalMs = 0;
  maxMs = 0;
  over50 = 0;
  over100 = 0;
  over250 = 0;
  largeGaps = 0;
  invalidIntervals = 0;

  record(timestampMs: number): void {
    if (!Number.isFinite(timestampMs) || timestampMs < 0) {
      this.invalidIntervals++;
      this.previous = undefined;
      return;
    }
    const previous = this.previous;
    this.previous = timestampMs;
    if (previous === undefined) return;
    const interval = timestampMs - previous;
    if (interval <= 0) { this.invalidIntervals++; return; }
    this.count++;
    this.totalMs += interval;
    if (interval > this.maxMs) this.maxMs = interval;
    if (interval > 50) this.over50++;
    if (interval > 100) this.over100++;
    if (interval > 250) this.over250++;
    if (interval > 1000) this.largeGaps++;
    let low = 0;
    let high = FRAME_BUCKET_UPPER_MS.length - 1;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (interval <= FRAME_BUCKET_UPPER_MS[mid]) high = mid;
      else low = mid + 1;
    }
    this.buckets[low]++;
  }

  breakSequence(): void { this.previous = undefined; }
  get previousTimestamp(): number | undefined { return this.previous; }

  snapshot(): Record<string, PerformanceValue> {
    const result: Record<string, PerformanceValue> = {
      interval_count: this.count,
      interval_sum_ms: this.totalMs,
      interval_max_ms: this.maxMs,
      fps_mean: this.totalMs > 0 && Number.isFinite(1000 * this.count / this.totalMs) ? 1000 * this.count / this.totalMs : null,
      over_50ms_count: this.over50,
      over_100ms_count: this.over100,
      over_250ms_count: this.over250,
      unclassified_large_gap_count: this.largeGaps,
      invalid_interval_count: this.invalidIntervals,
      histogram_version: FRAME_HISTOGRAM_VERSION,
    };
    for (let i = 0; i < this.buckets.length; i++) result[`hist_${String(i).padStart(2, "0")}`] = this.buckets[i];
    return result;
  }

  reset(preserveSequence = false): void {
    if (!preserveSequence) this.previous = undefined;
    this.buckets.fill(0);
    this.count = this.totalMs = this.maxMs = 0;
    this.over50 = this.over100 = this.over250 = this.largeGaps = this.invalidIntervals = 0;
  }
}
