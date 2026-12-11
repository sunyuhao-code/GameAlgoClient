import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {mkdir,writeFile} from 'node:fs/promises';
const bundle=await build({entryPoints:['taptap-h5/src/performance-delivery.ts'],bundle:true,write:false,format:'iife',globalName:'Budget',platform:'browser'});
const server=createServer((req,res)=>{res.end('<!doctype html><title>Performance budget contracts</title>');});await new Promise(r=>server.listen(0,'127.0.0.1',r));
const browser=await chromium.launch({executablePath:process.env.GAMEALGO_CHROME_PATH??'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
try{
 const context=await browser.newContext(),pages=await Promise.all([context.newPage(),context.newPage()]);
 for(const page of pages){await page.goto(`http://127.0.0.1:${server.address().port}`);await page.addScriptTag({content:bundle.outputFiles[0].text});}
 const race=async(page,scope,prefix)=>page.evaluate(async({scope,prefix})=>{
  Object.defineProperty(navigator,'locks',{configurable:true,get(){throw Error('must not depend on navigator.locks');}});
  const store=Budget.createIndexedDBPerformanceBudgetStore();let accepted=0;
  await Promise.all(Array.from({length:500},async(_,i)=>{
   const s=`${prefix}-${i}`,q=Budget.createPerformanceDelivery({scope,sessionId:s,budget:store,track(){accepted++;return true;},isCurrentIdentity:()=>true});
   for(const type of ['_sdk_perf_environment','_sdk_perf_window'])await q.sink({id:s+type,type,sessionId:s,occurredAt:new Date().toISOString(),payload:{build_id:'same'}});q.dispose();
  }));return accepted;
 },{scope,prefix});
 const counts=await Promise.all(pages.map((p,i)=>race(p,'g/u',String(i))));assert.equal(counts.reduce((a,b)=>a+b),2);
 await pages[0].reload();await pages[0].addScriptTag({content:bundle.outputFiles[0].text});assert.equal(await race(pages[0],'g/u','reload'),0);
 const errors=await pages[0].evaluate(async()=>{const budget=Budget.createIndexedDBPerformanceBudgetStore();let accepted=0;await Promise.all(Array.from({length:1000},(_,i)=>Budget.createPerformanceDelivery({scope:'g/errors',sessionId:'s',budget,now:()=>1800000000000,track(){accepted++;return true;},isCurrentIdentity:()=>true}).sink({id:String(i),type:'_sdk_perf_fault',sessionId:'s',occurredAt:new Date(1800000000000).toISOString(),payload:{fault_kind:'error',fingerprint:String(i)}})));return accepted;});assert.equal(errors,3);
 const result={browser:await browser.version(),concurrentTabs:2,sessions:1000,environmentAndWindowAccepted:2,afterReloadAccepted:0,uniqueErrorsOffered:1000,minuteAccepted:3,webLocksRequired:false};
 await mkdir('.build/performance',{recursive:true});await writeFile('.build/performance/browser-budget-result.json',JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result));
}finally{await browser.close();await new Promise(r=>server.close(r));}
