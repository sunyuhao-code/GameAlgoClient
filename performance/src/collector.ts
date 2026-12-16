import { FrameAccumulator } from "./frames.ts";
import { boundedText, hash32, isSessionSampled, PERFORMANCE_SCHEMA_VERSION, utf8Bytes } from "./protocol.ts";
import type { FrameSource, PerformanceEvent, PerformanceEventType, PerformancePayload, PerformanceValue, WindowCloseReason } from "./protocol.ts";

export interface PerformanceCollectorOptions {
  enabled?: boolean;
  /** Scope this to one SDK session and recreate the collector when identity/session changes. */
  sessionId: string;
  /** Unique per collector instance, including concurrent tabs. */
  monitoringId: string;
  buildId: string;
  frameSource: FrameSource;
  sampleRate?: number;
  /** Errors are sampled independently from frame measurements. */
  faultSampleRate?: number;
  /** Opt in to partial windows for development; production accumulates active time. */
  emitPartialWindows?: boolean;
  context?: () => PerformancePayload;
  snapshot?: () => PerformancePayload;
  sampleKey?: string;
  policyVersion?: string;
  targetFps?: number;
  scene?: string;
  bootStartMs?: number;
  firstWindowMs?: number;
  windowMs?: number;
  maxWindows?: number;
  maxFaults?: number;
  maxLoadings?: number;
  now: () => number;
  wallNow: () => number;
  environment?: PerformancePayload;
}

type FaultEntry = { fingerprint: string; kind: string; name: string; message: string; stack: string; count: number; pending: number };
type Loading = { start: number; pauseEpoch: number };

export class PerformanceCollector {
  readonly sampled: boolean;
  readonly enabled: boolean;
  readonly faultsSampled: boolean;
  private readonly options: PerformanceCollectorOptions;
  private readonly frames = new FrameAccumulator();
  private readonly pauses = new Set<string>();
  private readonly faults = new Map<string, FaultEntry>();
  private readonly loadings = new Map<string, Loading>();
  private readonly queue: PerformanceEvent[] = [];
  private readonly firstWindowMs: number;
  private readonly windowMs: number;
  private readonly maxWindows: number;
  private readonly maxFaults: number;
  private readonly maxLoadings: number;
  private readonly sampleRate: number;
  private scene: string;
  private mixedScenes = false;
  private readonly faultSampleRate: number;
  private readonly breadcrumbs: Array<{ label: string; at: number }> = [];
  private faultMinute = -1;
  private faultMinuteCount = 0;
  private renderFaultEvents = 0;
  private contextLosses = 0;
  private contextRestores = 0;
  private readonly startedAt: number;
  private windowStart: number;
  private sequence = 0;
  private windows = 0;
  private faultEvents = 0;
  private loadingEvents = 0;
  private pauseEpoch = 0;
  private readyMarked = false;
  private stopped = false;
  private disposed = false;
  private errorCount = 0;
  private suppressedFaults = 0;
  private longTaskCount = 0;
  private longTaskMs = 0;
  private longTaskMaxMs = 0;
  private unattributedLongTasks = 0;
  private droppedEvents = 0;
  private acceptedEvents = 0;
  private longTasksAvailable = false;
  private runtimeErrorsAvailable = false;
  private pauseLimitReached = false;

