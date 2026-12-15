import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
const c=JSON.parse(await readFile('.build/performance/full/connection.json','utf8'));
const user='chrome-'+Date.now().toString(36);
const bundle=await build({stdin:{contents:`export {GameAlgoWebClient} from './taptap-h5/src/index.ts';export {createPerformanceMonitor} from './taptap-h5/src/performance.ts';export * from './taptap-h5/src/performance-delivery.ts';`,resolveDir:process.cwd()},bundle:true,write:false,format:'iife',globalName:'Probe',platform:'browser'});
const browser=await chromium.launch({executablePath:process.env.GAMEALGO_CHROME_PATH??'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
try{
 const context=await browser.newContext(),page=await context.newPage();
 await page.route(c.baseUrl+'/probe',r=>r.fulfill({contentType:'text/html',body:'<!doctype html><title>Perf HTTP test</title><canvas id="game"></canvas>'}));
 const start=async(session)=>{
  await page.goto(c.baseUrl+'/probe');await page.addScriptTag({content:bundle.outputFiles[0].text});
  return page.evaluate(async({c,user,session})=>{
   Object.defineProperty(navigator,'locks',{configurable:true,get(){throw Error('Web Locks dependency');}});
   const client=new Probe.GameAlgoWebClient({baseUrl:c.baseUrl,gameKey:c.gameKey,userId:user,sessionId:session,experimentIntegrationVersion:1,logger:false,eventFlushIntervalMs:0,autoLifecycle:false,autoSessionLifecycle:false,autoSessionHeartbeat:false,preloadConfigFiles:false});
   if(!await client.waitForReady(10000))throw Error('SDK not ready');const cfg=await client.fetchConfig({userId:user,sessionId:session,isDebug:true});
   const events=[],delivery=Probe.createPerformanceDelivery({scope:c.gameId+'/'+user,sessionId:session,budget:Probe.createIndexedDBPerformanceBudgetStore(),isCurrentIdentity:()=>true,track:(type,payload,o)=>client.tracker.track(type,payload,{...o,userId:user,contextId:cfg.contextId})});
   const canvas=document.querySelector('canvas'),gl=canvas.getContext('webgl');
   const monitor=Probe.createPerformanceMonitor({enabled:true,sampleRate:1,sessionId:session,buildId:'browser-v2',firstWindowMs:250,canvas,gl,sink:async(e,s)=>{events.push(e);return delivery.sink(e,s);}});
   monitor.markReady();globalThis.probe={client,delivery,monitor,events,canvas};return cfg.contextId;
  },{c:{baseUrl:c.baseUrl,gameKey:c.gameKey,gameId:c.gameId},user,session});
 };
 await start('browser-session-1');
 await page.waitForFunction(()=>probe.monitor.status().windows===1,{},{timeout:10000});
 await page.evaluate(async()=>{window.dispatchEvent(new ErrorEvent('error',{error:new Error('post-window browser fault'),message:'post-window browser fault'}));probe.canvas.dispatchEvent(new Event('webglcontextlost',{cancelable:true}));probe.canvas.dispatchEvent(new Event('webglcontextrestored'));probe.monitor.markRendererReady();await probe.monitor.flush();});
 await fetch(c.baseUrl+'/__test/fault',{method:'POST',headers:{Authorization:'Bearer '+c.adminToken,'Content-Type':'application/json'},body:JSON.stringify({user,mode:'lost-ack',count:1})});
 const first=await page.evaluate(async()=>{await probe.client.tracker.flush().catch(()=>{});await probe.client.tracker.flush();const result={events:probe.events,delivery:probe.delivery.status(),monitor:probe.monitor.status()};await probe.monitor.dispose();probe.delivery.dispose();probe.client.close();return result;});
 assert.equal(first.events.filter(e=>e.type==='_sdk_perf_window').length,1);assert.ok(first.events.some(e=>e.payload.fault_kind==='error'));assert.ok(first.events.some(e=>e.payload.fault_kind==='renderer_ready'));
 await start('browser-session-2');await page.waitForFunction(()=>probe.monitor.status().windows===1,{},{timeout:10000});
 const reload=await page.evaluate(async()=>{await probe.monitor.flush();await probe.client.tracker.flush();const s=probe.delivery.status();await probe.monitor.dispose();probe.delivery.dispose();probe.client.close();return s;});
 assert.equal(reload.accepted,0,'IndexedDB survives reload and suppresses repeated types');
 const result={browser:await browser.version(),user,first,reload};await writeFile('.build/performance/full/browser-result.json',JSON.stringify(result,null,2));console.log(JSON.stringify({user,accepted:first.delivery.accepted,afterReload:reload.accepted}));
}finally{await browser.close();}
