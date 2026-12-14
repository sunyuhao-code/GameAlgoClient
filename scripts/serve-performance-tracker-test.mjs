// SDK-owned integration fixture. Imports server implementations without editing them.
// Real management/auth/ingestion/direct-writer code; durable local MySQL observation sink.
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {homedir} from 'node:os';
import {randomBytes} from 'node:crypto';
const serverRoot=resolve(process.env.GAMEALGO_SERVER_DIR??'../GameAlgoServer-performance');
const require=createRequire(join(serverRoot,'package.json')),mysql=require('mysql2/promise');
const {MysqlConfigStore}=await import(join(serverRoot,'server/adapters/config-store/mysql.ts'));
const {createGameAlgoApp}=await import(join(serverRoot,'server/core/app.ts'));
const {createDirectDataWriterSinks}=await import(join(serverRoot,'server/adapters/data-writer/direct.ts'));
const old=JSON.parse(await readFile(join(homedir(),'.local/share/gamegrowth-perf-tools/run/connection.json'),'utf8'));
const runId=Date.now().toString(36),database=`perf_tracker_${runId}`,port=18800,baseUrl=`http://127.0.0.1:${port}`,token=randomBytes(32).toString('hex');
const directory=resolve('.build/performance/full');await mkdir(directory,{recursive:true,mode:0o700});
const db=await mysql.createPool({host:'127.0.0.1',port:old.dbPort,user:'root',connectionLimit:4});await db.query(`CREATE DATABASE ${database}`);
const store=await MysqlConfigStore.create({host:'127.0.0.1',port:old.dbPort,user:'root',database,connectionLimit:4});
await db.query(`CREATE TABLE ${database}.probe_records (id BIGINT AUTO_INCREMENT PRIMARY KEY,kind VARCHAR(40),record_json JSON)`);
await db.query(`CREATE TABLE ${database}.probe_requests (id BIGINT AUTO_INCREMENT PRIMARY KEY,path VARCHAR(128),user_id VARCHAR(128),body JSON,mode VARCHAR(30),status INT,response_json JSON)`);
const sinks=createDirectDataWriterSinks({async write(records){for(const r of records)await db.query(`INSERT INTO ${database}.probe_records(kind,record_json) VALUES (?,?)`,[r.kind,JSON.stringify(r)]);return {accepted:records.length};}});
const app=createGameAlgoApp({configStore:store,managementStore:store,adminToken:token,eventQuotaMode:'enforce',...sinks});
const faults=new Map();
const server=createServer(async(req,res)=>{try{
 const chunks=[];let n=0;for await(const c of req){n+=c.length;if(n>1048576){res.writeHead(413);res.end();return;}chunks.push(c);}const raw=Buffer.concat(chunks),body=raw.length?JSON.parse(raw.toString()):{};
 if(req.url.startsWith('/__test/')){
  if(req.headers.authorization!==`Bearer ${token}`){res.writeHead(403);res.end();return;}
  if(req.url==='/__test/fault'){faults.set(body.user,{mode:body.mode,left:body.count??1});res.end('{"ok":true}');return;}
  const [rows]=await db.query(`SELECT record_json FROM ${database}.probe_records ORDER BY id`),[requests]=await db.query(`SELECT * FROM ${database}.probe_requests ORDER BY id`);
  res.setHeader('Content-Type','application/json');res.end(JSON.stringify({runId,database,records:rows.map(r=>typeof r.record_json==='string'?JSON.parse(r.record_json):r.record_json),requests}));return;
 }
 const isEvent=req.url==='/v1/events/batch',user=body.events?.[0]?.userId??body.userId??'',f=faults.get(user);let mode='';if(isEvent&&f?.left>0){mode=f.mode;f.left--;}
 let response;
 if(mode==='offline'||mode==='503')response=new Response('{}',{status:503});
 else if(mode==='403')response=new Response('{}',{status:403});
 else response=await app.fetch(new Request(baseUrl+req.url,{method:req.method,headers:req.headers,...(raw.length?{body:raw}:{})}));
 const text=await response.text();let json;try{json=JSON.parse(text);}catch{json={text};}
 if(isEvent||req.url==='/v1/config')await db.query(`INSERT INTO ${database}.probe_requests(path,user_id,body,mode,status,response_json) VALUES(?,?,?,?,?,?)`,[req.url,user,JSON.stringify(body),mode,response.status,JSON.stringify(json)]);
 if(mode==='offline'||mode==='lost-ack'){req.socket.destroy();return;}
 res.writeHead(response.status,Object.fromEntries(response.headers));res.end(mode==='malformed-ack'?'{}':text);
 }catch(e){console.error(e.message);if(!res.headersSent)res.writeHead(500);res.end('{"error":"fixture_failure"}');}});
await new Promise(r=>server.listen(port,'127.0.0.1',r));
const admin=async(path,body,method='POST')=>{const r=await fetch(baseUrl+path,{method,headers:{'X-GameAlgo-Admin-Token':token,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});const v=await r.json();if(!r.ok)throw Error(`${path}: ${r.status} ${JSON.stringify(v)}`);return v;};
const gameId=`perf-tracker-${runId}`;await admin(`/admin/v1/games/${gameId}`,{displayName:'Disposable perf tracker validation',status:'active'},'PUT');
const key=await admin(`/admin/v1/games/${gameId}/keys`,{name:'Local SDK validation',environment:'test',region:'cn',platform:'all'});
const sdk=async(path,body)=>{const r=await fetch(baseUrl+path,{method:'POST',headers:{'X-GameAlgo-Key':key.rawKey,'Content-Type':'application/json'},body:JSON.stringify(body)});return {status:r.status,body:await r.json()};};
const cfg=await sdk('/v1/config',{userId:'unregistered-probe',sessionId:'s',platform:'web',sdkVersion:'test',experimentIntegrationVersion:1});
const negative=await sdk('/v1/events/batch',{events:[{eventId:'unregistered',userId:'unregistered-probe',sessionId:'s',contextId:cfg.body.contextId,eventType:'_sdk_perf_unknown',timestamp:new Date().toISOString(),isDebug:true,payload:{}}]});
if(negative.body.stored!==0)throw Error('Expected unregistered custom event to be filtered');
const standardProbe=await sdk('/v1/events/batch',{events:[{eventId:'standard-perf-probe',userId:'unregistered-probe',sessionId:'s',contextId:cfg.body.contextId,eventType:'_sdk_perf_environment',timestamp:new Date().toISOString(),isDebug:true,payload:{schema_version:1}}]});
if(standardProbe.body.stored!==1)throw Error(`Expected standard _sdk_perf_environment to store without catalog registration: ${JSON.stringify(standardProbe.body)}`);
await writeFile(join(directory,'connection.json'),JSON.stringify({runId,baseUrl,gameId,gameKey:key.rawKey,adminToken:token,database,dbPort:old.dbPort}),{mode:0o600});
await writeFile(join(directory,'unregistered-result.json'),JSON.stringify(negative,null,2));
console.log(JSON.stringify({ready:true,baseUrl,gameId,database,connectionFile:join(directory,'connection.json'),negativeAck:negative.body}));
process.on('SIGTERM',()=>{server.close(async()=>{await store.close();await db.end();process.exit();});});
