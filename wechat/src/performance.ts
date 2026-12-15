import { createMiniappPerformanceMonitor } from "../../performance/src/miniapp.ts";
import type { MiniappPerformanceHost, MiniappPerformanceOptions } from "../../performance/src/miniapp.ts";
export * from "../../performance/src/manual.ts";
export type { MiniappPerformanceHost, MiniappPerformanceOptions } from "../../performance/src/miniapp.ts";

export function createPerformanceMonitor(options: MiniappPerformanceOptions) {
  const host = options.host ?? (globalThis as { wx?: MiniappPerformanceHost }).wx;
  return createMiniappPerformanceMonitor({ ...options, host }, "wechat");
}
