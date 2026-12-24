/** Optional entry point. The normal SDK entry never imports this module. */
import { PerformanceCollector } from "../../performance/src/collector.ts";
import type { PerformanceCollectorOptions } from "../../performance/src/collector.ts";
import type { PerformanceEvent, PerformancePayload, PerformanceSinkResult } from "../../performance/src/protocol.ts";

export { FrameAccumulator } from "../../performance/src/frames.ts";
export { PerformanceCollector } from "../../performance/src/collector.ts";
export { FRAME_BUCKET_UPPER_MS, FRAME_HISTOGRAM_VERSION, PERFORMANCE_SCHEMA_VERSION, isSessionSampled } from "../../performance/src/protocol.ts";
export type { PerformanceCollectorOptions } from "../../performance/src/collector.ts";
export type { FrameSource, PerformanceEvent, PerformancePayload, PerformanceSinkResult, WindowCloseReason } from "../../performance/src/protocol.ts";

export type PerformanceSink = (event: PerformanceEvent, signal: AbortSignal) =>
  PerformanceSinkResult | Promise<PerformanceSinkResult>;

/** Small host port also used by deterministic tests. No SDK client is required. */
export interface H5PerformanceRuntime {
  now(): number;
  wallNow(): number;
  window?: EventTarget;
  document?: EventTarget & { visibilityState?: string };
  requestFrame?: (callback: (timestampMs: number) => void) => number;
  cancelFrame?: (id: number) => void;
  defer(callback: () => void): void;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
  observeLongTasks?: (callback: (startMs: number, durationMs: number) => void) => () => void;
  environment?: PerformancePayload;
  memory?: () => PerformancePayload;
}

export interface H5PerformanceOptions extends Omit<PerformanceCollectorOptions, "now" | "wallNow" | "monitoringId" | "frameSource"> {
  monitoringId?: string;
  frameSource?: "engine" | "raf";
  /** The only upload connection. Omit it to inspect local pending events without sending anything. */
  sink?: PerformanceSink;
  sinkTimeoutMs?: number;
  flushIntervalMs?: number;
  captureErrors?: boolean;
  captureLongTasks?: boolean;
  canvas?: EventTarget & { width?: number; height?: number };
  /** Pass an existing context; monitoring never creates a graphics context. */
  gl?: WebGLRenderingContext | WebGL2RenderingContext;
  rendererInfo?: () => PerformancePayload;
  rendererRecoveryTimeoutMs?: number;
  runtime?: H5PerformanceRuntime;
}

export interface H5PerformanceMonitor {
  frame(timestampMs?: number): void;
  setScene(scene: string): void;
  pause(reason: string): void;
  resume(reason: string): void;
  markReady(): void;
  startLoading(name: string): void;
  endLoading(name: string): void;
  /** Called by the engine after resources have been rebuilt and rendering succeeds. */
  markRendererReady(): void;
  markRendererFailed(error?: unknown): void;
  reportError(error: unknown, context?: PerformancePayload): void;
  breadcrumb(label: string): void;
  /** Transfer queued events; partial windows are sealed only with emitPartialWindows. */
  flush(): Promise<void>;
  /** Stops observers synchronously, then attempts a final bounded sink transfer. */
  dispose(): Promise<void>;
  pendingEvents(): readonly PerformanceEvent[];
  status(): ReturnType<PerformanceCollector["status"]> & {
    longTasksAvailable: boolean;
    sinkFailures: number;
    sinkPending: boolean;
    sinkUnresponsive: boolean;
  };
}