  constructor(options: PerformanceCollectorOptions) {
    this.options = { ...options };
    if (!options.sessionId.trim() || options.sessionId.length > 128
      || !options.monitoringId.trim() || options.monitoringId.length > 128
      || !options.buildId.trim() || options.buildId.length > 128) {
      throw new Error("Performance sessionId, monitoringId and buildId must contain 1–128 characters");
    }
    this.enabled = options.enabled === true;
    this.sampleRate = options.sampleRate === undefined ? 0.1
      : Number.isFinite(options.sampleRate) ? Math.max(0, Math.min(1, options.sampleRate)) : 0;
    this.sampled = this.enabled && isSessionSampled(options.sampleKey ?? options.sessionId, this.sampleRate);
    this.faultSampleRate = options.faultSampleRate === undefined ? 1
      : Number.isFinite(options.faultSampleRate) ? Math.max(0, Math.min(1, options.faultSampleRate)) : 0;
    this.faultsSampled = this.enabled && isSessionSampled(options.sampleKey ?? options.sessionId, this.faultSampleRate);
    this.firstWindowMs = boundedNumber(options.firstWindowMs, 300_000, 1, 300_000);
    this.windowMs = boundedNumber(options.windowMs, 300_000, 1, 300_000);
    this.maxWindows = boundedNumber(options.maxWindows, 1, 1, 20);
    this.maxFaults = boundedNumber(options.maxFaults, 20, 0, 20);
    this.maxLoadings = boundedNumber(options.maxLoadings, 4, 0, 4);
    this.scene = boundedText(options.scene, 64) || "unknown";
    this.startedAt = this.windowStart = options.now();
    if (this.sampled) {
      this.enqueue("_sdk_perf_environment", { ...safeEnvironment(options.environment), frame_source: options.frameSource });
    }
  }

  get active(): boolean { return !this.disposed && (this.measurementActive || this.faultsActive); }
  get measurementActive(): boolean { return this.sampled && !this.stopped && !this.disposed; }
  get faultsActive(): boolean { return this.faultsSampled && !this.disposed; }
  get collecting(): boolean { return this.measurementActive && this.pauses.size === 0 && !this.pauseLimitReached; }
  get windowDue(): boolean { return this.collecting && this.frames.totalMs >= (this.windows === 0 ? this.firstWindowMs : this.windowMs); }

  /** Set by a host adapter after successfully installing its optional observers. */
  setCapabilities(capabilities: { longTasks: boolean; runtimeErrors: boolean }): void {
    this.longTasksAvailable = capabilities.longTasks;
    this.runtimeErrorsAvailable = capabilities.runtimeErrors;
  }

  /** Returns whether a window is due. The adapter closes it outside the frame callback. */
  frame(timestampMs: number): boolean {
    if (!this.collecting || this.options.frameSource === "none") return false;
    this.frames.record(timestampMs);
    return this.windowDue;
  }

  setScene(scene: string): void {
    const next = boundedText(scene, 64) || "unknown";
    if (next === this.scene || !this.active) return;
    this.closeWindow("scene");
    if (this.frames.count) this.mixedScenes = true;
    this.frames.breakSequence();
    this.scene = next;
    this.breadcrumb(`scene:${next}`);
  }

  /** Idempotent per reason; resume only removes that reason. */
  pause(reason: string): void {
    reason = boundedText(reason, 64);
    if (!this.active || this.pauses.has(reason)) return;
    if (this.pauses.size >= 16) { this.pauseLimitReached = true; return; }
    if (this.pauses.size === 0) this.closeWindow("pause");
    this.pauses.add(reason);
    this.pauseEpoch++;
    this.frames.breakSequence();
  }

  resume(reason: string): void {
    reason = boundedText(reason, 64);
    if (!this.pauses.delete(reason) || this.pauses.size > 0) return;
    this.frames.breakSequence();
    this.windowStart = this.options.now();
  }

  longTask(startMs: number, durationMs: number): void {
    if (!this.collecting || !Number.isFinite(startMs) || !Number.isFinite(durationMs) || durationMs < 50) return;
    // Delayed observer callbacks must not assign the previous scene's task to this scene.
    if (startMs < this.windowStart) { this.unattributedLongTasks++; return; }
    this.longTaskCount++;
    this.longTaskMs += durationMs;
    this.longTaskMaxMs = Math.max(this.longTaskMaxMs, durationMs);
  }

  breadcrumb(label: string): void {
    if (!this.active || typeof label !== "string") return;
    this.breadcrumbs.push({ label: scrub(label, 64), at: this.options.now() });
    if (this.breadcrumbs.length > 8) this.breadcrumbs.shift();
  }

