import type {
  GameAlgoPlayerPhase,
  GameAlgoSessionCounters,
  GameAlgoSessionStatePatch,
  GameAlgoSessionStateSnapshot,
  GameAlgoSessionStateValue,
  GameAlgoSetPageOptions,
  JsonValue,
} from "./types.ts";
import { encodeUtf8 } from "./utf8.ts";

export const GAMEALGO_PLAYER_PHASES = [
  "loading",
  "onboarding",
  "lobby",
  "gameplay",
  "settlement",
  "monetization",
  "paused",
] as const;

const PLAYER_PHASE_SET = new Set<string>(GAMEALGO_PLAYER_PHASES);
const MAX_PAGE_ID_LENGTH = 64;
const MAX_PAGE_TRAIL_LENGTH = 5;
const MAX_CUSTOM_STATE_KEYS = 16;
const MAX_CUSTOM_STATE_STRING_LENGTH = 64;
const MAX_CUSTOM_STATE_BYTES = 1024;
const CUSTOM_STATE_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/;

function utf8ByteLength(value: string): number {
  return encodeUtf8(value).byteLength;
}

function emptyCounters(): GameAlgoSessionCounters {
  return {
    levelsStarted: 0,
    levelsCompleted: 0,
    levelsFailed: 0,
    adsViewed: 0,
    purchases: 0,
  };
}

export function normalizePlayerPhase(phase: unknown): GameAlgoPlayerPhase | undefined {
  if (typeof phase !== "string") return undefined;
  const normalized = phase.trim();
  return PLAYER_PHASE_SET.has(normalized) ? (normalized as GameAlgoPlayerPhase) : undefined;
}

export function normalizePageName(pageName: unknown): string | undefined {
  if (typeof pageName !== "string") return undefined;
  const trimmed = pageName.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_PAGE_ID_LENGTH ? trimmed.slice(0, MAX_PAGE_ID_LENGTH) : trimmed;
}

export const normalizePageId = normalizePageName;

export function isValidCustomStateKey(key: string): boolean {
  return CUSTOM_STATE_KEY_PATTERN.test(key);
}

/**
 * Bounded per-session state tracker shared by JS/TS SDKs.
 * Maintains exit page, foreground page dwell duration, standardized player phase,
 * recent page trail, auto-aggregated standard event counters, and bounded customState.
 */
export class GameAlgoSessionStateStore {
  private currentPage?: string;
  private pageEnteredForegroundMs = 0;
  private playerPhase?: GameAlgoPlayerPhase;
  private pageTrail: string[] = [];
  private counters: GameAlgoSessionCounters = emptyCounters();
  private customState: Record<string, GameAlgoSessionStateValue> = {};
  private readonly warn?: (message: string) => void;

  constructor(warn?: (message: string) => void) {
    this.warn = warn;
  }

  setPage(pageName: string, foregroundNowMs: number, options?: GameAlgoSetPageOptions): boolean {
    const normalizedPage = normalizePageName(pageName);
    if (!normalizedPage) {
      this.warn?.("setPage ignored: pageName must be a non-empty string");
      return false;
    }

    const safeForegroundMs = Number.isFinite(foregroundNowMs) ? Math.max(0, foregroundNowMs) : 0;
    const isPageChange = normalizedPage !== this.currentPage;

    if (isPageChange) {
      this.currentPage = normalizedPage;
      this.pageEnteredForegroundMs = safeForegroundMs;
      if (this.pageTrail[this.pageTrail.length - 1] !== normalizedPage) {
        this.pageTrail.push(normalizedPage);
        if (this.pageTrail.length > MAX_PAGE_TRAIL_LENGTH) {
          this.pageTrail.splice(0, this.pageTrail.length - MAX_PAGE_TRAIL_LENGTH);
        }
      }
      if (options && options.phase !== undefined) {
        this.applyPhaseOption(options.phase, true);
      } else {
        this.playerPhase = undefined;
      }
      return true;
    }

    if (options && options.phase !== undefined) {
      return this.applyPhaseOption(options.phase, false);
    }
    return false;
  }

  private applyPhaseOption(rawPhase: unknown, clearOnEmpty: boolean): boolean {
    if (rawPhase === null || rawPhase === "") {
      const changed = this.playerPhase !== undefined;
      this.playerPhase = undefined;
      return changed;
    }
    const valid = normalizePlayerPhase(rawPhase);
    if (!valid) {
      if (clearOnEmpty) this.playerPhase = undefined;
      this.warn?.(`setPage ignored invalid playerPhase: ${String(rawPhase)}`);
      return false;
    }
    const changed = this.playerPhase !== valid;
    this.playerPhase = valid;
    return changed;
  }

