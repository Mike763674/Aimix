'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),https=require('node:https'),zlib=require('node:zlib');
const {createGateway}=require('../gateway/server.cjs');
const TEXT='只在隔离测试中使用的会话记录。'.repeat(5000);
async function fixture(t){
 const base=path.join(__dirname,'.tmp');await fs.mkdir(base,{recursive:true});const root=await fs.mkdtemp(path.join(base,'gzip-'));
 const sockets=new Set(),calls=[];let held=null;
 const backend=http.createServer((req,res)=>{calls.push({path:req.url,method:req.method});req.resume();
  if(req.url==='/api/bootstrap'){res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({mode:'lab',instanceId:'gzip-test',csrfToken:'backend-token',profiles:[],padding:TEXT}));}
  else if(req.url.includes('/stream')){res.writeHead(200,{'Content-Type':'text/event-stream'});res.write('event: heartbeat\ndata: {"ok":true}\n\n');}
  else if(req.url.includes('/screen')){res.writeHead(200,{'Content-Type':'application/octet-stream'});res.end(Buffer.alloc(4096,171));}
  else if(req.url.startsWith('/src/')){res.writeHead(200,{'Content-Type':'text/javascript','Set-Cookie':'must-not-forward=yes'});res.end('// '+TEXT);}
  else{res.writeHead(req.method==='POST'?202:200,{'Content-Type':'application/json'});if(held){res.write('{"text":"'+TEXT);held(res);}else res.end(JSON.stringify({text:TEXT}));}
 });backend.on('connection',s=>{sockets.add(s);s.once('close',()=>sockets.delete(s));});
 await new Promise(r=>backend.listen(0,'127.0.0.1',r));
 const cert=await fs.readFile(path.join(__dirname,'fixtures/tls-localhost-cert.pem')),key=await fs.readFile(path.join(__dirname,'fixtures/tls-localhost-key.pem'));
 const app=createGateway({projectRoot:root,publicOrigin:'https://localhost',backendPort:backend.address().port,cert,key});await app.listen(0);
 t.after(async()=>{await app.close();for(const s of sockets)s.destroy();await new Promise(r=>backend.close(r));const real=await fs.realpath(root),relative=path.relative(await fs.realpath(base),real);assert.ok(relative&&!relative.startsWith('..')&&!path.isAbsolute(relative));await fs.rm(real,{recursive:true,force:true});});
 const code=await app.deviceStore.mintPairing(),paired=await app.deviceStore.pair(code.code);const cookie='__Host-aimix_device='+paired.token;
 function request(url,{encoding='gzip',authenticated=true,method='GET',body,headers={},firstChunk=false}={}){return new Promise((resolve,reject)=>{
  const bytes=body===undefined?null:Buffer.from(JSON.stringify(body));const req=https.request({host:'127.0.0.1',port:app.server.address().port,servername:'localhost',ca:cert,agent:false,path:url,method,headers:{Host:'localhost',...(authenticated?{Cookie:cookie}:{}),...(encoding===null?{}:{'Accept-Encoding':encoding}),...(bytes?{Origin:'https://localhost','Content-Type':'application/json','Content-Length':bytes.length}:{}),...headers}},res=>{
   const chunks=[];res.on('data',b=>{chunks.push(b);if(firstChunk)resolve({status:res.statusCode,headers:res.headers,bytes:Buffer.concat(chunks),response:res,request:req});});res.once('end',()=>resolve({status:res.statusCode,headers:res.headers,bytes:Buffer.concat(chunks)}));res.once('error',reject);
  });req.once('error',reject);req.setTimeout(5000,()=>req.destroy(Error('fixture timed out')));req.end(bytes||undefined);
 });}
 return {app,request,paired,calls,hold(fn){held=fn;}};
}
const decoded=result=>result.headers['content-encoding']==='gzip'?zlib.gunzipSync(result.bytes):result.bytes;
test('negotiated gzip preserves authenticated history, bootstrap and script bytes without caching or leaking upstream cookies',async t=>{
 const e=await fixture(t);
 const blocked=await e.request('/api/bootstrap',{authenticated:false});assert.equal(blocked.status,401);assert.equal(e.calls.length,0);
 for(const route of ['/api/bootstrap','/api/profiles/lab-claude/events','/src/app.js','/gateway/pair']){
  const zipped=await e.request(route);assert.equal(zipped.status,200);assert.equal(zipped.headers['content-encoding'],'gzip');assert.match(zipped.headers.vary,/Accept-Encoding/i);assert.equal(zipped.headers['cache-control'],'no-store');
  const plain=await e.request(route,{encoding:null});assert.equal(plain.headers['content-encoding'],undefined);
  assert.deepEqual(decoded(zipped),decoded(plain));assert.ok(zipped.bytes.length<plain.bytes.length/2);
  if(route==='/src/app.js')assert.equal(zipped.headers['set-cookie'],undefined);
 }
});
test('gzip refusal, tiny health, binary bodies and POST acknowledgements retain their original protocol',async t=>{
 const e=await fixture(t);
 for(const encoding of ['gzip;q=0','GZIP;q=0, *;q=1','gzip;q=bogus','gzip;q=0;q=1','gzip;q=1;q=0.5','br, deflate']){
  const r=await e.request('/api/profiles/lab-claude/events',{encoding});assert.equal(r.headers['content-encoding'],undefined);assert.equal(JSON.parse(r.bytes).text,TEXT);
 }
 const binary=await e.request('/api/profiles/claude-xx/screen');assert.equal(binary.headers['content-encoding'],undefined);assert.deepEqual(binary.bytes,Buffer.alloc(4096,171));
 const boot=JSON.parse(decoded(await e.request('/api/bootstrap')));
 const posted=await e.request('/api/profiles/lab-claude/messages',{method:'POST',body:{text:'fixture',requestId:'gzip-post-once'},headers:{'X-AImix-CSRF':boot.csrfToken,'X-AImix-Device-CSRF':boot.gateway.csrfToken}});
 assert.equal(posted.status,202);assert.equal(posted.headers['content-encoding'],undefined);assert.equal(JSON.parse(posted.bytes).text,TEXT);assert.equal(e.calls.filter(c=>c.method==='POST').length,1);
 const session=await e.request('/gateway/session');assert.equal(session.headers['content-encoding'],undefined);assert.equal(JSON.parse(session.bytes).authenticated,true);
});
test('live events remain immediately readable uncompressed',async t=>{
 const e=await fixture(t),stream=await e.request('/api/profiles/lab-claude/stream',{firstChunk:true});
 assert.equal(stream.status,200);assert.equal(stream.headers['content-encoding'],undefined);assert.match(stream.bytes.toString(),/event: heartbeat/);assert.equal(stream.headers['x-accel-buffering'],'no');stream.response.destroy();stream.request.destroy();
});
test('revocation cancels an in-flight compressed read and does not admit a later read',async t=>{
 const e=await fixture(t);let upstreamClosed;
 const closed=new Promise(resolve=>{upstreamClosed=resolve;});e.hold(res=>res.once('close',upstreamClosed));
 const pending=await e.request('/api/profiles/lab-claude/events',{firstChunk:true});assert.equal(pending.headers['content-encoding'],'gzip');
 const downstream=new Promise(resolve=>pending.response.once('close',resolve));await e.app.deviceStore.revoke(e.paired.device.id);await Promise.all([closed,downstream]);
 assert.equal((await e.request('/api/profiles/lab-claude/events')).status,401);
});
