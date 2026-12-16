import { hash32, type PerformanceEvent } from "./protocol.ts";

export interface PerformanceBudgetState {
  day: string; diagnostics: number; errors: number; minute: number; minuteErrors: number;
  types: Record<string, number>; keys: string[];
}
export type PerformanceBudgetDecision = "allow" | "duplicate" | "limit";
/** Must serialize read/modify/write, including other pages/processes sharing this scope. */
export interface PerformanceBudgetStore {
  transaction<T>(scope: string, update: (state: PerformanceBudgetState | undefined) => { state: PerformanceBudgetState; result: T }): Promise<T>;
}
const runtimeFault = (e: PerformanceEvent) => e.type === "_sdk_perf_fault" && ["error", "unhandledrejection"].includes(String(e.payload.fault_kind));
const empty = (day: string): PerformanceBudgetState => ({ day, diagnostics: 0, errors: 0, minute: -1, minuteErrors: 0, types: {}, keys: [] });
export function reservePerformanceBudget(previous: PerformanceBudgetState | undefined, event: PerformanceEvent, now: number) {
  const day = new Date(now).toISOString().slice(0,10);
  const state = previous ? JSON.parse(JSON.stringify(previous)) as PerformanceBudgetState : empty(day);
  const fail = (result: PerformanceBudgetDecision) => ({ state, result });
  if (state.day > day) return fail("limit"); // A backwards wall clock must not replenish a budget.
  if (state.day < day) Object.assign(state, empty(day));
  if (![state.diagnostics,state.errors,state.minuteErrors,...Object.values(state.types)].every(n => Number.isInteger(n) && n >= 0)
    || !Array.isArray(state.keys) || state.keys.length > 64) return fail("limit");
  const error = runtimeFault(event), p = event.payload;
  const type = error ? "error" : event.type === "_sdk_perf_fault" ? "render" : event.type;
  const signature = error ? `error:${p.fault_kind}:${p.fingerprint}`
    : type === "_sdk_perf_window" ? "window"
    : type === "_sdk_perf_environment" ? `env:${hash32(JSON.stringify([p.build_id,p.render_backend,p.gl_version,p.gpu_renderer,p.antialias,p.render_resolution]))}`
    : type === "_sdk_perf_loading" ? `loading:${p.build_id}:${p.loading_name}`
    : `render:${p.build_id}:${p.fault_kind}`;
  if (state.keys.includes(signature)) return fail("duplicate");
  const minute = Math.floor(now/60000);
  if (minute > state.minute) { state.minute=minute; state.minuteErrors=0; }
  if (error) {
    if (state.errors >= 20 || state.minuteErrors >= 3) return fail("limit");
    state.errors++; state.minuteErrors++;
  } else {
    const cap = type === "_sdk_perf_window" ? 1 : 4;
    if (state.diagnostics >= 24 || (state.types[type] ?? 0) >= cap) return fail("limit");
    state.diagnostics++; state.types[type]=(state.types[type] ?? 0)+1;
  }
  state.keys.push(signature);
  return fail("allow");
}
/** Shared by callers that retain this store; memory mode does not survive process death. */
export function createMemoryPerformanceBudgetStore(): PerformanceBudgetStore {
  const states = new Map<string, PerformanceBudgetState>();
  return { async transaction(scope, update) {
    if (!states.has(scope) && states.size >= 128) throw new Error("Performance budget scope capacity reached");
    const next=update(states.get(scope)); states.set(scope,next.state); return next.result;
  } };
}
