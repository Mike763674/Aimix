'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { createMemory, normalizeScope, LIMITS } = require('../src/session-memory.js');
const ORIGIN = 'https://203.0.113.40';
const FIRST = '11111111-1111-4111-8111-111111111111';
const SECOND = '22222222-2222-4222-8222-222222222222';
const scope = (profileId = 'pal-cli-lab', conversationId = FIRST) => ({ profileId, conversationId });
const reading = { rowKey: 'message:42', seq: 42, offset: -18.5, followLatest: false };

function storage() {
  const values = new Map(); let writes = 0, rejects = false;
  return {
    values, get writes() { return writes; }, set rejects(value) { rejects = value; },
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { if (rejects) throw Object.assign(new Error('credential-canary'), { code: 22 }); values.set(key, String(value)); writes++; },
    removeItem(key) { values.delete(key); }
  };
}
function create(store = storage(), extra = {}) { return createMemory({ origin: ORIGIN, storage: store, now: () => 1000, ...extra }); }

test('drafts, selected conversation, reading anchor, filter and font survive a new module instance', () => {
  const store = storage(), memory = create(store);
  assert.equal(memory.write(scope(), { draft: '第一行\n还没发送 😀', reading, filter: 'messages' }), true);
  assert.equal(memory.select(scope()), true); memory.setPreferences({ largeFont: true });
  assert.equal(memory.flush(), true); memory.destroy();
  const reopened = create(store);
  assert.deepEqual(reopened.selected(), scope());
  assert.deepEqual(reopened.preferences(), { largeFont: true });
  assert.deepEqual(reopened.read(scope()), { scope: scope(), draft: '第一行\n还没发送 😀', reading, filter: 'messages', updatedAt: 1000 });
  assert.equal(reopened.status().dirty, false);
  assert.equal(reopened.status().persistent, true);
  assert.equal(Object.isFrozen(reopened.read(scope()).reading), true);
  reopened.destroy();
});

test('profile, conversation and origin isolation never fall back to another draft', () => {
  const store = storage(), memory = create(store);
  memory.write(scope(), { draft: 'Pal original conversation' });
  memory.write(scope('claude-moss'), { draft: 'Moss original conversation' });
  memory.write(scope('pal-cli-lab', null), { draft: 'Unknown conversation pending manual recovery' });
  memory.flush();
  assert.equal(memory.read(scope('pal-cli-lab', SECOND)), null);
  assert.equal(memory.read(scope()).draft, 'Pal original conversation');
  assert.equal(memory.read(scope('claude-moss')).draft, 'Moss original conversation');
  assert.equal(memory.read('pal-cli-lab').draft, 'Unknown conversation pending manual recovery');
  const otherOrigin = create(store, { origin: 'https://192.0.2.2' });
  assert.equal(otherOrigin.read(scope()), null); assert.equal(otherOrigin.selected(), null);
  memory.destroy(); otherOrigin.destroy();
});

test('Codex scope derives and checks the UUID embedded in its profile id', () => {
  assert.deepEqual(normalizeScope('codex-' + FIRST), { profileId: 'codex-' + FIRST, conversationId: FIRST });
  const memory = create(); memory.write('codex-' + FIRST, { draft: 'Codex A' });
  assert.equal(memory.read(scope('codex-' + FIRST)).draft, 'Codex A');
  assert.equal(memory.read(scope('codex-' + FIRST, SECOND)), null);
  assert.equal(memory.write(scope('codex-' + FIRST, null), { draft: 'Wrong identity' }), false);
  assert.equal(memory.read('codex-' + SECOND), null); memory.destroy();
});

test('unavailable source selection remains stored without being applied to an unrelated scope', () => {
  const store = storage(), memory = create(store);
  memory.write(scope(), { draft: 'Keep until original source returns' }); memory.select(scope()); memory.flush();
  const reopened = create(store);
  assert.equal(reopened.read(scope('claude-moss', SECOND)), null);
  assert.deepEqual(reopened.selected(), scope());
  assert.equal(reopened.read(scope()).draft, 'Keep until original source returns');
  assert.deepEqual(reopened.list(), [{ scope: scope(), hasDraft: true, updatedAt: 1000 }]);
  assert.equal(JSON.stringify(reopened.list()).includes('Keep until original source returns'), false);
  reopened.select(scope('claude-moss', SECOND)); reopened.flush();
  assert.equal(reopened.read(scope()).draft, 'Keep until original source returns');
  memory.destroy(); reopened.destroy();
});