  error(kind: "error" | "unhandledrejection", error: unknown, context: PerformancePayload = {}): void {
    if (!this.faultsActive) return;
    if (this.collecting) this.errorCount++;
    const fields = sanitizeError(error);
    const fingerprint = hash32(`${kind}|${fields.name}|${fields.message}|${fields.stack}`).toString(16);
    let entry = this.faults.get(fingerprint);
    if (!entry) {
      if (this.faults.size >= 20) { this.suppressedFaults++; return; }
      entry = { fingerprint, kind, ...fields, count: 0, pending: 0 };
      this.faults.set(fingerprint, entry);
    }
    entry.count++;
    entry.pending++;
    if (entry.count === 1) this.emitFault(entry, context);
  }

  renderFault(kind: "webgl_context_lost" | "webgl_context_restored" | "renderer_ready" | "restore_timeout" | "restore_failed", elapsedMs?: number): void {
    if (!this.faultsActive) return;
    if (kind === "webgl_context_lost") this.contextLosses++;
    if (kind === "webgl_context_restored") this.contextRestores++;
    if (this.renderFaultEvents >= 4) { this.suppressedFaults++; return; }
    this.renderFaultEvents++;
    this.enqueue("_sdk_perf_fault", {
      fault_kind: kind,
      duration_ms: Number.isFinite(elapsedMs) && elapsedMs! >= 0 ? elapsedMs! : null,
      count_delta: 1,
      context_loss_count: this.contextLosses, context_restore_count: this.contextRestores,
    });
  }

  flushFaults(): void {
    if (!this.faultsActive) return;
    for (const entry of this.faults.values()) if (entry.pending) this.emitFault(entry);
  }

  markReady(): void {
    if (!this.sampled || this.disposed || this.readyMarked) return;
    this.readyMarked = true;
    const start = this.options.bootStartMs;
    const validBootStart = Number.isFinite(start) && start! >= 0 && start! <= this.startedAt;
    this.emitLoading("startup", {
      start: validBootStart ? start! : this.startedAt,
      pauseEpoch: 0,
    }, validBootStart ? "boot_to_ready" : "monitor_to_ready");
  }

  startLoading(name: string): void {
    if (!this.sampled || this.disposed || this.loadingEvents >= this.maxLoadings || this.loadings.size >= 4) return;
    const key = boundedText(name, 64);
    if (key && !this.loadings.has(key)) this.loadings.set(key, { start: this.options.now(), pauseEpoch: this.pauseEpoch });
  }

  endLoading(name: string): void {
    const key = boundedText(name, 64);
    const loading = this.loadings.get(key);
    if (!loading) return;
    this.loadings.delete(key);
    if (this.sampled && !this.disposed) this.emitLoading(key, loading, "explicit_span");
  }

  closeWindow(reason: WindowCloseReason = "manual"): void {
    if (!this.active) return;
    this.flushFaults();
    if (!this.measurementActive) return;
    if (reason !== "interval" && !this.options.emitPartialWindows) {
      if (reason === "scene" || reason === "pause" || reason === "dispose") this.frames.breakSequence();
      return;
    }
    if (this.frames.count || this.errorCount || this.longTaskCount || this.unattributedLongTasks || this.suppressedFaults) {
      this.windows++;
      const budgetExhausted = this.windows >= this.maxWindows;
      this.enqueue("_sdk_perf_window", {
        ...this.frames.snapshot(),
        window_seq: this.windows,
        observed_ms: this.frames.totalMs,
        close_reason: budgetExhausted ? "budget_exhausted" : reason,
        partial: reason !== "interval",
        mixed_scenes: this.mixedScenes,
        runtime_error_count: this.errorCount,
        runtime_errors_available: this.runtimeErrorsAvailable,
        suppressed_fault_count: this.suppressedFaults,
        long_tasks_available: this.longTasksAvailable,
        long_task_count: this.longTaskCount,
        long_task_sum_ms: this.longTaskMs,
        long_task_max_ms: this.longTaskMaxMs,
        unattributed_long_task_count: this.unattributedLongTasks,
      });
      if (budgetExhausted) this.stopped = true;
    }
    const preserveSequence = this.collecting && (reason === "interval" || reason === "manual");
    const boundary = preserveSequence ? this.frames.previousTimestamp : undefined;
    this.frames.reset(preserveSequence);
    this.mixedScenes = false;
    this.errorCount = this.suppressedFaults = this.longTaskCount = this.longTaskMs = this.longTaskMaxMs = this.unattributedLongTasks = 0;
    this.windowStart = boundary ?? this.options.now();
  }

