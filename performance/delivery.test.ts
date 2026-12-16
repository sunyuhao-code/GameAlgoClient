import test from "node:test";
import assert from "node:assert/strict";
import { createPerformanceDelivery, createMemoryPerformanceBudgetStore, reservePerformanceBudget } from "./src/delivery.ts";
import { createMiniappPerformanceBudgetStore } from "./hosts/miniapp-budget.ts";
import type { PerformanceEvent } from "./src/protocol.ts";
const start = Date.parse("2026-12-11T10:00:00Z");
let sequence = 0;
const event = (type: PerformanceEvent["type"] = "_sdk_perf_environment", payload = {}, sessionId = "s", time = start): PerformanceEvent => ({id:`m:${++sequence}`, type, sessionId, occurredAt:new Date(time).toISOString(),payload:{build_id:"build",...payload}});
const fault = (i:number,time=start) => event("_sdk_perf_fault",{fault_kind:"error",fingerprint:`fault-${i}`},"s",time);

test("shared persistent scope survives bridge/session recreation and deduplicates environments/windows", async()=>{
 const values=new Map<string,unknown>(), host={getStorageSync:(k:string)=>values.get(k),setStorageSync:(k:string,v:unknown)=>{values.set(k,v);}};
 const seen:unknown[]=[];
 for(let i=0;i<1000;i++) {
  const session=`s${i}`,q=createPerformanceDelivery({scope:"game/user",sessionId:session,budget:createMiniappPerformanceBudgetStore(host),isCurrentIdentity:()=>true,now:()=>start,track:(...args)=>{seen.push(args);return true;}});
  await q.sink(event("_sdk_perf_environment",{},session));await q.sink(event("_sdk_perf_window",{},session));q.dispose();
 }
 assert.equal(seen.length,2);
});
test("daily maxima: 4 environments + 1 window + 4 loading + 4 render + 20 runtime errors",async()=>{
 let time=start;const seen:PerformanceEvent[]=[];
 const q=createPerformanceDelivery({scope:"game/user",sessionId:"s",budget:createMemoryPerformanceBudgetStore(),now:()=>time,isCurrentIdentity:()=>true,track:(type,payload)=>{seen.push({type,payload} as PerformanceEvent);return true;}});
 for(let i=0;i<1000;i++) {
  time=start+Math.floor(i/3)*60000;
  for(const e of [event("_sdk_perf_environment",{build_id:`b${i}`},"s",time),event("_sdk_perf_window",{},"s",time),event("_sdk_perf_loading",{loading_name:`l${i}`},"s",time),event("_sdk_perf_fault",{fault_kind:"webgl_context_lost",build_id:`b${i}`},"s",time),fault(i,time)])await q.sink(e);
 }
 assert.equal(seen.length,33);
 assert.equal(seen.filter(e=>e.payload.fault_kind==="error").length,20);
 time=start+86400000;assert.equal(await q.sink(fault(0,time)),"accepted");
 time=start;assert.equal(await q.sink(fault(9999,time)),"drop","clock rollback cannot refill budget");
});
test("runtime error minute cap and daily fingerprint dedup are shared",async()=>{
 const budget=createMemoryPerformanceBudgetStore();let time=start;
 const make=()=>createPerformanceDelivery({scope:"g/u",sessionId:"s",budget,now:()=>time,isCurrentIdentity:()=>true,track:()=>true});
 assert.deepEqual(await Promise.all([0,1,2,3,4,5].map(i=>make().sink(fault(i)))),["accepted","accepted","accepted","drop","drop","drop"]);
 time+=60000;assert.equal(await make().sink(fault(0,time)),"drop");assert.equal(await make().sink(fault(3,time)),"accepted");
});
test("failed storage, corrupt storage, refused tracker and changed identities fail closed",async()=>{
 let calls=0;const base={scope:"g/u",sessionId:"s",now:()=>start,isCurrentIdentity:()=>true,track:()=>{calls++;return false;}};
 const failed=createPerformanceDelivery({...base,budget:{transaction:async()=>{throw Error("disk full");}}});assert.equal(await failed.sink(event()),"drop");assert.equal(calls,0);
 const corrupt=createMiniappPerformanceBudgetStore({getStorageSync:()=>({}),setStorageSync:()=>{throw Error("must not write");}});
 assert.equal(await createPerformanceDelivery({...base,budget:corrupt}).sink(event()),"drop");
 const q=createPerformanceDelivery({...base,budget:createMemoryPerformanceBudgetStore()});assert.equal(await q.sink(event()),"drop");assert.equal(await q.sink(event()),"drop");assert.equal(calls,1,"failed admission still spends budget to prevent amplification");
 assert.equal(await q.sink(event("_sdk_perf_environment",{},"other")),"drop");q.dispose();assert.equal(await q.sink(event()),"drop");
 const throws=createPerformanceDelivery({...base,budget:createMemoryPerformanceBudgetStore(),isCurrentIdentity:()=>{throw Error("destroyed");}});assert.equal(await throws.sink(event()),"drop");
});
test("one outstanding call, unchanged timestamp/session and identity recheck after durable reservation",async()=>{
 let release:()=>void=()=>{},current=true,calls=0;
 const budget=createMemoryPerformanceBudgetStore();
 const q=createPerformanceDelivery({scope:"g/u",sessionId:"s",now:()=>start,budget:{async transaction(scope,update){await new Promise<void>(r=>release=r);return budget.transaction(scope,update);}},isCurrentIdentity:()=>current,track:()=>{calls++;return true;}});
 const pending=q.sink(event());assert.equal(await q.sink(fault(1)),"retry");current=false;release();assert.equal(await pending,"drop");assert.equal(calls,0);
 const e=event();const normal=createPerformanceDelivery({scope:"g/u2",sessionId:"s",now:()=>start,budget,isCurrentIdentity:()=>true,track:(type,payload,opts)=>{assert.equal(type,e.type);assert.equal(payload,e.payload);assert.deepEqual(opts,{sessionId:"s",timestamp:e.occurredAt});return true;}});
 assert.equal(await normal.sink(e),"accepted");assert.equal(normal.status().accepted,1);
});
test("corrupt or exhausted budget does not grow",()=>{
 let state;for(let i=0;i<10000;i++){const r=reservePerformanceBudget(state,fault(i),start+i*1000);state=r.state;}
 assert.ok(state!.keys.length<=20);assert.ok(JSON.stringify(state).length<4096);
 assert.throws(()=>reservePerformanceBudget({} as any,event(),start));
});