test('the schema rejects auth tokens, transcript bodies and pending operations instead of persisting them', () => {
  const store = storage(), memory = create(store);
  for (const patch of [{ token: 'SECRET_CANARY' }, { cookie: 'SECRET_CANARY' }, { draft: 'safe', pending: { body: 'SECRET_CANARY' } },
    { events: ['SECRET_CANARY'] }, { reading: { ...reading, text: 'SECRET_CANARY' } }, { draft: 'safe', constructor: 'SECRET_CANARY' }]) {
    assert.equal(memory.write(scope(), patch), false);
  }
  assert.equal(memory.write(scope(), { draft: 'Only unsent user text', reading }), true); memory.flush();
  const raw = [...store.values.values()][0]; assert.doesNotMatch(raw, /SECRET_CANARY|pending|cookie|token|events/);
  assert.deepEqual(Object.keys(JSON.parse(raw).entries[0]).sort(), ['draft','filter','reading','scope','updatedAt']);
  memory.destroy();
});

test('prototype and accessor input cannot introduce inherited data or execute a draft getter', () => {
  const memory = create(); let reads = 0;
  assert.equal(memory.write(JSON.parse('{"profileId":"pal-cli-lab","__proto__":{"polluted":true}}'), { draft: 'bad' }), false);
  assert.equal(memory.write(Object.create({ profileId: 'pal-cli-lab' }), { draft: 'bad' }), false);
  assert.equal(memory.write('constructor', { draft: 'bad' }), false);
  assert.equal(memory.write(scope(), { get draft() { reads++; return 'bad'; } }), false);
  assert.equal(reads, 0); assert.equal({}.polluted, undefined);
  const inherited = Object.create({ draft: 'never copied' });
  assert.equal(memory.write(scope(), inherited), true); assert.equal(memory.read(scope()), null);
  const crossRealm = vm.runInNewContext('({profileId:"pal-cli-lab",conversationId:null})');
  assert.equal(memory.write(crossRealm, { draft: 'ordinary cross-realm data' }), true);
  memory.destroy();
});

test('debouncing merges edits and explicit lifecycle flush persists the final value once', () => {
  const store = storage(), timers = new Map(); let next = 0;
  const memory = create(store, { setTimeout: callback => { const id=++next; timers.set(id,callback); return id; }, clearTimeout: id => timers.delete(id) });
  memory.write(scope(), { draft: '一' }); memory.write(scope(), { draft: '一二😀' }); memory.write(scope(), { reading });
  assert.equal(timers.size, 1); assert.equal(store.writes, 0);
  assert.equal(memory.flush(), true); assert.equal(timers.size, 0); assert.equal(store.writes, 1);
  assert.equal(create(store).read(scope()).draft, '一二😀');
  memory.write(scope(), { filter: 'activities' }); memory.destroy();
  assert.equal(store.writes, 2); assert.equal(timers.size, 0); assert.equal(memory.write(scope(), { draft: 'after close' }), false);
});

test('write failure preserves the new in-memory draft and the old durable copy, then can recover', () => {
  const store = storage(), memory = create(store);
  memory.write(scope(), { draft: 'Saved copy' }); memory.flush();
  const saved = [...store.values.values()][0]; store.rejects = true;
  memory.write(scope(), { draft: 'New unsent text' }); assert.equal(memory.flush(), false);
  assert.equal(memory.read(scope()).draft, 'New unsent text'); assert.equal([...store.values.values()][0], saved);
  assert.equal(memory.status().mode, 'memory-only'); assert.equal(memory.status().errorCode, 'STORAGE_WRITE_FAILED');
  assert.equal(JSON.stringify(memory.status()).includes('credential-canary'), false);
  store.rejects = false; assert.equal(memory.flush(), true); assert.equal(create(store).read(scope()).draft, 'New unsent text');
  memory.destroy();
});

