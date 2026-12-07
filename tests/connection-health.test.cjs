'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mount, INTERVAL_MS, TIMEOUT_MS } = require('../src/connection-health.js');
const tick = () => new Promise(resolve => setImmediate(resolve));
function response(body, status = 200) { return { ok: status >= 200 && status < 300, status, redirected: false, json: async () => body }; }
function fixture({ protocol = 'https:', hostname = '203.0.113.40', online = true, visibility = 'visible', fetcher } = {}) {
  class Target {
    constructor() { this.handlers = new Map(); }
    addEventListener(type, listener) { const items=this.handlers.get(type)||[];items.push(listener);this.handlers.set(type,items); }
    removeEventListener(type, listener) { this.handlers.set(type,(this.handlers.get(type)||[]).filter(item=>item!==listener)); }
    emit(type, values = {}) { for(const handler of this.handlers.get(type)||[])handler({type,...values}); }
  }
  class Element { constructor() {this.textContent='';this.dataset={};this.attributes={};} setAttribute(name,value){this.attributes[name]=value;} }
  const ids=Object.fromEntries(['connection-summary','connection-gateway','connection-pc','connection-ai','connection-synced'].map(id=>[id,new Element()]));
  const document=new Target();document.visibilityState=visibility;document.getElementById=id=>ids[id]||null;
  const window=new Target();window.location={protocol,hostname,replace(){throw Error('No navigation is permitted');}};window.navigator={onLine:online};window.AbortController=AbortController;
  for(const name of ['localStorage','sessionStorage'])Object.defineProperty(window,name,{get(){throw Error('No stored credentials may be inspected');}});
  const calls=[],timers=new Map();let serial=0,clock=1793010000000;
  const options={now:()=>clock,setTimeout:(callback,ms)=>{const id=++serial;timers.set(id,{callback,ms});return id;},clearTimeout:id=>timers.delete(id),
    fetch:(url,request)=>{calls.push({url,request});return fetcher?fetcher(url,request):Promise.resolve(response({ok:true,checkedAt:clock,gateway:{online:true},bridge:{online:true}}));}};
  const start=()=>mount(document,window,options);
  function fire(ms) { const selected=[...timers].find(([,timer])=>timer.ms===ms);assert.ok(selected,'expected scheduled timer '+ms);timers.delete(selected[0]);selected[1].callback(); }
  return {document,window,ids,options,calls,timers,start,fire,setClock:value=>{clock=value;}};
}

test('visible HTTPS uses only credentialed no-store GET status and shows independently verified layers', async () => {
  const env=fixture(),controller=env.start();await controller.refresh();
  assert.equal(env.calls.length,1);assert.equal(env.calls[0].url,'/gateway/status');
  assert.equal(env.calls[0].request.method,'GET');assert.equal(env.calls[0].request.credentials,'same-origin');
  assert.equal(env.calls[0].request.cache,'no-store');assert.equal(env.calls[0].request.redirect,'error');
  assert.equal(env.calls[0].request.body,undefined);assert.deepEqual(env.calls[0].request.headers,{Accept:'application/json'});
  assert.equal(controller.status().connection,'online');assert.equal(controller.status().bridgeOnline,true);
  assert.equal(env.ids['connection-gateway'].textContent,'已连接');assert.equal(env.ids['connection-pc'].textContent,'已连接');
  assert.equal(env.ids['connection-synced'].textContent,'尚未同步');
  assert.equal([...env.timers.values()].filter(t=>t.ms===INTERVAL_MS).length,1);controller.destroy();
});

test('a visible page polls every thirty seconds while the hidden page performs no checks', async () => {
  const env=fixture(),controller=env.start();await controller.refresh();env.fire(INTERVAL_MS);await tick();
  assert.equal(env.calls.length,2);
  env.document.visibilityState='hidden';env.document.emit('visibilitychange');assert.equal(env.timers.size,0);
  await controller.refresh();assert.equal(env.calls.length,2);
  env.window.emit('online');await tick();assert.equal(env.calls.length,2);
  env.document.visibilityState='visible';env.document.emit('visibilitychange');await tick();assert.equal(env.calls.length,3);
  controller.destroy();assert.equal(env.timers.size,0);
});

test('offline and ambiguous failures are distinguished without guessing that the computer is off', async () => {
  const env=fixture({online:false}),controller=env.start();await controller.refresh();
  assert.equal(env.calls.length,0);assert.equal(env.ids['connection-gateway'].textContent,'手机未联网');
  assert.equal(controller.status().bridgeOnline,null);
  env.window.navigator.onLine=true;env.options.fetch=()=>{throw Error('unused replacement');};env.window.emit('online');await tick();
  assert.equal(env.calls.length,1);assert.equal(controller.status().connection,'online');controller.destroy();
  for(const reply of [()=>Promise.reject(Error('private diagnostic data')),()=>response({},503),()=>response({},500),()=>response({ok:true})]) {
    const unknown=fixture({fetcher:reply}),health=unknown.start();await health.refresh();
    assert.equal(health.status().connection,'unavailable');assert.equal(health.status().bridgeOnline,null);
    assert.equal(unknown.ids['connection-pc'].textContent,'原因待确认');
    assert.doesNotMatch(JSON.stringify(health.status()),/private diagnostic/);health.destroy();
  }
});

