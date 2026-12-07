'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http');
const {createBridgeServer}=require('../bridge/server.cjs');
test('a changed conversation cannot receive a draft prepared for the previous UUID',async t=>{
  const temporary=path.join(__dirname,'.tmp');await fs.mkdir(temporary,{recursive:true});const root=await fs.mkdtemp(path.join(temporary,'conversation-guard-'));
  const bridge=createBridgeServer({projectRoot:root,directory:path.join(root,'.aimix-lab','fixture')});await bridge.listen(0);
  t.after(async()=>{await bridge.close();const actual=await fs.realpath(root),base=await fs.realpath(temporary);assert.ok(actual.startsWith(base+path.sep));await fs.rm(actual,{recursive:true,force:true});});
  const session=bridge.sessions.get('lab-claude'),originalInfo=session.info.bind(session);let conversationId='11111111-1111-4111-8111-111111111111',writes=0;
  session.info=()=>({...originalInfo(),conversationId});session.send=async()=>{writes++;return{status:'ready'};};
  const request=(target,{data,headers={}}={})=>new Promise((resolve,reject)=>{const bytes=data?Buffer.from(JSON.stringify(data)):null;const q=http.request(bridge.origin+target,{method:bytes?'POST':'GET',agent:false,headers:{Origin:bridge.origin,...(bytes?{'Content-Type':'application/json','Content-Length':bytes.length}:{}),...headers}},r=>{let text='';r.on('data',x=>text+=x);r.on('end',()=>resolve({status:r.statusCode,body:JSON.parse(text)}));});q.on('error',reject);q.end(bytes);});
  const boot=await request('/api/bootstrap'),csrf=boot.body.csrfToken;
  const history=await request('/api/profiles/lab-claude/events?limit=10');assert.equal(history.body.conversationId,conversationId);
  const old=conversationId;conversationId='22222222-2222-4222-8222-222222222222';
  const denied=await request('/api/profiles/lab-claude/messages',{data:{text:'synthetic draft',requestId:'test-draft-scope-1'},headers:{'X-AImix-CSRF':csrf,'X-AImix-Conversation':old}});
  assert.equal(denied.status,409);assert.equal(denied.body.error.code,'CONVERSATION_CHANGED');assert.equal(writes,0);
  assert.equal((await request('/api/profiles/lab-claude/messages',{data:{text:'synthetic draft',requestId:'test-draft-scope-2'},headers:{'X-AImix-CSRF':csrf,'X-AImix-Conversation':'not-a-uuid'}})).status,400);assert.equal(writes,0);
  assert.equal((await request('/api/profiles/lab-claude/messages',{data:{text:'synthetic draft',requestId:'test-draft-scope-3'},headers:{'X-AImix-CSRF':csrf,'X-AImix-Conversation':conversationId}})).status,202);assert.equal(writes,1);
});