test('a denied localStorage getter degrades to memory and does not discard edits', () => {
  const memory = createMemory({ origin: ORIGIN, storage: () => { throw Error('private browser details'); } });
  assert.equal(memory.status().errorCode, 'STORAGE_UNAVAILABLE');
  assert.equal(memory.write(scope(), { draft: 'Still editable' }), true); assert.equal(memory.flush(), false);
  assert.equal(memory.read(scope()).draft, 'Still editable'); memory.destroy();
});

test('unsupported origins never access storage', () => {
  for (const origin of ['file://', 'http://192.0.2.1', 'https://example.com/path', 'https://secret@example.com', 'https://example.com:443']) {
    let accesses=0; const memory=createMemory({ origin, storage:()=>{accesses++; throw Error('must not access');} });
    memory.write(scope(), { draft:'volatile preview' }); memory.flush();
    assert.equal(accesses,0); assert.equal(memory.status().errorCode,'UNSUPPORTED_ORIGIN'); memory.destroy();
  }
  for (const origin of ['http://127.0.0.1:43180','http://localhost:43180','http://[::1]:43180']) {
    const memory=create(storage(),{origin}); assert.equal(memory.status().persistent,true); memory.destroy();
  }
});

test('corrupted, oversized and unknown-version storage is preserved until an explicit clear', () => {
  for (const raw of ['broken json', JSON.stringify({version:0}), 'x'.repeat(LIMITS.bytes+1),
    JSON.stringify({version:1,origin:ORIGIN,selected:null,preferences:{largeFont:false},entries:[],token:'SECRET_CANARY'})]) {
    const store=storage(); const key='aimix:session-memory:v1:'+ORIGIN; store.values.set(key,raw);
    const memory=create(store); assert.equal(memory.read(scope()),null); assert.equal(memory.status().persistent,false);
    memory.write(scope(),{draft:'in memory'}); assert.equal(memory.flush(),false); assert.equal(store.values.get(key),raw);
    assert.equal(memory.clear(),true); memory.write(scope(),{draft:'after explicit clear'}); assert.equal(memory.flush(),true);
    assert.equal(create(store).read(scope()).draft,'after explicit clear'); memory.destroy();
  }
});

test('invalid stored records and duplicate scopes are not restored', () => {
  const store=storage(), memory=create(store); memory.write(scope(),{draft:'saved'}); memory.flush();memory.destroy();
  const key=[...store.values.keys()][0], valid=JSON.parse(store.values.get(key));
  for (const mutate of [value=>{value.origin='https://other.example';}, value=>{value.entries.push(value.entries[0]);},
    value=>{delete value.entries[0].draft;}, value=>{value.entries[0].scope.conversationId='not-a-uuid';},
    value=>{value.entries[0].reading={...reading,offset:Infinity};}, value=>{value.preferences={largeFont:'yes'};}]) {
    const broken=JSON.parse(JSON.stringify(valid)); mutate(broken); store.values.set(key,JSON.stringify(broken));
    const reopened=create(store); assert.equal(reopened.read(scope()),null); assert.equal(reopened.status().persistent,false); reopened.destroy();
  }
});

test('draft limits reject excess text without truncating Unicode or altering the previous draft', () => {
  const memory=create(); const text='😀'.repeat(LIMITS.draftUnits/2);
  assert.equal(memory.write(scope(),{draft:text}),true);
  assert.equal(memory.write(scope(),{draft:text+'中'}),false);
  assert.equal(memory.read(scope()).draft,text); assert.equal(memory.status().errorCode,'DRAFT_TOO_LARGE');
  memory.destroy();
});

test('an OpenAI draft longer than the regular cache budget survives a reload intact', () => {
  const store = storage(), memory = create(store), chat = scope('openai-' + FIRST);
  const draft = '项目材料😀\n'.repeat(80000);
  assert.equal(memory.write(chat, { draft }), true);
  assert.equal(memory.flush(), true);
  memory.destroy();
  const reopened = create(store);
  assert.equal(reopened.read(chat).draft, draft);
  reopened.destroy();
});

