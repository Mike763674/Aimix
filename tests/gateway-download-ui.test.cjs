'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {mount}=require('../gateway/public/download.js');
const fsSource=require('node:fs'),pathSource=require('node:path'),vmSource=require('node:vm');

function installationMenu({protocol='https:',hostname='phone.invalid',userAgent='Mozilla/5.0 Android Chrome Safari'}={}){
  const handlers=new Map(),ids={};
  class MenuElement{constructor(){this.hidden=false;this.textContent='';this.listeners=new Map();this.parentNode={};}setAttribute(){}addEventListener(name,handler){this.listeners.set(name,handler);}after(...nodes){for(const node of nodes)ids[node.id]=node;}click(){let prevented=false;this.listeners.get('click')?.({preventDefault(){prevented=true;}});return prevented;}}
  ids['device-info-open']=new MenuElement();ids['download-app-link']=new MenuElement();
  const document={readyState:'complete',getElementById:id=>ids[id]||null,createElement:()=>new MenuElement(),documentElement:{}};
  Object.defineProperty(document,'cookie',{get(){throw Error('installation menu must not read cookies');}});
  const navigator={userAgent,serviceWorker:{register:()=>Promise.resolve()}};
  const window={isSecureContext:protocol==='https:',navigator,matchMedia:()=>({matches:false,addEventListener(){}}),addEventListener:(name,handler)=>handlers.set(name,handler)};
  const context={window,document,navigator,location:{protocol,hostname},Promise};
  vmSource.runInNewContext(fsSource.readFileSync(pathSource.join(__dirname,'../src/install-app.js'),'utf8'),context);
  return {ids,emit(name){handlers.get(name)?.({});}};
}

test('the paired browser menu links to the existing authenticated APK route without exposing a public file',()=>{
  const html=fsSource.readFileSync(pathSource.join(__dirname,'../index.html'),'utf8');
  assert.match(html,/<a id="download-app-link"[^>]*href="\/gateway\/app-update\.apk"[^>]*download[^>]*>下载 Android 安装包<\/a>/);
  assert.doesNotMatch(html,/href="\/download\/aimix\.apk"/);
  const env=installationMenu();assert.equal(env.ids['download-app-link'].hidden,false);assert.equal(env.ids['download-app-link'].click(),false);
});

