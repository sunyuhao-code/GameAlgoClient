import test from "node:test";
import assert from "node:assert/strict";
import { createPerformanceDelivery } from "./src/delivery.ts";
import { createFetchPerformanceDelivery, createMiniappPerformanceDelivery, performanceEndpoint } from "./hosts/http-delivery.ts";

const now = Date.parse("2026-12-11T10:00:00Z");
const event = (i=1) => ({ id:`m:${i}`,type:"_sdk_perf_environment" as const,sessionId:"s",occurredAt:new Date(now).toISOString(),payload:{sequence:i} });
const ack = (batch: any) => ({status:200,body:{version:1,results:batch.events.map((e:any)=>({id:e.id,status:"stored"}))}});
const identity = { userId:"u",contextId:"c",sessionId:"s",platform:"web",now:()=>now,random:()=>0.5 };

test("delivery owns immutable records, preserves IDs after lost ACK, and validates complete acknowledgements",async()=>{
  let time=now,attempt=0;const bodies:any[]=[];
  const q=createPerformanceDelivery({...identity,now:()=>time,send:async b=>{bodies.push(structuredClone(b));attempt++;if(attempt===1)throw Error("lost ACK");if(attempt===2)return {status:200,body:{version:1,results:[]}};return ack(b);}});
  const e=event();assert.equal(q.sink(e),"accepted");e.payload.sequence=999;
  await q.flush();assert.equal(q.status().pending,1);time+=1001;await q.flush();assert.equal(q.status().pending,1);time+=2001;await q.flush();
  assert.equal(q.status().delivered,1);assert.deepEqual(bodies[0],bodies[2]);assert.equal(bodies[0].events[0].payload.sequence,1);
});
test("bounded admission, batching, one flight and session isolation",async()=>{
  let release:any;const bodies:any[]=[];
  const q=createPerformanceDelivery({...identity,send:b=>{bodies.push(b);return new Promise(r=>release=()=>r(ack(b)));}});
  for(let i=1;i<=64;i++)assert.equal(q.sink(event(i)),"accepted");
  assert.equal(q.sink(event(65)),"retry");assert.equal(q.sink({...event(66),sessionId:"other"}),"drop");
  const first=q.flush(),second=q.flush();await Promise.resolve();assert.equal(bodies.length,1);assert.equal(bodies[0].events.length,16);release();await Promise.all([first,second]);assert.equal(q.status().pending,48);q.dispose();assert.equal(q.status().pending,0);
});
test("429 backoff, eight-attempt ceiling, TTL, permanent rejection and disposal",async()=>{
  let time=now,calls=0;
  const q=createPerformanceDelivery({...identity,now:()=>time,send:async()=>{calls++;return {status:429,body:null,retryAfterMs:30000};}});
  q.sink(event());await q.flush();time+=1000;await q.flush();assert.equal(calls,1);
  for(let i=0;i<8;i++){time+=300000;await q.flush();}assert.equal(calls,8);assert.equal(q.status().pending,0);assert.equal(q.status().dropped,1);
  const expired=createPerformanceDelivery({...identity,now:()=>now+86400001,send:async b=>ack(b)});assert.equal(expired.sink(event()),"drop");
  const terminal=createPerformanceDelivery({...identity,send:async()=>({status:403,body:null})});terminal.sink(event());await terminal.flush();assert.equal(terminal.status().dropped,1);
});
test("HTTP adapters send only the isolated endpoint and preserve auth/session",async()=>{
  const options={...identity,baseUrl:"https://example.test/algo_sdk",gameKey:"test-key",autoStart:false};
  const fetchQ=createFetchPerformanceDelivery({...options,fetch:async(url,init)=>{assert.equal(url,"https://example.test/algo_sdk/v1/performance/batch");assert.equal(init?.redirect,"error");assert.equal((init?.headers as any)["X-GameAlgo-Key"],"test-key");return Response.json(ack(JSON.parse(String(init?.body))).body);}});
  fetchQ.sink(event());await fetchQ.flush();assert.equal(fetchQ.status().delivered,1);fetchQ.dispose();
  const mini=createMiniappPerformanceDelivery({...options,host:{request(o){assert.equal(o.timeout,10000);o.success({statusCode:200,data:ack(JSON.parse(o.data)).body});return {};}}});mini.sink(event());await mini.flush();assert.equal(mini.status().delivered,1);mini.dispose();
  assert.throws(()=>performanceEndpoint("https://user:pass@example.test"));assert.throws(()=>performanceEndpoint("http://example.test",true));assert.match(performanceEndpoint("http://127.0.0.1:1234",true),/performance\/batch$/);
});
test("miniapp delivery needs no URL, fetch, DOM, or AbortController globals",async()=>{
  const saved={URL:globalThis.URL,fetch:globalThis.fetch,AbortController:globalThis.AbortController};
  try {
    Object.assign(globalThis,{URL:undefined,fetch:undefined,AbortController:undefined});
    const q=createMiniappPerformanceDelivery({...identity,baseUrl:"https://example.test/algo_sdk/",gameKey:"key",autoStart:false,host:{request(o){o.success({statusCode:200,data:ack(JSON.parse(o.data)).body});}}});
    q.sink(event());await q.flush();assert.equal(q.status().delivered,1);q.dispose();
  } finally { Object.assign(globalThis,saved); }
});
test("oversized HTTP acknowledgements are cancelled and retained for retry",async()=>{
  let cancelled=false;
  const q=createFetchPerformanceDelivery({...identity,baseUrl:"https://example.test",gameKey:"key",autoStart:false,fetch:async()=>new Response(new ReadableStream({pull(c){c.enqueue(new Uint8Array(8192));},cancel(){cancelled=true;}}))});
  q.sink(event());await q.flush();assert.equal(cancelled,true);assert.equal(q.status().pending,1);assert.equal(q.status().failures,1);q.dispose();
});
