import type { PerformanceBudgetState, PerformanceBudgetStore } from "../src/budget.ts";
/** A readwrite transaction is the lock: independent tabs cannot both spend the same slot. */
export function createIndexedDBPerformanceBudgetStore(factory: IDBFactory = globalThis.indexedDB): PerformanceBudgetStore {
  if (!factory) throw new Error("Persistent performance budgets require IndexedDB or an injected atomic store");
  let database: Promise<IDBDatabase> | undefined;
  const open = () => database ??= new Promise((resolve,reject) => {
    const request=factory.open("gamepropel-performance-budget-v1",1);
    request.onupgradeneeded=()=>request.result.createObjectStore("budgets");
    request.onsuccess=()=>{ request.result.onversionchange=()=>{request.result.close();database=undefined;};resolve(request.result); };
    request.onerror=()=>{database=undefined;reject(request.error);};
    request.onblocked=()=>reject(new Error("Performance budget database is blocked"));
  });
  return { async transaction<T>(scope: string, update: (state: PerformanceBudgetState | undefined) => {state:PerformanceBudgetState;result:T}) {
    const db=await open();
    return new Promise<T>((resolve,reject)=>{
      const tx=db.transaction("budgets","readwrite"), store=tx.objectStore("budgets");
      let result:T;
      tx.oncomplete=()=>resolve(result);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error ?? new Error("Performance budget aborted"));
      const read=store.get(scope);
      read.onsuccess=()=>{
        try {
          const next=update(read.result); result=next.result;
          if (read.result !== undefined) { store.put(next.state,scope);return; }
          const count=store.count();count.onsuccess=()=>{
            if(count.result>=128){tx.abort();return;}
            store.put(next.state,scope);
          };
        } catch { tx.abort(); }
      };
    });
  } };
}