test('the native app retains its confirmed updater instead of navigating its WebView to an external APK download',()=>{
  const env=installationMenu({userAgent:'Mozilla/5.0 (Linux; Android 15; Phone; wv) AppleWebKit Chrome Safari'});
  assert.equal(env.ids['download-app-link'].click(),true);assert.match(env.ids['install-app-note'].textContent,/更多操作.*检查更新/);
  env.emit('aimix:resume');assert.equal(env.ids['download-app-link'].hidden,true);
  assert.equal(env.ids['download-app-link'].click(),true);
  const local=installationMenu({protocol:'http:',hostname:'127.0.0.1'});
  assert.equal(local.ids['download-app-link'].hidden,true);assert.equal(local.ids['download-app-link'].click(),true);
});
const TOKEN='A'.repeat(43),CSRF='B'.repeat(43);
const response=(body,status=200)=>({ok:status>=200&&status<300,status,json:async()=>body,blob:async()=>new Blob([body],{type:'application/vnd.android.package-archive'})});
function fixture({authenticated=true,infoError=null}={}){
  class Element{constructor(){this.hidden=false;this.disabled=false;this.textContent='';this.dataset={};this.listeners=new Map();}addEventListener(t,f){this.listeners.set(t,f);}removeEventListener(t){this.listeners.delete(t);}emit(t){return this.listeners.get(t)?.();}click(){downloads.push({filename:this.download,url:this.href});}remove(){}}
  const ids=Object.fromEntries(['download-status','download-button','download-check','download-meta','download-name','download-size','download-expiry'].map(id=>[id,new Element()]));
  const operations=[],calls=[],downloads=[],blobs=[],revoked=[];const doc={getElementById:id=>ids[id],createElement:()=>new Element(),body:{append(){}}};
  Object.defineProperty(doc,'cookie',{get(){throw Error('Cookie reads forbidden');}});
  const handlers=new Map();
  const window={location:{protocol:'https:',hash:'#token='+TOKEN,search:'',reload(){operations.push('reload');}},history:{replaceState(_a,_b,url){operations.push('clean');window.location.hash='';assert.equal(url,'/download');}},AbortController,URL:{createObjectURL(blob){blobs.push(blob);return 'blob:synthetic';},revokeObjectURL(url){revoked.push(url);}},addEventListener(name,handler){handlers.set(name,handler);},removeEventListener(name){handlers.delete(name);}};
  for(const key of ['localStorage','sessionStorage'])Object.defineProperty(window,key,{get(){throw Error('Token storage forbidden');}});
  const state={claim:null};
  const fetcher=async(url,options)=>{
    operations.push('fetch');calls.push({url,options});
    assert.equal(options.credentials,'same-origin');assert.equal(options.cache,'no-store');assert.equal(options.redirect,'error');
    if(url==='/gateway/download-session')return authenticated?response({ok:true,csrfToken:CSRF}):response({error:{code:'DEVICE_AUTH_REQUIRED'}},401);
    assert.equal(options.headers['X-AImix-Device-CSRF'],CSRF);assert.deepEqual(JSON.parse(options.body),{token:TOKEN});
    if(url==='/gateway/download-info')return infoError?response({error:{code:infoError}},403):response({filename:'AImix-0.12.0.apk',size:8,expiresAt:Date.now()+1800000,state:'ready'});
    assert.equal(url,'/gateway/download-claim');return state.claim?state.claim():response('APKbytes');
  };
  const page=mount(doc,window,fetcher);
  return{page,ids,calls,downloads,blobs,revoked,state,operations,navigateHash(hash){window.location.hash=hash;handlers.get('hashchange')?.();}};
}
test('QR preview cleans the URL, authenticates and inspects but never consumes a download',async()=>{
  const env=fixture();assert.equal(env.operations[0],'clean');assert.equal(env.ids['download-button'].hidden,true);await env.page.ready;
  assert.deepEqual(env.calls.map(c=>c.url),['/gateway/download-session','/gateway/download-info']);
  assert.equal(env.ids['download-button'].disabled,false);assert.equal(env.downloads.length,0);assert.equal(env.ids['download-meta'].hidden,false);env.page.destroy();
});
test('unpaired or wrong paired browsers cannot reach the claim action',async()=>{
  for(const options of [{authenticated:false},{infoError:'DOWNLOAD_DEVICE_MISMATCH'}]){
    const env=fixture(options);await env.page.ready;await env.ids['download-button'].emit('click');
    assert.equal(env.calls.some(c=>c.url.endsWith('claim')),false);assert.equal(env.ids['download-button'].hidden,true);assert.match(env.ids['download-status'].textContent,/配对.*浏览器/);env.page.destroy();
  }
});
test('one explicit click consumes once, suppresses double-clicks and saves the returned APK',async()=>{
  const env=fixture();await env.page.ready;let finish;env.state.claim=()=>new Promise(resolve=>{finish=resolve;});
  const first=env.ids['download-button'].emit('click');await env.ids['download-button'].emit('click');assert.equal(env.calls.filter(c=>c.url.endsWith('claim')).length,1);
  finish(response('APKbytes'));await first;assert.deepEqual(env.downloads,[{filename:'AImix-0.12.0.apk',url:'blob:synthetic'}]);assert.equal(env.blobs[0].size,8);assert.match(env.ids['download-status'].textContent,/链接已失效/);
  await env.ids['download-button'].emit('click');assert.equal(env.calls.filter(c=>c.url.endsWith('claim')).length,1);env.page.destroy();
});
test('uncertain claim outcome never automatically retries or re-enables the ticket',async()=>{
  const env=fixture();await env.page.ready;env.state.claim=()=>{throw Error('network '+TOKEN);};await env.ids['download-button'].emit('click');
  assert.equal(env.ids['download-button'].hidden,true);assert.equal(env.ids['download-check'].hidden,true);assert.equal(env.ids['download-status'].textContent.includes(TOKEN),false);assert.match(env.ids['download-status'].textContent,/不会重复/);
  await env.ids['download-check'].emit('click');await env.ids['download-button'].emit('click');assert.equal(env.calls.filter(c=>c.url.endsWith('claim')).length,1);env.page.destroy();
});
test('reopening a QR fragment in the same tab reloads only the landing document',async()=>{
  const env=fixture();await env.page.ready;env.navigateHash('#token='+TOKEN);
  assert.equal(env.operations.filter(value=>value==='reload').length,1);
  assert.equal(env.calls.some(call=>call.url.endsWith('claim')),false);
  env.navigateHash('#unexpected');assert.equal(env.operations.filter(value=>value==='reload').length,1);
  env.page.destroy();
});
test('the one-time claim gets far longer than the two small checks before its outcome counts as unknown',async()=>{
  const delays=[],original=globalThis.setTimeout;
  globalThis.setTimeout=(handler,delay,...rest)=>{delays.push(delay);return original(handler,delay,...rest);};
  try{
    const env=fixture();await env.page.ready;
    assert.equal(delays.filter(delay=>delay===15000).length,2,'session and link checks keep the short limit');
    assert.equal(delays.some(delay=>delay>15000),false);
    await env.ids['download-button'].emit('click');
    // A slow mobile connection must not cut the package off after the link was already spent.
    assert.equal(delays.filter(delay=>delay===120000).length,1);
    assert.equal(env.downloads.length,1);env.page.destroy();
  }finally{globalThis.setTimeout=original;}
});
test('the saved package is released from page memory a while after its download starts',async()=>{
  const delays=new Map(),original=globalThis.setTimeout;
  globalThis.setTimeout=(handler,delay,...rest)=>{if(delay===60000){delays.set(delay,handler);return {unref(){}};}return original(handler,delay,...rest);};
  try{
    const env=fixture();await env.page.ready;
    await env.ids['download-button'].emit('click');
    assert.equal(env.downloads.length,1);
    assert.ok(delays.has(60000),'a release is scheduled');
    const release=delays.get(60000);
    assert.deepEqual(env.revoked,[],'not before the delay');
    release();assert.deepEqual(env.revoked,['blob:synthetic']);
    env.page.destroy();assert.deepEqual(env.revoked,['blob:synthetic'],'released once');
  }finally{globalThis.setTimeout=original;}
});
