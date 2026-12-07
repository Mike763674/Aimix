'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto'),https=require('node:https'),http=require('node:http');
const {loadAppRelease,publicAppRelease,readAppRelease}=require('../gateway/app-release.cjs');
const {DownloadStore}=require('../gateway/download-store.cjs');
const {createGateway}=require('../gateway/server.cjs');
async function fixture(t,{publish=true}={}){
 const base=path.join(__dirname,'.tmp');await fs.mkdir(base,{recursive:true});const root=await fs.mkdtemp(path.join(base,'app-release-'));
 const directory=path.join(root,'.aimix-local/android/releases');await fs.mkdir(directory,{recursive:true});await fs.mkdir(path.join(root,'.aimix-local/android/signing'));
 const cert=await fs.readFile(path.join(__dirname,'fixtures/tls-localhost-cert.pem')),key=await fs.readFile(path.join(__dirname,'fixtures/tls-localhost-key.pem'));
 await fs.writeFile(path.join(root,'.aimix-local/android/signing/aimix-cert.pem'),cert);
 const old=Buffer.from('synthetic APK 12'),bytes=Buffer.from('synthetic APK 13');await fs.writeFile(path.join(directory,'AImix-0.12.0.apk'),old);const apk=path.join(directory,'AImix-0.13.0.apk');await fs.writeFile(apk,bytes);
 const metadata={version:1,packageName:'com.aimix.mobile',versionName:'0.13.0',versionCode:13,filename:'AImix-0.13.0.apk',size:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex'),signingCertificateSha256:new crypto.X509Certificate(cert).fingerprint256.replace(/:/g,'').toLowerCase()};
 const publishMetadata=async value=>fs.writeFile(path.join(directory,'current.json'),JSON.stringify(value||metadata));if(publish)await publishMetadata();
 t.after(async()=>{const real=await fs.realpath(root),parent=await fs.realpath(base);assert.ok(real.startsWith(parent+path.sep));await fs.rm(real,{recursive:true,force:true});});
 return{root,directory,apk,cert,key,bytes,old,metadata,publishMetadata};
}
test('release metadata is pinned to app identity and exposes only fixed update fields',async t=>{
 const e=await fixture(t);const loaded=await loadAppRelease(e.root),info=publicAppRelease(loaded);assert.deepEqual(Object.keys(info).sort(),['downloadPath','ok','packageName','sha256','signingCertificateSha256','size','versionCode','versionName']);assert.equal(info.downloadPath,'/gateway/app-update.apk');assert.deepEqual((await readAppRelease(e.root)).bytes,e.bytes);
 await e.publishMetadata({...e.metadata,filename:'../outside.apk'});await assert.rejects(loadAppRelease(e.root),{code:'APP_RELEASE_METADATA_INVALID'});
 await e.publishMetadata({...e.metadata,signingCertificateSha256:'0'.repeat(64)});await assert.rejects(loadAppRelease(e.root),{code:'APP_RELEASE_SIGNER_MISMATCH'});
});
test('tampered and hard-linked packages are refused before update bytes are returned',async t=>{
 const e=await fixture(t);await fs.writeFile(e.apk,Buffer.from('changed package'));await assert.rejects(readAppRelease(e.root),{code:'APP_RELEASE_HASH_MISMATCH'});
 await fs.writeFile(e.apk,e.bytes);await fs.link(e.apk,path.join(e.directory,'alias.apk'));await assert.rejects(readAppRelease(e.root),{code:'APP_RELEASE_FILE_INVALID'});
});
test('new QR tickets follow the published release while an older ticket remains pinned to its original APK',async t=>{
 const e=await fixture(t,{publish:false}),store=new DownloadStore({projectRoot:e.root});await store.initialize();const device='11111111-1111-4111-8111-111111111111';
 const oldTicket=await store.mint({deviceId:device});assert.equal(oldTicket.filename,'AImix-0.12.0.apk');await e.publishMetadata();const next=await store.mint({deviceId:device});assert.equal(next.filename,'AImix-0.13.0.apk');assert.deepEqual((await store.claim(oldTicket.token,device)).bytes,e.old);assert.deepEqual((await store.claim(next.token,device)).bytes,e.bytes);
});
test('online updates require a live paired cookie, preserve origin bounds, and never reach the AI bridge',async t=>{
 const e=await fixture(t);let calls=0;const backend=http.createServer((_q,r)=>{calls++;r.end('{}');});await new Promise(resolve=>backend.listen(0,'127.0.0.1',resolve));
 const gateway=createGateway({projectRoot:e.root,publicOrigin:'https://localhost',backendPort:backend.address().port,cert:e.cert,key:e.key});await gateway.listen(0);
 t.after(async()=>{await gateway.close();await new Promise(resolve=>backend.close(resolve));});
 const request=(target,{cookie,headers={},method='GET'}={})=>new Promise((resolve,reject)=>{const q=https.request({hostname:'127.0.0.1',port:gateway.server.address().port,servername:'localhost',ca:e.cert,agent:false,path:target,method,headers:{Host:'localhost',...(cookie?{Cookie:cookie}:{}),...headers}},r=>{const chunks=[];r.on('data',x=>chunks.push(x));r.on('end',()=>resolve({status:r.statusCode,headers:r.headers,bytes:Buffer.concat(chunks)}));});q.on('error',reject);q.end();});
 assert.equal((await request('/gateway/app-release')).status,401);assert.equal((await request('/gateway/app-update.apk')).status,401);
 const pair=await gateway.deviceStore.mintPairing();const device=await gateway.deviceStore.pair(pair.code);const cookie='__Host-aimix_device='+device.token;
 const meta=await request('/gateway/app-release',{cookie});assert.equal(meta.status,200);assert.equal(JSON.parse(meta.bytes).versionCode,13);assert.equal(meta.headers['cache-control'],'no-store');
 const download=await request('/gateway/app-update.apk',{cookie,headers:{'Sec-Fetch-Site':'same-origin',Origin:'https://localhost'}});assert.equal(download.status,200);assert.deepEqual(download.bytes,e.bytes);assert.match(download.headers['content-disposition'],/AImix-0.13.0.apk/);assert.equal(download.headers['content-type'],'application/vnd.android.package-archive');
 for(const options of [{headers:{Origin:'https://evil.invalid'}},{headers:{'Sec-Fetch-Site':'cross-site'}},{headers:{Range:'bytes=0-5'}}])assert.ok((await request('/gateway/app-update.apk',{cookie,...options})).status>=400);
 assert.equal((await request('/gateway/app-release?url=https://evil.invalid',{cookie})).status,400);await gateway.deviceStore.revoke(device.device.id);assert.equal((await request('/gateway/app-update.apk',{cookie})).status,401);assert.equal(calls,0);
});