test('the overall byte limit protects all nonempty drafts instead of silently evicting them', () => {
  const memory=create(); const draft='中'.repeat(LIMITS.draftUnits);
  for(let index=0;index<5;index++)assert.equal(memory.write('profile-'+index,{draft}),true);
  assert.equal(memory.write('profile-5',{draft}),false);assert.equal(memory.status().errorCode,'MEMORY_TOO_LARGE');
  assert.equal(memory.status().entryCount,5);assert.ok(memory.status().bytes<=LIMITS.bytes);
  for(let index=0;index<5;index++)assert.equal(memory.read('profile-'+index).draft,draft);memory.destroy();
});

test('capacity evicts only old empty reading metadata and never an unsent draft or active selection', () => {
  let time=0;const memory=create(storage(),{now:()=>++time});
  memory.write('profile-0',{draft:'keep this draft'});memory.write('profile-1',{reading});memory.select('profile-1');
  for(let index=2;index<LIMITS.entries;index++)memory.write('profile-'+index,{reading});
  assert.equal(memory.write('profile-new',{reading}),true);
  assert.equal(memory.read('profile-0').draft,'keep this draft');assert.ok(memory.read('profile-1'));assert.equal(memory.read('profile-2'),null);
  assert.equal(memory.status().entryCount,LIMITS.entries);memory.destroy();
  const drafts=create();for(let index=0;index<LIMITS.entries;index++)drafts.write('profile-'+index,{draft:'not sent'});
  assert.equal(drafts.write('profile-extra',{draft:'new'}),false);assert.equal(drafts.status().errorCode,'MEMORY_ENTRY_LIMIT');
  assert.equal(drafts.status().entryCount,LIMITS.entries);drafts.destroy();
});

test('two same-origin tabs merge unrelated drafts and separate field changes', () => {
  const store=storage(), first=create(store), second=create(store);
  first.write(scope(),{draft:'first tab'});second.write(scope('claude-moss'),{draft:'second tab'});first.flush();second.flush();
  first.write(scope(),{filter:'activities'});second.write(scope(),{reading});second.flush();first.flush();
  const fresh=create(store);assert.equal(fresh.read(scope()).draft,'first tab');assert.equal(fresh.read(scope('claude-moss')).draft,'second tab');
  assert.equal(fresh.read(scope()).filter,'activities');assert.deepEqual(fresh.read(scope()).reading,reading);
  first.destroy();second.destroy();fresh.destroy();
});

test('explicit scope clear and complete clear affect only this module key', () => {
  const store=storage();store.values.set('unrelated-application','preserved');const memory=create(store);
  memory.write(scope(),{draft:'one'});memory.write(scope('claude-moss'),{draft:'two'});memory.select(scope());memory.flush();
  memory.clear(scope());memory.flush();const reopened=create(store);
  assert.equal(reopened.read(scope()),null);assert.equal(reopened.selected(),null);assert.equal(reopened.read(scope('claude-moss')).draft,'two');
  reopened.clear();assert.equal(store.values.get('unrelated-application'),'preserved');assert.equal(store.values.size,1);
  memory.destroy();reopened.destroy();
});

test('reading metadata rejects invalid anchors and following latest discards stale anchors', () => {
  const memory=create();
  for(const value of [{...reading,seq:-1},{...reading,offset:NaN},{...reading,offset:LIMITS.offset+1},{...reading,rowKey:'message body'},
    {...reading,rowKey:'activity:'+'x'.repeat(300)},{rowKey:null,seq:null,offset:0,followLatest:false}])assert.equal(memory.write(scope(),{reading:value}),false);
  assert.equal(memory.write(scope(),{reading:{...reading,followLatest:true}}),true);
  assert.deepEqual(memory.read(scope()).reading,{rowKey:null,seq:null,offset:0,followLatest:true});memory.destroy();
});
