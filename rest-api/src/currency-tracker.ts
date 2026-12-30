import type { CurrencySource, CurrencySummaryPayload } from "./types.ts";

export const MAX_CURRENCIES_PER_SESSION = 16;
export const MAX_PERSISTED_CURRENCIES = 64;
export const MAX_CURRENCY_KEY_LENGTH = 64;
export const CURRENCY_BACKGROUND_COOLDOWN_MS = 30_000;
export const CURRENCY_FIRST_THRESHOLD_MS = 60_000;
export const CURRENCY_SECOND_THRESHOLD_MS = 180_000;
export const CURRENCY_THIRD_THRESHOLD_MS = 300_000;
export const CURRENCY_STEP_THRESHOLD_MS = 300_000;

type CurrencyWindowBucket = {
  currency: string;
  sourceTotal: number;
  sourceAd: number;
  sourceIap: number;
  sinkTotal: number;
  txCount: number;
  windowStartFgMs: number;
  hasBalance: boolean;
  balanceBefore?: number;
  balanceAfter?: number;
  order: number;
};

type CurrencyLifetimeTotals = {
  cumulativeSource: number;
  cumulativeSourceAd: number;
  cumulativeSpent: number;
};

export type CurrencyFlushReason =
  | "scheduled"
  | "background"
  | "session_end"
  | "new_session"
  | "identity_switch"
  | "debug_switch"
  | "close";

function normalizeCurrencyKey(currency: unknown): string | undefined {
  if (typeof currency !== "string") return undefined;
  const trimmed = currency.trim();
  if (!trimmed || trimmed.length > MAX_CURRENCY_KEY_LENGTH) return undefined;
  return trimmed;
}

function normalizeCurrencySource(source: unknown): CurrencySource {
  if (source === "ad" || source === "iap") return source;
  return "gameplay";
}

function nonNegativeFinite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function nextCurrencyThresholdMs(sessionForegroundMs: number): number {
  if (sessionForegroundMs < CURRENCY_FIRST_THRESHOLD_MS) return CURRENCY_FIRST_THRESHOLD_MS;
  if (sessionForegroundMs < CURRENCY_SECOND_THRESHOLD_MS) return CURRENCY_SECOND_THRESHOLD_MS;
  if (sessionForegroundMs < CURRENCY_THIRD_THRESHOLD_MS) return CURRENCY_THIRD_THRESHOLD_MS;
  return (Math.floor(sessionForegroundMs / CURRENCY_STEP_THRESHOLD_MS) + 1) * CURRENCY_STEP_THRESHOLD_MS;
}

/**
 * In-memory O(1) currency aggregator with 16-currency per-session cap,
 * front-dense/back-sparse foreground schedule (1m -> 3m -> 5m -> +5m),
 * non-blocking lifecycle tail flush, and IEEE-754 DOUBLE lifetime totals.
 */
export class CurrencyAggregator {
  private readonly windowBuckets = new Map<string, CurrencyWindowBucket>();
  private readonly trackedCurrencies = new Set<string>();
  private readonly lifetimeTotals = new Map<string, CurrencyLifetimeTotals>();
  private readonly log?: (message: string) => void;
  private capWarned = false;
  private bucketOrder = 0;
  private totalsDirty = false;
  private nextScheduledFgMs = CURRENCY_FIRST_THRESHOLD_MS;
  private sessionFlushCount = 0;
  private lastBackgroundFlushAtMs?: number;

  constructor(log?: (message: string) => void) {
    this.log = log;
  }

