'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { createBridgeServer } = require('../bridge/server.cjs');
const { CodexDesktopManager } = require('../bridge/codex-desktop-manager.cjs');
const { normalizeQuestions } = require('../bridge/codex-questions.cjs');
const { createGateway } = require('../gateway/server.cjs');

for (const desktopForm of [false, true]) {
  const channel = desktopForm ? 'desktop form' : 'coordination pipe';
  test('paired HTTPS mobile answers survive a slow POST and restart using the ' + channel, { timeout: 20000 }, async t => {
    await exerciseSlowAnswer(t, desktopForm);
  });
}

async function exerciseSlowAnswer(t, desktopForm) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-question-http-')));
  const threadId = crypto.randomUUID(), turnId = crypto.randomUUID(), caller = crypto.randomUUID();
  const route = '/api/profiles/codex-' + threadId;
  const transcriptRoot = path.join(root, '.codex', 'sessions');
  await fs.mkdir(transcriptRoot, { recursive: true });
  await fs.mkdir(path.join(root, '.aimix-local'));
  const rollout = path.join(transcriptRoot, 'rollout-' + threadId + '.jsonl');
  const callId = 'call_mobile_fixture';
  // A grouped 32-question form has a 69.6 s native deadline, long enough for
  // a valid submission to arrive after the former 60 s receipt timeout.
  const forms = Array.from({length: desktopForm ? 4 : 1}, (_, index) => {
    const id = index === 0 ? callId : callId + '_' + index;
    const prompts = Array.from({length: desktopForm ? 8 : 2}, (_, step) => ({
      title: 'Choose a color or describe a change ' + index + '.' + step, options: ['Blue', 'Green'] }));
    return {id, prompts, questions:normalizeQuestions(prompts, {async:true, callId:id})};
  });
  const questions = forms.flatMap(form => form.questions);
  const answers = Object.fromEntries(questions.map((question,index) => [question.id, [index === 1 ? '自定义建议 😀' : 'Green']]));
  const line = value => JSON.stringify(value) + '\n';
  await fs.writeFile(rollout, [
    { type: 'session_meta', payload: { id: threadId, cwd: root } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'Synthetic fixture', turn_id: turnId } },
    ...forms.map(form => ({type:'response_item',payload:{type:'function_call',name:'request_user_input_async',
      call_id:form.id,arguments:JSON.stringify({questions:form.prompts})}}))
  ].map(line).join(''));
  const pipe = '\\\\.\\pipe\\codex-app-tools-' + crypto.randomUUID();
  const config = { version: 1, enabled: true, callerThreadId: caller, pipePath: pipe, transcriptRoot,
    pythonPath: path.join(root, 'fixture.exe'), binding: { pid: 4242, executable: path.join(root, 'Codex', 'codex.exe'),
      createdAt: '134374099725817461', appToolsPipePath: pipe } };
  const identity = { pid: config.binding.pid, exe: config.binding.executable, createdAt: config.binding.createdAt };
  const entry = { id: threadId, kind: 'codex', hostId: 'local', cwd: root, title: 'Fixture', status: 'active' };
  let submissions = 0, acknowledged = false, refuseBeforeInput = true, now = Date.now();
  let notifyDispatch, finishNative;
  const dispatched = new Promise(resolve => { notifyDispatch = resolve; });
  const slowResponse = new Promise(resolve => { finishNative = resolve; });
  const client = {
    listTools: async () => ({ tools: ['read_thread', 'send_message_to_thread', 'navigate_to_codex_page'].map(name => ({ name })) }),
    listThreads: async () => ({ threads: [entry] }),
    listProjects: async () => ({ projects: [] }),
    readThread: async () => ({ thread: { ...entry, status: {type:'active',activeFlags:[]} }, page: {order:'newest_first'},
      turns: [{id:turnId, status:'inProgress', items:forms.map(form => ({type:'agentMessage', id:form.id}))}] }),
    navigateToThread: async id => { assert.equal(desktopForm, true); assert.equal(id, threadId); },
    sendMessageToThread() { assert.fail('a structured answer must not send a new chat message'); },
    close() {}
  };
  const turnControl = async input => {
    if (desktopForm) {
      assert.equal(input.operation,'identifyRead');
      return {ok:true, uncertain:false, identity, coordinationAvailable:false, code:'CODEX_READ_IDENTITY_VERIFIED'};
    }
    assert.ok(['identifyRead', 'identify', 'probe'].includes(input.operation));
    return { ok: true, uncertain: false, identity, coordinationAvailable: true,
      code: input.operation === 'probe' ? 'CODEX_THREAD_OWNER_VERIFIED' : 'CODEX_IDENTITY_VERIFIED',
      ...(input.operation === 'probe' ? { threadId, ownerClientId: caller } : {}) };
  };
  const questionControl = async input => {
    assert.equal(desktopForm, false);
    const base = { ok: true, uncertain: false, identity, threadId };
    if (input.operation === 'questions') return { ...base, code: 'CODEX_QUESTIONS_READ', requests: [],
      asyncRequests: acknowledged ? [] : [{ sourceItemId: callId, turnId, allQuestions: questions, questions }] };
    if (input.operation === 'answer-async-status') return { ...base,
      code: acknowledged ? 'CODEX_QUESTION_ANSWERED' : 'CODEX_QUESTION_ANSWER_QUEUED', clientMessageId: input.clientMessageId,
      deliveryTurnId: acknowledged ? turnId : null };
    assert.equal(input.operation, 'answer-async');
    assert.equal(input.expectedSourceItemId, callId);
    assert.equal(input.expectedTurnId, turnId);
    assert.deepEqual({ ...input.answers }, answers);
    if (refuseBeforeInput) return { ...base, ok:false, submitted:false, code:'QUESTION_CHANGED' };
    submissions++;
    notifyDispatch();
    await slowResponse;
    return { ...base, code: 'CODEX_QUESTION_ANSWER_QUEUED', clientMessageId: input.clientMessageId, deliveryTurnId: turnId };
  };
  const uiAnswer = async (input, { verifyQuestion }) => {
    assert.equal(desktopForm, true);
    assert.equal(input.expectedTurnId, turnId); assert.equal(input.expectedSourceItemId, callId);
    assert.deepEqual({ ...input.answers }, answers);
    await verifyQuestion();
    if (refuseBeforeInput) return {ok:false, submitted:false, uncertain:false, code:'QUESTION_CHANGED'};
    submissions++;
    notifyDispatch(); await slowResponse;
    return { ok:true, submitted:true, uncertain:false, identity, code:'CODEX_UI_ANSWER_SUBMITTED', threadId,
      requestedTurnId:turnId, questionRequestId:input.questionRequestId };
  };
  const [cert, key] = await Promise.all(['tls-localhost-cert.pem', 'tls-localhost-key.pem'].map(name => fs.readFile(path.join(__dirname, 'fixtures', name))));
  let app, gateway, cookie, bridgeCsrf, deviceCsrf, currentPort;
  async function api(target, body) {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const req = https.request({ hostname: '127.0.0.1', servername: 'localhost', port: currentPort, path: target,
        ca: cert, rejectUnauthorized: true, agent: false, method: data ? 'POST' : 'GET', headers: { Host: 'localhost',
          Origin: 'https://localhost', 'Sec-Fetch-Site': 'same-origin', Cookie: cookie,
          ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length, 'X-AImix-CSRF': bridgeCsrf,
            'X-AImix-Device-CSRF': deviceCsrf } : {}) } }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk)); res.once('error', reject);
        res.once('end', () => {
          try {
            const value = JSON.parse(Buffer.concat(chunks));
            if (res.statusCode >= 400) throw Object.assign(new Error(value.error?.code),value.error);
            assert.ok([200,202].includes(res.statusCode)); resolve(value);
          }
          catch (error) { reject(error); }
        });
      });
      req.once('error', reject); req.end(data);
    });
  }
  async function openGateway() {
    app = createBridgeServer({ projectRoot: root, directory: path.join(root, '.aimix-lab', crypto.randomUUID()), codexConfig: config,
      createCodexManager: options => new CodexDesktopManager({ ...options, client, turnControl, questionControl, now: () => now,
        uiAnswer, creationControl: () => assert.fail('unexpected desktop creation'),
        readCreationPermissions: async () => ({ available: false }) }) });
    const backend = new URL(await app.listen(0));
    gateway = createGateway({ projectRoot: root, publicOrigin: 'https://localhost', backendPort: Number(backend.port), cert, key });
    await gateway.listen(0); currentPort = gateway.server.address().port;
    if (!cookie) {
      const pair = await gateway.deviceStore.mintPairing();
      cookie = '__Host-aimix_device=' + (await gateway.deviceStore.pair(pair.code)).token;
    }
    const boot = await api('/api/bootstrap'); bridgeCsrf = boot.csrfToken; deviceCsrf = boot.gateway.csrfToken;
    return boot;
  }
  async function closeGateway() {
    await gateway?.close(); gateway = null; await app?.close(); app = null;
  }
  t.after(async () => {
    finishNative(); await closeGateway();
    const target = await fs.realpath(root);
    assert.equal(path.dirname(target), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(target).startsWith('aimix-question-http-'));
    await fs.rm(target, { recursive: true, force: true });
  });
  const first = await openGateway();
  await api('/api/codex/conversations/select', { threadId });
  const list = await api(route + '/questions');
  const question = list.requests[0]; assert.equal(question.questions.length, questions.length);
  await assert.rejects(api(route+'/answer', {requestId:'refused-'+crypto.randomUUID(),questionRequestId:question.requestId,answers}),
    error => error.code === 'QUESTION_CHANGED' && error.submitted === false && error.uncertain !== true);
  const retry = await api(route+'/questions');
  assert.equal(retry.requests[0].requestId, question.requestId);
  assert.equal(retry.available, true); assert.notEqual(retry.requests[0].answerable, false);
  assert.equal(submissions,0);
  refuseBeforeInput = false;
  const requestId = 'roundtrip-' + crypto.randomUUID();
  const post = api(route + '/answer', { requestId, questionRequestId: question.requestId, answers });
  await Promise.race([dispatched, post.then(() => assert.fail('native response must still be pending'))]);
  // This is the phone's read-only recovery path when SSE is absent or suspended.
  const cursor = (await api(route + '/events?limit=1')).cursor;
  const readReceipt = () => api(route + '/events?after=' + cursor + '&limit=1');
  const waiting = await readReceipt(); assert.equal(waiting.control.pending.requestId, requestId);
  assert.equal(submissions, 1);
  // The maximum desktop-form operation can take 96 seconds before it returns its queue receipt.
  if (desktopForm) now += 65000;
  finishNative();
  const queued = await post.catch(async error => {
    const receipt = (await readReceipt()).control.lastAction;
    throw new Error(error.message + ' after ' + (receipt?.code || 'no receipt'), { cause: error });
  });
  assert.equal(queued.requestId, requestId); assert.equal(queued.applied, false);
  assert.equal(queued.control.lastAction.state, 'queued', 'a newly queued answer still has time to receive its acknowledgement');
  assert.equal((await readReceipt()).control.pending.requestId, requestId);
  await closeGateway();
  const next = await openGateway(); assert.notEqual(first.instanceId, next.instanceId);
  const restored = next.profiles.find(p => p.id === 'codex-' + threadId);
  assert.equal(restored.control.pending.requestId, requestId);
  await assert.rejects(api(route+'/answer', {requestId:'while-unresolved-'+crypto.randomUUID(),questionRequestId:question.requestId,answers}),
    {code:'CONTROL_RECONNECT_REQUIRED'});
  assert.equal(submissions,1);
  const rows = forms.map(form => {
    const proof = form.questions.map(question => ({questionItemId:question.id, question:question.question, answer:answers[question.id][0]}));
    const message = '<send_user_message_question_reply>\n' + JSON.stringify(proof) + '\n</send_user_message_question_reply>';
    return line({ type:'event_msg',payload:{type:'user_message',turn_id:turnId,message} });
  });
  acknowledged = true;
  await fs.appendFile(rollout,rows.join(''));
  const settled = await readReceipt();
  assert.equal(settled.control.lastAction.requestId, requestId);
  assert.equal(settled.control.lastAction.state, 'confirmed');
  assert.equal(settled.control.lastAction.code, 'CODEX_QUESTION_ANSWERED');
  assert.equal(submissions, 1);
}