export function createPerformanceMonitor(options: H5PerformanceOptions): H5PerformanceMonitor {
  const runtime = options.runtime ?? browserRuntime();
  const frameSource = options.frameSource ?? "raf";
  let gpu: PerformancePayload | undefined;
  const snapshot = (): PerformancePayload => ({
    ...(gpu ??= graphicsEnvironment(options.gl)),
    ...runtime.memory?.(),
    canvas_width: options.canvas?.width ?? null, canvas_height: options.canvas?.height ?? null,
    ...options.rendererInfo?.(), ...options.snapshot?.(),
  });
  const collector = new PerformanceCollector({
    ...options,
    frameSource, snapshot,
    monitoringId: options.monitoringId ?? newMonitoringId(),
    now: () => runtime.now(),
    wallNow: () => runtime.wallNow(),
    environment: {
      ...runtime.environment,
      ...options.environment,
      raf_available: !!runtime.requestFrame,
      long_tasks_supported: !!runtime.observeLongTasks,
    },
  });
  const listeners: Array<() => void> = [];
  let frameId: number | undefined;
  let timer: unknown;
  let disconnectLongTasks: (() => void) | undefined;
  let longTasksAvailable = false;
  let deferred = false;
  let disposed = false;
  let captureStopped = false;
  let activeFlush: Promise<void> | undefined;
  let sinkAttempt: Promise<PerformanceSinkResult> | undefined;
  let sinkTimedOut = false;
  let sinkFailures = 0;
  let contextLostAt: number | undefined;
  let recoveryTimer: unknown;
  let lastFaultFlush = runtime.now();
  let rendererRecoveryStartedAt: number | undefined;
  const flushInterval = boundedDelay(options.flushIntervalMs, 5000);
  const sinkTimeout = boundedDelay(options.sinkTimeoutMs, 5000);

  function listen(target: EventTarget | undefined, type: string, handler: (event: Event) => void): void {
    if (!target) return;
    target.addEventListener(type, handler);
    listeners.push(() => target.removeEventListener(type, handler));
  }

  function stopFrame(): void {
    if (frameId !== undefined) runtime.cancelFrame?.(frameId);
    frameId = undefined;
  }

  function requestFrame(): void {
    if (frameSource !== "raf" || !collector.collecting || frameId !== undefined || !runtime.requestFrame) return;
    frameId = runtime.requestFrame(onAnimationFrame);
  }

  function onAnimationFrame(timestamp: number): void {
    frameId = undefined;
    recordFrame(timestamp);
    requestFrame();
  }

  function stopCapture(): void {
    if (captureStopped) return;
    captureStopped = true;
    stopFrame();
    disconnectLongTasks?.();
    disconnectLongTasks = undefined;
    for (const remove of listeners.splice(0)) remove();
  }

  function afterChange(): void {
    if (!collector.active) stopCapture();
    else if (!collector.collecting) stopFrame();
    else requestFrame();
    if (!collector.measurementActive) { disconnectLongTasks?.(); disconnectLongTasks = undefined; }
    if (!collector.active && timer !== undefined) {
      runtime.clearTimeout(timer);
      timer = undefined;
    }
  }

  function recordFrame(timestamp: number): void {
    if (!collector.frame(timestamp) || deferred) return;
    deferred = true;
    runtime.defer(() => {
      deferred = false;
      if (disposed || !collector.windowDue) return;
      collector.closeWindow("interval");
      afterChange();
      void transfer();
    });
  }

  function pause(reason: string): void {
    collector.pause(reason);
    afterChange();
    void transfer();
  }

  function resume(reason: string): void {
    if (disposed) return;
    collector.resume(reason);
    afterChange();
    scheduleTransfer();
  }

  function scheduleTransfer(): void {
    if (timer !== undefined || disposed || !collector.active || !options.sink) return;
    timer = runtime.setTimeout(() => {
      timer = undefined;
      if (runtime.now()-lastFaultFlush >= 60000) { collector.flushFaults(); lastFaultFlush=runtime.now(); }
      void transfer();
      scheduleTransfer();
    }, flushInterval);
  }

  async function transferEvent(event: PerformanceEvent): Promise<PerformanceSinkResult> {
    // AbortSignal is cooperative. A timeout must not start more calls while the
    // previous sink is still running, even if that sink ignores cancellation.
    if (sinkAttempt) return "retry";
    const controller = typeof AbortController === "function" ? new AbortController() : undefined;
    let deadline: unknown;
    const attempt = Promise.resolve().then(() => options.sink!(event, controller?.signal as AbortSignal)).catch(() => "retry" as const);
    sinkAttempt = attempt;
    sinkTimedOut = false;
    const completion = attempt.then(result => {
      if (sinkAttempt === attempt) { sinkAttempt = undefined; sinkTimedOut = false; }
      // A late acknowledgement still transfers ownership of this same record.
      if (result === "accepted" || result === "drop") collector.settle(event.id, result === "accepted");
      return result;
    });
    try {
      return await Promise.race([
        completion,
        new Promise<PerformanceSinkResult>(resolve => {
          deadline = runtime.setTimeout(() => {
            sinkTimedOut = true;
            controller?.abort();
            resolve("retry");
          }, sinkTimeout);
        }),
      ]);
    } catch {
      return "retry";
    } finally {
      if (deadline !== undefined) runtime.clearTimeout(deadline);
    }
  }

  function transfer(): Promise<void> {
    if (!options.sink) return Promise.resolve();
    if (activeFlush) return activeFlush;
    const operation = (async () => {
      // Snapshot bounds the work even when a sink re-enters the monitor.
      for (const event of collector.pending()) {
        if (runtime.wallNow() - Date.parse(event.occurredAt) > 86_400_000) {
          collector.settle(event.id, false);
          continue;
        }
        const result = await transferEvent(event);
        if (result === "accepted" || result === "drop") collector.settle(event.id, result === "accepted");
        else { sinkFailures++; break; }
      }
    })();
    activeFlush = operation;
    void operation.then(() => { if (activeFlush === operation) activeFlush = undefined; });
    return operation;
  }

  if (collector.active) {
    listen(runtime.document, "visibilitychange", () => {
      if (runtime.document?.visibilityState === "hidden") pause("host:hidden");
      else resume("host:hidden");
    });
    listen(runtime.window, "pagehide", () => pause("host:pagehide"));
    listen(runtime.window, "pageshow", () => resume("host:pagehide"));
    listen(runtime.document, "freeze", () => pause("host:freeze"));
    listen(runtime.document, "resume", () => resume("host:freeze"));
    if (options.captureErrors !== false) {
      listen(runtime.window, "error", event => {
        const error = event as ErrorEvent;
        collector.error("error", error.error ?? error.message, {
          phase: "window.error", source: error.filename ?? "", line: error.lineno ?? 0, column: error.colno ?? 0,
          opaque: !error.error && error.message === "Script error.",
        });
        void transfer();
      });
      listen(runtime.window, "unhandledrejection", event => {
        collector.error("unhandledrejection", (event as PromiseRejectionEvent).reason, { phase: "unhandledrejection" });
        void transfer();
      });
    }
    listen(options.canvas, "webglcontextlost", () => {
      if (contextLostAt !== undefined) return;
      contextLostAt = runtime.now();
      rendererRecoveryStartedAt = contextLostAt;
      collector.renderFault("webgl_context_lost");
      collector.breadcrumb("renderer:lost");
      if (recoveryTimer !== undefined) runtime.clearTimeout(recoveryTimer);
      recoveryTimer = runtime.setTimeout(() => {
        recoveryTimer = undefined;
        if (rendererRecoveryStartedAt !== undefined && !disposed) {
          collector.renderFault("restore_timeout", runtime.now()-rendererRecoveryStartedAt);
          void transfer();
        }
      }, boundedDelay(options.rendererRecoveryTimeoutMs, 15000));
      void transfer();
    });
    listen(options.canvas, "webglcontextrestored", () => {
      if (contextLostAt === undefined) return;
      collector.renderFault("webgl_context_restored", runtime.now() - contextLostAt);
      contextLostAt = undefined;
      collector.breadcrumb("renderer:context_restored");
      void transfer();
    });
    if (collector.measurementActive && options.captureLongTasks !== false && runtime.observeLongTasks) {
      try {
        disconnectLongTasks = runtime.observeLongTasks((start, duration) => collector.longTask(start, duration));
        longTasksAvailable = true;
      } catch { /* Unsupported/blocked observers must not prevent frame collection. */ }
    }
    collector.setCapabilities({ longTasks: longTasksAvailable, runtimeErrors: options.captureErrors !== false && !!runtime.window });
    if (runtime.document?.visibilityState === "hidden") collector.pause("host:hidden");
    requestFrame();
    scheduleTransfer();
  }

  return {
    frame(timestamp = runtime.now()) { if (frameSource === "engine") recordFrame(timestamp); },
    setScene(scene) { collector.setScene(scene); afterChange(); },
    pause(reason) { pause(`game:${reason.slice(0, 64)}`); },
    resume(reason) { resume(`game:${reason.slice(0, 64)}`); },
    markReady() { collector.markReady(); },
    startLoading(name) { collector.startLoading(name); },
    endLoading(name) { collector.endLoading(name); },
    markRendererReady() {
      if (rendererRecoveryStartedAt === undefined || contextLostAt !== undefined) return;
      collector.renderFault("renderer_ready", runtime.now() - rendererRecoveryStartedAt);
      rendererRecoveryStartedAt = undefined;
      if (recoveryTimer !== undefined) runtime.clearTimeout(recoveryTimer);
      recoveryTimer = undefined;
      void transfer();
    },
    markRendererFailed(error?: unknown) {
      if (rendererRecoveryStartedAt === undefined) return;
      collector.renderFault("restore_failed", runtime.now()-rendererRecoveryStartedAt);
      if (error !== undefined) collector.error("error", error, { phase: "renderer.restore" });
      rendererRecoveryStartedAt = undefined;
      if (recoveryTimer !== undefined) runtime.clearTimeout(recoveryTimer);
      recoveryTimer = undefined;
      void transfer();
    },
    reportError(error, context = {}) { collector.error("error", error, context); void transfer(); },
    breadcrumb(label) { collector.breadcrumb(label); },
    async flush() {
      collector.closeWindow("manual");
      afterChange();
      if (activeFlush) await activeFlush;
      await transfer();
    },
    async dispose() {
      if (!disposed) {
        disposed = true;
        stopCapture();
        if (timer !== undefined) runtime.clearTimeout(timer);
        timer = undefined;
        if (recoveryTimer !== undefined) runtime.clearTimeout(recoveryTimer);
        recoveryTimer = undefined;
        collector.dispose();
      }
      // An earlier transfer's snapshot may not contain the final window.
      if (activeFlush) await activeFlush;
      await transfer();
    },
    pendingEvents() { return collector.pending(); },
    status() { return { ...collector.status(), longTasksAvailable, sinkFailures, sinkPending: !!activeFlush || !!sinkAttempt, sinkUnresponsive: sinkTimedOut }; },
  };
}