  setSessionState(patch: GameAlgoSessionStatePatch): boolean {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      this.warn?.("setSessionState ignored: patch must be a plain object");
      return false;
    }

    let changed = false;
    const entries = Object.entries(patch);

    // Apply deletions first so removed keys free key-count and byte budget in the same patch.
    for (const [key, value] of entries) {
      if (value === null || value === undefined) {
        if (Object.prototype.hasOwnProperty.call(this.customState, key)) {
          delete this.customState[key];
          changed = true;
        }
      }
    }

    for (const [key, rawValue] of entries) {
      if (rawValue === null || rawValue === undefined) continue;
      if (!isValidCustomStateKey(key)) {
        this.warn?.(`setSessionState ignored invalid key "${key}"`);
        continue;
      }

      let value: GameAlgoSessionStateValue;
      if (typeof rawValue === "string") {
        value = rawValue.length > MAX_CUSTOM_STATE_STRING_LENGTH
          ? rawValue.slice(0, MAX_CUSTOM_STATE_STRING_LENGTH)
          : rawValue;
      } else if (typeof rawValue === "boolean") {
        value = rawValue;
      } else if (typeof rawValue === "number") {
        if (!Number.isFinite(rawValue)) {
          this.warn?.(`setSessionState ignored non-finite number for key "${key}"`);
          continue;
        }
        value = rawValue;
      } else {
        this.warn?.(`setSessionState ignored non-scalar value for key "${key}"`);
        continue;
      }

      const exists = Object.prototype.hasOwnProperty.call(this.customState, key);
      if (!exists && Object.keys(this.customState).length >= MAX_CUSTOM_STATE_KEYS) {
        this.warn?.(`setSessionState ignored key "${key}": max ${MAX_CUSTOM_STATE_KEYS} keys exceeded`);
        continue;
      }

      const previous = this.customState[key];
      if (exists && Object.is(previous, value)) continue;

      this.customState[key] = value;
      if (utf8ByteLength(JSON.stringify(this.customState)) > MAX_CUSTOM_STATE_BYTES) {
        if (exists) this.customState[key] = previous;
        else delete this.customState[key];
        this.warn?.(`setSessionState ignored key "${key}": customState exceeds ${MAX_CUSTOM_STATE_BYTES} UTF-8 bytes`);
        continue;
      }
      changed = true;
    }

    return changed;
  }

  clearSessionState(keys?: readonly string[]): boolean {
    if (keys === undefined) {
      if (Object.keys(this.customState).length === 0) return false;
      this.customState = {};
      return true;
    }
    if (!Array.isArray(keys)) return false;
    let changed = false;
    for (const key of keys) {
      if (typeof key === "string" && Object.prototype.hasOwnProperty.call(this.customState, key)) {
        delete this.customState[key];
        changed = true;
      }
    }
    return changed;
  }

  recordStandardEvent(eventType: string, payload?: Record<string, unknown>): void {
    switch (eventType) {
      case "level_start":
        this.counters.levelsStarted += 1;
        break;
      case "level_end": {
        const result = typeof payload?.result === "string" ? payload.result.trim().toLowerCase() : "";
        if (result === "win") this.counters.levelsCompleted += 1;
        else if (result === "lose") this.counters.levelsFailed += 1;
        break;
      }
      case "ad_view":
        this.counters.adsViewed += 1;
        break;
      case "purchase":
        this.counters.purchases += 1;
        break;
      default:
        break;
    }
  }

  hasAnyState(): boolean {
    return this.currentPage !== undefined
      || this.playerPhase !== undefined
      || this.pageTrail.length > 0
      || this.hasCounters()
      || Object.keys(this.customState).length > 0;
  }

  hasExplicitState(): boolean {
    return this.currentPage !== undefined
      || this.playerPhase !== undefined
      || Object.keys(this.customState).length > 0;
  }

  private hasCounters(): boolean {
    return this.counters.levelsStarted > 0
      || this.counters.levelsCompleted > 0
      || this.counters.levelsFailed > 0
      || this.counters.adsViewed > 0
      || this.counters.purchases > 0;
  }

  snapshot(foregroundNowMs: number): GameAlgoSessionStateSnapshot {
    const out: GameAlgoSessionStateSnapshot = {};
    if (this.currentPage !== undefined) {
      out.currentPage = this.currentPage;
      const safeForegroundMs = Number.isFinite(foregroundNowMs) ? Math.max(0, foregroundNowMs) : 0;
      out.currentPageDurationMs = Math.max(0, Math.round(safeForegroundMs - this.pageEnteredForegroundMs));
    }
    if (this.pageTrail.length >= 2) {
      out.previousPage = this.pageTrail[this.pageTrail.length - 2];
    }
    if (this.playerPhase !== undefined) {
      out.playerPhase = this.playerPhase;
    }
    if (this.pageTrail.length > 0) {
      out.pageTrail = [...this.pageTrail];
    }
    if (this.hasCounters()) {
      out.sessionCounters = { ...this.counters };
    }
    if (Object.keys(this.customState).length > 0) {
      out.customState = { ...this.customState };
    }
    return out;
  }

  reset(foregroundNowMs: number): void {
    this.currentPage = undefined;
    this.pageEnteredForegroundMs = Number.isFinite(foregroundNowMs) ? Math.max(0, foregroundNowMs) : 0;
    this.playerPhase = undefined;
    this.pageTrail = [];
    this.counters = emptyCounters();
    this.customState = {};
  }
}