  track(
    currency: string,
    delta: number,
    source: CurrencySource | string | undefined,
    balanceAfter: number | undefined,
    totalForegroundMs: number,
  ): boolean {
    const key = normalizeCurrencyKey(currency);
    if (!key) return false;
    if (typeof delta !== "number" || !Number.isFinite(delta) || delta === 0) return false;

    if (!this.trackedCurrencies.has(key)) {
      if (this.trackedCurrencies.size >= MAX_CURRENCIES_PER_SESSION) {
        if (!this.capWarned) {
          this.capWarned = true;
          try {
            this.log?.(`trackCurrency ignored: session currency cap (${MAX_CURRENCIES_PER_SESSION}) exceeded`);
          } catch { /* Diagnostics cannot disrupt gameplay. */ }
        }
        return false;
      }
      this.trackedCurrencies.add(key);
    }

    const normalizedSource = normalizeCurrencySource(source);
    const fgMs = nonNegativeFinite(totalForegroundMs);
    let bucket = this.windowBuckets.get(key);
    if (!bucket) {
      this.bucketOrder += 1;
      bucket = {
        currency: key,
        sourceTotal: 0,
        sourceAd: 0,
        sourceIap: 0,
        sinkTotal: 0,
        txCount: 0,
        windowStartFgMs: fgMs,
        hasBalance: false,
        order: this.bucketOrder,
      };
      this.windowBuckets.set(key, bucket);
    }

    let totals = this.lifetimeTotals.get(key);
    if (!totals) {
      totals = { cumulativeSource: 0, cumulativeSourceAd: 0, cumulativeSpent: 0 };
      this.lifetimeTotals.set(key, totals);
    }

    if (delta > 0) {
      bucket.sourceTotal += delta;
      totals.cumulativeSource += delta;
      if (normalizedSource === "ad") {
        bucket.sourceAd += delta;
        totals.cumulativeSourceAd += delta;
      } else if (normalizedSource === "iap") {
        bucket.sourceIap += delta;
      }
    } else {
      const spent = -delta;
      bucket.sinkTotal += spent;
      totals.cumulativeSpent += spent;
    }
    bucket.txCount += 1;
    this.totalsDirty = true;

    if (typeof balanceAfter === "number" && Number.isFinite(balanceAfter)) {
      if (!bucket.hasBalance) {
        bucket.hasBalance = true;
        bucket.balanceBefore = balanceAfter - delta;
      }
      bucket.balanceAfter = balanceAfter;
    }

    return true;
  }

  hasPendingBuckets(): boolean {
    return this.windowBuckets.size > 0;
  }

  isTotalsDirty(): boolean {
    return this.totalsDirty;
  }

  markTotalsClean(): void {
    this.totalsDirty = false;
  }

  drainScheduledIfDue(sessionForegroundMs: number, totalForegroundMs: number): CurrencySummaryPayload[] {
    const fg = nonNegativeFinite(sessionForegroundMs);
    if (fg < this.nextScheduledFgMs) return [];
    this.nextScheduledFgMs = nextCurrencyThresholdMs(fg);
    return this.drainBuckets("scheduled", totalForegroundMs, 0, false, true);
  }

  drainForLifecycle(
    reason: CurrencyFlushReason,
    options: {
      totalForegroundMs: number;
      nowMs: number;
      adInFlight?: boolean;
      force?: boolean;
    },
  ): CurrencySummaryPayload[] {
    return this.drainBuckets(
      reason,
      options.totalForegroundMs,
      options.nowMs,
      Boolean(options.adInFlight),
      Boolean(options.force),
    );
  }