test("existing SDK tracker owns the /v1/events/batch envelope, retries and ACK unchanged",async()=>{
 const {GameAlgoRestClient}=await import("../rest-api/src/core-client.ts");
 const requests:any[]=[];let offline=true;
 const client=new GameAlgoRestClient({baseUrl:"https://example.test",gameKey:"test",experimentIntegrationVersion:1,platform:"web",sdkVersion:"test",logger:false,eventFlushIntervalMs:0,autoSessionHeartbeat:false,
  fetchImpl:async(url,init)=>{assert.match(String(url),/\/v1\/events\/batch$/);requests.push(JSON.parse(String(init?.body)));if(offline)throw Error("lost ACK");return Response.json({ok:true,accepted:requests.at(-1).events.length,stored:0,filtered:[{code:"UNREGISTERED",count:1}]});}});
 client.tracker.identify("u","s");client.tracker.setContextId("c");
 const q=createPerformanceDelivery({scope:"g/u",sessionId:"s",budget:createMemoryPerformanceBudgetStore(),now:()=>start,isCurrentIdentity:()=>client.tracker.currentSessionId()==="s",track:(type,payload,options)=>client.tracker.track(type,payload,{...options,userId:"u",contextId:"c"})});
 try {
  assert.equal(await q.sink(event()),"accepted");
  await assert.rejects(client.tracker.flush());offline=false;await client.tracker.flush();
  assert.equal(requests.length,2);assert.deepEqual(requests[0],requests[1]);const e=requests[1].events[0];assert.equal(e.eventType,"_sdk_perf_environment");assert.equal(e.userId,"u");assert.equal(e.sessionId,"s");assert.equal(e.contextId,"c");assert.equal(e.timestamp,new Date(start).toISOString());
  await client.tracker.flush();assert.equal(requests.length,2,"terminal filtered ACK is not retried");
 } finally {q.dispose();client.tracker.close();}
});