function boundedDelay(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) ? Math.max(10, Math.min(60_000, value!)) : fallback;
}

function newMonitoringId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `perf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function browserRuntime(): H5PerformanceRuntime {
  const win = typeof window === "undefined" ? undefined : window;
  const doc = typeof document === "undefined" ? undefined : document;
  const perf = globalThis.performance;
  const Observer = globalThis.PerformanceObserver;
  return {
    now: () => perf?.now() ?? Date.now(),
    wallNow: () => Date.now(),
    window: win,
    document: doc,
    requestFrame: win?.requestAnimationFrame?.bind(win),
    cancelFrame: win?.cancelAnimationFrame?.bind(win),
    defer: callback => queueMicrotask(callback),
    setTimeout: (callback, delay) => setTimeout(callback, delay),
    clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    observeLongTasks: Observer?.supportedEntryTypes?.includes("longtask") ? callback => {
      const observer = new Observer(list => {
        for (const entry of list.getEntries()) callback(entry.startTime, entry.duration);
      });
      observer.observe({ type: "longtask" });
      return () => observer.disconnect();
    } : undefined,
    memory: () => {
      const memory = (perf as Performance & { memory?: { usedJSHeapSize?: number; totalJSHeapSize?: number; jsHeapSizeLimit?: number } })?.memory;
      const mib = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n > 0 ? n/1048576 : null;
      return { js_heap_available: mib(memory?.usedJSHeapSize) !== null,
        js_heap_used_mib: mib(memory?.usedJSHeapSize), js_heap_total_mib: mib(memory?.totalJSHeapSize), js_heap_limit_mib: mib(memory?.jsHeapSizeLimit) };
    },
    environment: {
      viewport_width: win?.innerWidth ?? null,
      viewport_height: win?.innerHeight ?? null,
      device_pixel_ratio: win?.devicePixelRatio ?? null,
      user_agent: globalThis.navigator?.userAgent?.slice(0, 160) ?? "",
      hardware_concurrency: globalThis.navigator?.hardwareConcurrency ?? null,
      device_memory_gb: (globalThis.navigator as Navigator & { deviceMemory?: number })?.deviceMemory ?? null,
    },
  };
}

function graphicsEnvironment(gl: H5PerformanceOptions["gl"]): PerformancePayload {
  if (!gl) return { gpu_info_available: false };
  try {
    const debug = gl.getExtension("WEBGL_debug_renderer_info");
    return { gpu_info_available: true, gl_version: String(gl.getParameter(gl.VERSION)).slice(0,160),
      gpu_vendor: String(gl.getParameter(debug?.UNMASKED_VENDOR_WEBGL ?? gl.VENDOR)).slice(0,160),
      gpu_renderer: String(gl.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER)).slice(0,160),
      antialias: gl.getContextAttributes()?.antialias ?? null };
  } catch { return { gpu_info_available: false }; }
}
