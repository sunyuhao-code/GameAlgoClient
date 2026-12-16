import {readFile,writeFile} from 'node:fs/promises';
const c=JSON.parse(await readFile('.build/performance/full/connection.json','utf8'));
const [action='status',user,mode,count='1']=process.argv.slice(2);
const r=await fetch(c.baseUrl+'/__test/'+(action==='fault'?'fault':'status'),{method:action==='fault'?'POST':'GET',headers:{Authorization:`Bearer ${c.adminToken}`,'Content-Type':'application/json'},...(action==='fault'?{body:JSON.stringify({user,mode,count:Number(count)})}:{})});
if(!r.ok)throw Error('control '+r.status);const result=await r.json();
if(action==='fault'){console.log(result);}else{
 await writeFile('.build/performance/full/status-latest.json',JSON.stringify(result,null,2));
 const summary={};for(const row of result.records){if(row.kind!=='sdk_event')continue;const e=row.payload;const s=summary[e.userId]??={raw:0,unique:new Set(),types:{}};s.raw++;s.unique.add(e.eventId);s.types[e.eventType]=(s.types[e.eventType]??0)+1;}
 console.log(JSON.stringify(Object.fromEntries(Object.entries(summary).map(([u,v])=>[u,{...v,unique:v.unique.size}])),null,2));
}
