import assert from 'node:assert/strict';import {readFile,writeFile} from 'node:fs/promises';
import {GameAlgoRestClient} from '../rest-api/src/core-client.ts';import {GameAlgoWebClient} from '../taptap-h5/src/index.ts';
import {GameAlgoWechatClient} from '../wechat/src/index.ts';import {GamePropelDouyinClient} from '../douyin/src/index.ts';import {GamePropelCrazyGamesClient} from '../crazygames/src/index.ts';
import {createManualPerformanceMonitor} from '../performance/src/manual.ts';import {createPerformanceDelivery} from '../performance/src/delivery.ts';import {createMiniappPerformanceBudgetStore} from '../performance/hosts/miniapp-budget.ts';
const c=JSON.parse(await readFile('.build/performance/full/connection.json','utf8')),results=[],testId=Date.now().toString(36);
const control=async(user,mode,count=1)=>{await fetch(c.baseUrl+'/__test/fault',{method:'POST',headers:{Authorization:`Bearer ${c.adminToken}`,'Content-Type':'application/json'},body:JSON.stringify({user,mode,count})});};
for(const platform of ['rest','h5','wechat','douyin','crazygames']){
 const values=new Map(),host={getStorageSync:k=>values.get(k)??'',setStorageSync:(k,v)=>{values.set(k,v);},removeStorageSync:k=>{values.delete(k);},request(o){const controller=new AbortController();fetch(o.url,{method:o.method,headers:o.header,body:typeof o.data==="string"?o.data:JSON.stringify(o.data),signal:controller.signal}).then(async r=>o.success({statusCode:r.status,data:await r.json(),header:Object.fromEntries(r.headers)})).catch(e=>o.fail({errMsg:String(e)}));return {abort:()=>controller.abort()};},getDeviceInfo:()=>({platform:'android'}),getSystemInfoSync:()=>({platform:'android'}),getAccountInfoSync:()=>({miniProgram:{appId:'wx0123456789abcdef'}}),getEnvInfoSync:()=>({microapp:{appId:'tt0123456789abcdef'}})};
 const storage={getItem:k=>values.get(k),setItem:(k,v)=>{values.set(k,v);},removeItem:k=>{values.delete(k);}};
 const user=`js-${platform}-${testId}`,s='session-1',options={baseUrl:c.baseUrl,gameKey:c.gameKey,userId:user,sessionId:s,experimentIntegrationVersion:1,logger:false,eventFlushIntervalMs:0,autoSessionHeartbeat:false,autoLifecycle:false,autoSessionLifecycle:false,preloadConfigFiles:false,storage};
 const client=platform==='h5'?new GameAlgoWebClient(options):platform==='wechat'?new GameAlgoWechatClient({...options,wx:host}):platform==='douyin'?new GamePropelDouyinClient({...options,tt:host}):platform==='crazygames'?await GamePropelCrazyGamesClient.init({...options,crazyGames:{init:async()=>{},environment:'local',ad:{requestAd(){}}}}):new GameAlgoRestClient({...options,platform:'rest'});
 try{
  assert.ok(await client.waitForReady(10000),platform+' ready');const cfg=await client.fetchConfig({userId:user,sessionId:s,isDebug:true});let clock=0;const budget=createMiniappPerformanceBudgetStore(host);
  const q=createPerformanceDelivery({scope:`${c.gameId}/${user}`,sessionId:s,budget,isCurrentIdentity:()=>client.tracker.currentSessionId()===s,track:(type,payload,o)=>client.tracker.track(type,payload,{...o,userId:user,contextId:cfg.contextId})});
  const p=createManualPerformanceMonitor({enabled:true,sampleRate:1,sessionId:s,monitoringId:user,buildId:'js-v2',frameSource:'engine',now:()=>clock,wallNow:Date.now,sink:q.sink});
  p.markReady();for(let i=0;i<=20000;i++){clock=i*16;p.frame(clock);}await new Promise(r=>setImmediate(r));for(let i=0;i<10000;i++)p.reportError(new Error('repeated'));p.flush();await new Promise(r=>setImmediate(r));await new Promise(r=>setTimeout(r,20));
  await control(user,'lost-ack');await client.tracker.flush().catch(()=>{});await client.tracker.flush();
  const first=q.status().accepted;assert.equal(first,4,platform+' environment/startup/full window/error');
  p.dispose();q.dispose();
  const cfg2=await client.fetchConfig({userId:user,sessionId:'session-2',isDebug:true,forceRefresh:true});
  const next=createPerformanceDelivery({scope:`${c.gameId}/${user}`,sessionId:'session-2',budget:createMiniappPerformanceBudgetStore(host),isCurrentIdentity:()=>true,track:(type,payload,o)=>client.tracker.track(type,payload,{...o,userId:user,contextId:cfg2.contextId})});
  for(const e of [{type:'_sdk_perf_environment',payload:{build_id:'js-v2'}},{type:'_sdk_perf_window',payload:{build_id:'js-v2'}},{type:'_sdk_perf_loading',payload:{build_id:'js-v2',loading_name:'startup'}}])assert.equal(await next.sink({...e,id:Math.random().toString(),sessionId:'session-2',occurredAt:new Date().toISOString()}),'drop');
  next.dispose();await client.tracker.flush();results.push({platform,user,accepted:first,lostAckRetried:true,recreatedBridgeDuplicateAdmissions:0});
 }finally{if(client.close)client.close();else client.tracker.close();}
}
await writeFile('.build/performance/full/js-result.json',JSON.stringify(results,null,2));console.log(JSON.stringify(results));