test('a status response can identify an unreachable bridge without calling the AI offline', async () => {
  const env=fixture({fetcher:()=>response({ok:true,checkedAt:123,gateway:{online:true},bridge:{online:false}})}),controller=env.start();
  controller.setAi({label:'Claude Pal',state:'busy'});await controller.refresh();
  assert.equal(controller.status().gatewayOnline,true);assert.equal(controller.status().bridgeOnline,false);
  assert.equal(env.ids['connection-gateway'].textContent,'已连接');assert.equal(env.ids['connection-pc'].textContent,'工作台未连通');
  assert.equal(env.ids['connection-ai'].textContent,'Claude Pal · 上次：正在运行');controller.destroy();
});

test('401 displays identity recovery without clearing data, navigating or issuing POST', async () => {
  const env=fixture({fetcher:()=>response({error:{code:'DEVICE_AUTH_REQUIRED',message:'untrusted content'}},401)}),controller=env.start();
  await controller.refresh();assert.equal(controller.status().connection,'authentication-required');
  assert.match(env.ids['connection-gateway'].textContent,/设备身份待恢复/);
  assert.equal(env.calls.length,1);assert.ok(env.calls.every(call=>call.request.method==='GET'));
  assert.doesNotMatch(Object.values(env.ids).map(node=>node.textContent).join(' '),/untrusted content/);controller.destroy();
});

test('timeout aborts a single read and permits a later independent check', async () => {
  let count=0;
  const env=fixture({fetcher:(url,request)=>++count===1?new Promise((resolve,reject)=>request.signal.addEventListener('abort',()=>reject(Error('timed out')))):response({ok:true,checkedAt:123,gateway:{online:true},bridge:{online:true}})});
  const controller=env.start();await tick();const first=controller.refresh();assert.equal(env.calls.length,1);
  env.fire(TIMEOUT_MS);assert.equal(await first,false);assert.equal(controller.status().connection,'unavailable');
  assert.equal(env.calls[0].request.signal.aborted,true);assert.equal(await controller.refresh(),true);assert.equal(env.calls.length,2);controller.destroy();
});

test('native pause aborts a read and resume ignores its late result while restoring with one fresh GET', async () => {
  let finish;const held=new Promise(resolve=>{finish=resolve;});let count=0;
  const env=fixture({fetcher:()=>++count===1?held:response({ok:true,checkedAt:123,gateway:{online:true},bridge:{online:true}})}),controller=env.start();
  await tick();env.window.emit('aimix:pause');assert.equal(env.calls[0].request.signal.aborted,true);
  await controller.refresh();assert.equal(env.calls.length,1);
  env.window.emit('aimix:resume');await tick();assert.equal(env.calls.length,2);assert.equal(controller.status().connection,'online');
  finish(response({},503));await tick();assert.equal(controller.status().connection,'online');controller.destroy();
});

test('a synchronous fetch failure cannot strand the controller in a permanently completed pending request', async () => {
  let fail=true;const env=fixture({fetcher:()=>{if(fail)throw Error('immediate failure');return response({ok:true,checkedAt:123,gateway:{online:true},bridge:{online:true}});}});
  const controller=env.start();await controller.refresh();assert.equal(controller.status().connection,'unavailable');
  fail=false;await controller.refresh();assert.equal(env.calls.length,2);assert.equal(controller.status().connection,'online');controller.destroy();
});

test('plain loopback health is supported; remote HTTP, file pages and absent markup never fetch', async () => {
  const env=fixture({protocol:'http:',hostname:'127.0.0.1',fetcher:()=>response({ok:true})}),controller=env.start();await controller.refresh();
  assert.equal(env.calls[0].url,'/api/health');assert.equal(controller.status().connection,'online');assert.equal(env.ids['connection-gateway'].textContent,'本机连接');controller.destroy();
  for(const protocol of ['http:','file:']){
    const other=fixture({protocol,hostname:'remote.example'}),health=other.start();await health.refresh();
    assert.equal(other.calls.length,0);assert.equal(health.status().connection,'unsupported');assert.equal(other.timers.size,0);health.destroy();
  }
  const missing=fixture();missing.document.getElementById=()=>null;assert.equal(missing.start(),null);assert.equal(missing.calls.length,0);
});

test('mounting twice reuses one poller and destruction cancels listeners and in-flight work', async () => {
  const env=fixture(),first=env.start();assert.equal(env.start(),first);await first.refresh();assert.equal(env.calls.length,1);
  first.destroy();env.window.emit('online');env.window.emit('aimix:resume');env.document.emit('visibilitychange');await tick();
  assert.equal(env.calls.length,1);assert.equal(env.timers.size,0);assert.equal(first.status().destroyed,true);
  const second=env.start();assert.notEqual(second,first);await second.refresh();assert.equal(env.calls.length,2);second.destroy();
});

test('selected AI labels and sync time remain display-only and bounded', async () => {
  const env=fixture(),controller=env.start();await controller.refresh();
  controller.setAi({label:'Claude\nPal',state:'busy',token:'SECRET_CANARY'});
  assert.equal(env.ids['connection-ai'].textContent,'ClaudePal · 正在运行');
  controller.setAi({label:'Claude Pal',state:'waiting'});assert.equal(env.ids['connection-ai'].textContent,'Claude Pal · 等待中');
  assert.equal(controller.markSynced(1793010000000),true);assert.notEqual(env.ids['connection-synced'].textContent,'尚未同步');
  assert.equal(controller.markSynced(NaN),false);assert.equal(controller.status().lastSyncedAt,1793010000000);
  controller.setAi({label:'中'.repeat(200),state:'untrusted-state'});assert.equal(Array.from(controller.status().ai.label).length,80);
  assert.equal(controller.status().ai.state,'unknown');assert.doesNotMatch(JSON.stringify(controller.status()),/SECRET_CANARY/);
  controller.destroy();assert.equal(controller.markSynced(123),false);
});
