import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
const file='.build/performance/full/connection.json',c=JSON.parse(await readFile(file,'utf8')),user='lua-'+Date.now().toString(36),root='.build/performance/full/'+user;
await mkdir(root,{recursive:true,mode:0o700});
const child=spawn('lua',['performance/full/lua.lua',file,user,root],{stdio:['pipe','pipe','inherit']});
let result;
const finished=new Promise((resolve,reject)=>{child.on('error',reject);child.on('exit',code=>code===0?resolve():reject(Error('Lua exit '+code)));});
for await(const line of createInterface({input:child.stdout})){
 const message=JSON.parse(line);if(message.result){result=message.result;continue;}
 let reply;
 if(message.fault){const r=await fetch(c.baseUrl+'/__test/fault',{method:'POST',headers:{Authorization:'Bearer '+c.adminToken,'Content-Type':'application/json'},body:JSON.stringify(message.fault)});reply=await r.json();}
 else{const q=message.request;try{const r=await fetch(q.url,{method:q.method,headers:q.headers,body:q.body});reply={error:null,response:{status:r.status,body:await r.text()}};}catch(e){reply={error:String(e),response:{status:0}};}}
 child.stdin.write(JSON.stringify(reply)+'\n');
}
await finished;if(!result)throw Error('Missing Lua result');await writeFile('.build/performance/full/lua-result.json',JSON.stringify(result,null,2));console.log(JSON.stringify(result));
