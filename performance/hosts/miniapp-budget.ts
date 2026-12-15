import type { PerformanceBudgetState, PerformanceBudgetStore } from "../src/budget.ts";
/** Single JS host context. Inject a host-atomic store when multiple workers share storage. */
export function createMiniappPerformanceBudgetStore(host: { getStorageSync(key:string):unknown; setStorageSync(key:string,value:unknown):void }): PerformanceBudgetStore {
  return { async transaction(scope, update) {
    const key=`gamepropel-perf-v1:${scope}`;
    const raw=host.getStorageSync(key);
    if (raw !== undefined && raw !== null && typeof raw !== "string") throw new Error("Corrupt performance budget");
    const state=typeof raw === "string" && raw ? JSON.parse(raw) as PerformanceBudgetState : undefined;
    const next=update(state), encoded=JSON.stringify(next.state);
    host.setStorageSync(key,encoded);
    if(host.getStorageSync(key)!==encoded)throw new Error("Performance budget persistence failed");
    return next.result;
  } };
}