export function sanitizeRestoredSessionStateSnapshot(raw: unknown): GameAlgoSessionStateSnapshot | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  const out: GameAlgoSessionStateSnapshot = {};

  const currentPage = normalizePageId(input.currentPage);
  if (currentPage) out.currentPage = currentPage;

  const previousPage = normalizePageId(input.previousPage);
  if (previousPage) out.previousPage = previousPage;

  if (typeof input.currentPageDurationMs === "number" && Number.isFinite(input.currentPageDurationMs) && input.currentPageDurationMs >= 0) {
    out.currentPageDurationMs = Math.round(input.currentPageDurationMs);
  }

  const playerPhase = normalizePlayerPhase(input.playerPhase);
  if (playerPhase) out.playerPhase = playerPhase;

  if (Array.isArray(input.pageTrail)) {
    const trail: string[] = [];
    for (const item of input.pageTrail) {
      const normalized = normalizePageId(item);
      if (normalized && trail[trail.length - 1] !== normalized) {
        trail.push(normalized);
      }
    }
    if (trail.length > 0) out.pageTrail = trail.slice(-MAX_PAGE_TRAIL_LENGTH);
  }
  if (!out.previousPage && out.pageTrail && out.pageTrail.length >= 2) {
    out.previousPage = out.pageTrail[out.pageTrail.length - 2];
  }

  if (input.sessionCounters && typeof input.sessionCounters === "object" && !Array.isArray(input.sessionCounters)) {
    const c = input.sessionCounters as Record<string, unknown>;
    const counter = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);
    const counters: GameAlgoSessionCounters = {
      levelsStarted: counter(c.levelsStarted),
      levelsCompleted: counter(c.levelsCompleted),
      levelsFailed: counter(c.levelsFailed),
      adsViewed: counter(c.adsViewed),
      purchases: counter(c.purchases),
    };
    if (counters.levelsStarted || counters.levelsCompleted || counters.levelsFailed || counters.adsViewed || counters.purchases) {
      out.sessionCounters = counters;
    }
  }

  if (input.customState && typeof input.customState === "object" && !Array.isArray(input.customState)) {
    const store = new GameAlgoSessionStateStore();
    store.setSessionState(input.customState as GameAlgoSessionStatePatch);
    const cleaned = store.snapshot(0).customState;
    if (cleaned && Object.keys(cleaned).length > 0) {
      out.customState = cleaned;
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

export function sanitizeStructuredSessionEndField(key: string, value: JsonValue): JsonValue | undefined {
  if (key === "pageTrail" && Array.isArray(value)) {
    const trail = value
      .map((item) => normalizePageId(item))
      .filter((item): item is string => item !== undefined)
      .slice(-MAX_PAGE_TRAIL_LENGTH);
    return trail;
  }
  if (key === "sessionCounters" && value && typeof value === "object" && !Array.isArray(value)) {
    const raw = value as Record<string, JsonValue>;
    const out: Record<string, number> = {};
    for (const counterKey of ["levelsStarted", "levelsCompleted", "levelsFailed", "adsViewed", "purchases"] as const) {
      const n = raw[counterKey];
      out[counterKey] = typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
    }
    return out;
  }
  if (key === "customState" && value && typeof value === "object" && !Array.isArray(value)) {
    const store = new GameAlgoSessionStateStore();
    store.setSessionState(value as GameAlgoSessionStatePatch);
    return store.snapshot(0).customState ?? {};
  }
  return undefined;
}