  dispose(): void {
    if (this.disposed) return;
    this.closeWindow("dispose");
    this.disposed = true;
    this.pauses.clear();
    this.faults.clear();
    this.loadings.clear();
  }

  pending(): readonly PerformanceEvent[] { return this.queue.slice(); }

  settle(id: string, accepted: boolean): void {
    const index = this.queue.findIndex(event => event.id === id);
    if (index < 0) return;
    this.queue.splice(index, 1);
    if (accepted) this.acceptedEvents++;
    else this.droppedEvents++;
  }

  status() {
    return {
      enabled: this.enabled, sampled: this.sampled, faultsSampled: this.faultsSampled, faultsActive: this.faultsActive, active: this.active, collecting: this.collecting,
      disposed: this.disposed, budgetExhausted: this.stopped,
      pauseLimitReached: this.pauseLimitReached,
      windows: this.windows, faultEvents: this.faultEvents, renderFaultEvents: this.renderFaultEvents, loadingEvents: this.loadingEvents,
      pendingEvents: this.queue.length, acceptedBySink: this.acceptedEvents, droppedEvents: this.droppedEvents,
    };
  }

  private emitLoading(name: string, loading: Loading, scope: string): void {
    const duration = this.options.now() - loading.start;
    if (this.loadingEvents >= this.maxLoadings || !Number.isFinite(duration) || duration < 0) return;
    this.loadingEvents++;
    this.enqueue("_sdk_perf_loading", {
      loading_name: name, duration_ms: duration, measurement_scope: scope,
      crossed_pause: this.pauseEpoch !== loading.pauseEpoch,
    });
  }

  private emitFault(entry: FaultEntry, context: PerformancePayload = {}): void {
    const minute = Math.floor(this.options.wallNow() / 60000);
    if (minute !== this.faultMinute) { this.faultMinute = minute; this.faultMinuteCount = 0; }
    if (this.faultMinuteCount >= 3) return;
    if (this.faultEvents >= this.maxFaults) {
      this.suppressedFaults += entry.pending;
      entry.pending = 0;
      return;
    }
    this.faultEvents++;
    this.faultMinuteCount++;
    this.enqueue("_sdk_perf_fault", {
      ...safeFields(context, 12, 160),
      breadcrumbs: this.breadcrumbs.map(b => b.label).join(" | "),
      fault_kind: entry.kind, fingerprint: entry.fingerprint, error_name: entry.name,
      error_message: entry.message, error_stack: entry.stack, count_delta: entry.pending,
    });
    entry.pending = 0;
  }

