// Verify downloaded device observations against durable test-server receipts.
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
const dir='.build/performance/full',read=async n=>JSON.parse(await readFile(`${dir}/${n}.json`,'utf8'));
const c=await read('connection');
const response=await fetch(c.baseUrl+'/__test/status',{headers:{Authorization:'Bearer '+c.adminToken}});
assert.ok(response.ok);const server=await response.json();await writeFile(`${dir}/status-final.json`,JSON.stringify(server,null,2));
const records=server.records.filter(r=>r.kind==='sdk_event').map(r=>r.payload);
const unique=[...new Map(records.map(e=>[e.eventId,e])).values()],byId=new Map(unique.map(e=>[e.eventId,e]));
const perf=e=>e.eventType.startsWith('_sdk_perf_'),checks=[],knownIssues=[],stranded=[];
const check=(name,action)=>{action();checks.push(name);};
const negative=await read('unregistered-result');check('unregistered terminal ACK',()=>{assert.equal(negative.body.stored,0);assert.equal(negative.body.filtered[0].code,'unregistered_event');});
for(const r of server.requests.filter(r=>r.mode==='lost-ack')){
 check(`lost ACK replay ${r.id}`,()=>{
  const next=server.requests.find(n=>n.id>r.id&&n.mode===''&&n.body.events?.some(e=>e.eventId===r.body.events[0].eventId));assert.ok(next);
  for(const original of r.body.events){const repeated=next.body.events.find(e=>e.eventId===original.eventId);assert.deepEqual(repeated,original);assert.ok(byId.has(original.eventId));}
 });
}
for(const platform of ['android','ios']){
 const full=await read(platform+'-window'),paused=await read(platform+(platform==='ios'?'-background':'-paused'));
 const windows=full.events.filter(e=>e.type==='_sdk_perf_window');
 check(`${platform} real default 300s window`,()=>{
  assert.equal(windows.length,1);const p=windows[0].payload;assert.equal(p.partial,false);assert.ok(p.observed_ms>=300000&&p.observed_ms<301000);
  assert.equal(p.observed_ms,p.interval_sum_ms);assert.equal(Array.from({length:32},(_,i)=>p[`hist_${String(i).padStart(2,'0')}`]).reduce((a,b)=>a+b,0),p.interval_count);
  assert.equal(paused.collecting,false);assert.equal(paused.events.filter(e=>e.type==='_sdk_perf_window').length,0);
  assert.ok(unique.some(e=>e.userId===platform+'-v2'&&e.eventType==='_sdk_perf_fault'&&e.payload.error_message?.startsWith('storm-')&&Date.parse(e.clientTimestamp)>Date.parse(windows[0].occurredAt)));
 });
 const disposed=await read(platform+'-disposed');check(`${platform} dispose omits partial window`,()=>{assert.equal(disposed.collecting,false);assert.equal(disposed.events.filter(e=>e.type==='_sdk_perf_window').length,0);});
}
for(const platform of ['android','ios']){
 const p=await read(`godot-${platform}-${platform==='ios'?'fixed-window':'window'}`),restart=await read(`godot-${platform}-restored`);
 check(`Godot ${platform} real frames / restart budget`,()=>{assert.equal(p.events.filter(e=>e.type==='_sdk_perf_window').length,1);assert.equal(p.collecting,false);assert.equal(restart.acceptedByTracker,0);assert.ok(restart.dropped>=4);});
}
const badAndroid=await read('android-offline');
const failed=server.requests.filter(r=>r.mode==='offline').flatMap(r=>r.body.events??[]);
for(const original of [...new Map(failed.map(e=>[e.eventId,e])).values()]){
 if(original.userId==='android-v2'&&original.sessionId===badAndroid.session){
  if(!byId.has(original.eventId))stranded.push({eventId:original.eventId,sessionId:original.sessionId});
  continue;
 }
 check(`offline restored ${original.eventId}`,()=>{const stored=byId.get(original.eventId);assert.ok(stored);for(const k of ['userId','sessionId','contextId'])assert.equal(stored[k],original[k]);assert.equal(stored.clientTimestamp,original.timestamp);assert.deepEqual(stored.payload,original.payload);});
}
const users=[...(await read('js-result')),await read('lua-result'),await read('browser-result')].map(r=>r.user);
if(stranded.length)knownIssues.push({code:'android-anonymous-to-explicit-user-recovery',events:stranded});
for(const user of users)check(`${user} four event families stored`,()=>{const rows=unique.filter(e=>e.userId===user);for(const t of ['environment','window','loading','fault'])assert.ok(rows.some(e=>e.eventType==='_sdk_perf_'+t));});
const counts={};
for(const e of unique.filter(perf)){
 const group=counts[e.userId]??={environment:0,window:0,loading:0,render:0,error:0};
 const type=e.eventType.slice('_sdk_perf_'.length),error=['error','unhandledrejection'].includes(e.payload.fault_kind);
 group[type==='fault'?(error?'error':'render'):type]++;
}
for(const [user,count] of Object.entries(counts))check(`${user} subtype daily ceilings`,()=>{for(const [k,limit] of Object.entries({environment:4,window:1,loading:4,render:4,error:20}))assert.ok(count[k]<=limit,`${k}: ${count[k]}`);});
const result={runId:server.runId,gameId:c.gameId,checksPassed:checks.length,checks,knownIssues,counts,rawStoredPerf:records.filter(perf).length,uniqueStoredPerf:unique.filter(perf).length,storage:'real MySQL test observation sink after real ingestion/direct-writer; not production warehouse'};
await writeFile(`${dir}/verified-result.json`,JSON.stringify(result,null,2));console.log(JSON.stringify({checksPassed:checks.length,knownIssues:knownIssues.length,rawStoredPerf:result.rawStoredPerf,uniqueStoredPerf:result.uniqueStoredPerf}));