  private drainBuckets(
    reason: CurrencyFlushReason,
    totalForegroundMs: number,
    nowMs: number,
    adInFlight: boolean,
    force: boolean,
  ): CurrencySummaryPayload[] {
    if (this.windowBuckets.size === 0) return [];
    if (reason === "background" && !force) {
      if (adInFlight) return [];
      if (
        this.sessionFlushCount > 0
        && this.lastBackgroundFlushAtMs !== undefined
        && nowMs >= this.lastBackgroundFlushAtMs
        && nowMs - this.lastBackgroundFlushAtMs < CURRENCY_BACKGROUND_COOLDOWN_MS
      ) {
        return [];
      }
    }

    const buckets = Array.from(this.windowBuckets.values())
      .filter((bucket) => bucket.txCount >= 1)
      .sort((a, b) => a.order - b.order);
    this.windowBuckets.clear();
    if (buckets.length === 0) return [];

    const totalFgMs = nonNegativeFinite(totalForegroundMs);
    const payloads: CurrencySummaryPayload[] = buckets.map((bucket) => {
      const totals = this.lifetimeTotals.get(bucket.currency);
      const payload: CurrencySummaryPayload = {
        currency: bucket.currency,
        windowDurationMs: Math.max(0, totalFgMs - bucket.windowStartFgMs),
        foregroundTimeMs: totalFgMs,
        sourceTotal: bucket.sourceTotal,
        sourceAd: bucket.sourceAd,
        sourceIap: bucket.sourceIap,
        sinkTotal: bucket.sinkTotal,
        txCount: bucket.txCount,
        cumulativeSource: totals?.cumulativeSource ?? 0,
        cumulativeSourceAd: totals?.cumulativeSourceAd ?? 0,
        cumulativeSpent: totals?.cumulativeSpent ?? 0,
      };
      if (bucket.hasBalance && bucket.balanceBefore !== undefined && bucket.balanceAfter !== undefined) {
        payload.balanceBefore = bucket.balanceBefore;
        payload.balanceAfter = bucket.balanceAfter;
      }
      return payload;
    });

    this.sessionFlushCount += 1;
    if (reason === "background") {
      this.lastBackgroundFlushAtMs = nowMs;
    }
    return payloads;
  }

  exportTotalsJson(): string {
    const out: Record<string, CurrencyLifetimeTotals> = {};
    const keys = Array.from(this.lifetimeTotals.keys()).sort((a, b) => a.localeCompare(b));
    let count = 0;
    for (const key of keys) {
      if (count >= MAX_PERSISTED_CURRENCIES) break;
      const totals = this.lifetimeTotals.get(key);
      if (!totals) continue;
      out[key] = {
        cumulativeSource: nonNegativeFinite(totals.cumulativeSource),
        cumulativeSourceAd: nonNegativeFinite(totals.cumulativeSourceAd),
        cumulativeSpent: nonNegativeFinite(totals.cumulativeSpent),
      };
      count += 1;
    }
    return JSON.stringify(out);
  }

  mergeRestoredTotalsJson(raw: string | null | undefined): boolean {
    if (typeof raw !== "string" || !raw.trim()) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;

    const preRestore = new Map(this.lifetimeTotals);
    this.lifetimeTotals.clear();
    let count = 0;
    for (const [rawKey, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (count >= MAX_PERSISTED_CURRENCIES) break;
      const key = normalizeCurrencyKey(rawKey);
      if (!key || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      this.lifetimeTotals.set(key, {
        cumulativeSource: nonNegativeFinite(record.cumulativeSource),
        cumulativeSourceAd: nonNegativeFinite(record.cumulativeSourceAd),
        cumulativeSpent: nonNegativeFinite(record.cumulativeSpent),
      });
      count += 1;
    }

    let mergedEarlyDeltas = false;
    for (const [key, deltaTotals] of preRestore.entries()) {
      const existing = this.lifetimeTotals.get(key) ?? {
        cumulativeSource: 0,
        cumulativeSourceAd: 0,
        cumulativeSpent: 0,
      };
      existing.cumulativeSource += nonNegativeFinite(deltaTotals.cumulativeSource);
      existing.cumulativeSourceAd += nonNegativeFinite(deltaTotals.cumulativeSourceAd);
      existing.cumulativeSpent += nonNegativeFinite(deltaTotals.cumulativeSpent);
      this.lifetimeTotals.set(key, existing);
      mergedEarlyDeltas = true;
    }
    if (mergedEarlyDeltas) this.totalsDirty = true;
    return true;
  }

  resetSession(): void {
    this.windowBuckets.clear();
    this.trackedCurrencies.clear();
    this.capWarned = false;
    this.bucketOrder = 0;
    this.nextScheduledFgMs = CURRENCY_FIRST_THRESHOLD_MS;
    this.sessionFlushCount = 0;
    this.lastBackgroundFlushAtMs = undefined;
  }

  resetAll(): void {
    this.resetSession();
    this.lifetimeTotals.clear();
    this.totalsDirty = false;
  }
}