  private enqueue(type: PerformanceEventType, fields: PerformancePayload): void {
    const seq = ++this.sequence;
    let context: PerformancePayload = {}, snapshot: PerformancePayload = {};
    try { context = this.options.context?.() ?? {}; } catch { /* Host diagnostics are optional. */ }
    try { snapshot = this.options.snapshot?.() ?? {}; } catch { /* Unavailable platform metrics. */ }
    const payload: Record<string, PerformanceValue> = {
      ...Object.fromEntries(Object.entries(safeFields(context, 8, 80)).map(([key, value]) => [`ctx_${key}`, value])),
      ...safeFields(snapshot, 24, 160),
      ...fields,
      schema_version: PERFORMANCE_SCHEMA_VERSION,
      policy_version: boundedText(this.options.policyVersion, 64) || "local-v2",
      monitoring_id: this.options.monitoringId,
      sequence: seq,
      build_id: this.options.buildId,
      sample_rate: type === "_sdk_perf_fault" ? this.faultSampleRate : this.sampleRate,
      fault_sample_rate: this.faultSampleRate,
      uptime_seconds: Math.max(0, Math.floor((this.options.now()-this.startedAt)/1000)),
      frame_source: this.options.frameSource,
      scene: this.scene,
      target_fps: Number.isFinite(this.options.targetFps) && this.options.targetFps! > 0 ? this.options.targetFps! : null,
    };
    const event: PerformanceEvent = {
      id: `${this.options.monitoringId}:${seq}`,
      type,
      sessionId: this.options.sessionId,
      occurredAt: new Date(this.options.wallNow()).toISOString(),
      payload,
    };
    // Hard bounds include Unicode and envelope bytes, not just character count.
    for (const key of ["error_stack", "breadcrumbs", "error_message", ...Object.keys(payload).filter(key => !COMMON_FIELDS.has(key))]) {
      while (utf8Bytes(JSON.stringify(event)) > 4096 && typeof payload[key] === "string" && payload[key].length > 0) {
        payload[key] = payload[key].slice(0, Math.floor(payload[key].length / 2));
      }
    }
    if (utf8Bytes(JSON.stringify(event)) > 4096) { this.droppedEvents++; return; }
    if (this.queue.length >= 32) { this.queue.shift(); this.droppedEvents++; }
    Object.freeze(payload);
    this.queue.push(Object.freeze(event));
  }
}

const COMMON_FIELDS = new Set([
  "schema_version",
  "policy_version",
  "monitoring_id",
  "sequence",
  "build_id",
  "sample_rate",
  "fault_sample_rate",
  "uptime_seconds",
  "frame_source",
  "scene",
  "target_fps",
  "fault_kind",
  "fingerprint",
  "loading_name",
  "measurement_scope",
  "close_reason",
  "platform",
]);

function boundedNumber(value: number | undefined, fallback: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.floor(value!))) : fallback;
}

function safeEnvironment(input: PerformancePayload | undefined): Record<string, PerformanceValue> { return safeFields(input, 24, 160); }
function safeFields(input: PerformancePayload | undefined, count: number, length: number): Record<string, PerformanceValue> {
  const result: Record<string, PerformanceValue> = {};
  let entries: Array<[string, unknown]>;
  try { entries = Object.entries(input ?? {}).slice(0, count); } catch { return result; }
  for (const [key, value] of entries) {
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(key)) continue;
    if (typeof value === "string") result[key] = scrub(value, length);
    else if (value === null || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)) result[key] = value;
  }
  return result;
}

function sanitizeError(error: unknown): { name: string; message: string; stack: string } {
  let name = "Error";
  let message = typeof error === "string" ? error : "Unknown error";
  let stack = "";
  try {
    if (error && typeof error === "object") {
      const value = error as { name?: unknown; message?: unknown; stack?: unknown };
      name = boundedText(value.name, 80) || name;
      message = boundedText(value.message, 300) || message;
      stack = boundedText(value.stack, 1200);
    }
  } catch { /* Host errors may expose throwing getters. */ }
  return { name: scrub(name, 80), message: scrub(message, 300), stack: scrub(stack, 1200) };
}

function scrub(value: string, limit: number): string {
  return value.slice(0, 4096)
    .replace(/https?:\/\/[^\s)]+/gi, url => url.split(/[?#]/)[0])
    .replace(/\bga_(?:live|test|admin|org|setup|game)_[a-z0-9_-]+/gi, "[redacted]")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")
    .slice(0, limit);
}
