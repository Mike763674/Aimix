'use strict';

// Claude Code 2.1.322 logs AskUserQuestion only after the answer. These tests
// cover the terminal-read path: recognition, one-step answering, the review,
// the "waiting" notice and notifications. Synthetic fixtures only: no Claude
// process, account, console or network is used.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createClaudeQuestionTracker } = require('../bridge/claude-questions.cjs');
const { REVIEW_CONFIRM, sanitizeWizard, screenRequest, isScreenRequestId, nativeScreenCard, wizardKey } = require('../bridge/claude-screen-questions.cjs');
const { ClaudeDirectControlSession } = require('../bridge/claude-direct-control-session.cjs');
const { invokeNative } = require('../bridge/pal-control-session.cjs');
const { readRegistryFile } = require('../bridge/pal-read-only-session.cjs');
const { ReplyNotifications } = require('../bridge/reply-notifications.cjs');

test('native recognizer replays the real 2.1.322 frames and answers one visible step at a time', () => {
  const result = spawnSync('python', ['-I', '-B', path.join(__dirname, 'fixtures/claude_screen_question_cases.py'),
    path.join(__dirname, '../bridge/native/claude_questions.py'), path.join(__dirname, 'fixtures/claude-screen-frames-2.1.322.json')],
  { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(result.status, 0, result.stderr);
});

const color = () => ({ phase: 'question', header: null, question: 'Which color should the fixture use?', multiSelect: false,
  options: [{ label: 'Red', description: 'First color' }, { label: 'Green', description: 'Second color' }],
  tabs: [{ header: 'Color', answered: false }, { header: 'Features', answered: false }] });
const features = () => ({ phase: 'question', header: null, question: 'Which fixture features?', multiSelect: true,
  options: [{ label: 'One', description: '' }, { label: 'Two', description: '' }],
  tabs: [{ header: 'Color', answered: true }, { header: 'Features', answered: false }] });
const review = () => ({ phase: 'review', entries: [{ question: 'Which color should the fixture use?', answer: 'Green' }, { question: 'Which fixture features?', answer: 'One, A custom note' }],
  tabs: [{ header: 'Color', answered: true }, { header: 'Features', answered: true }] });
const single = () => ({ phase: 'question', header: 'Plan', question: 'Which plan?', multiSelect: false,
  options: [{ label: 'Plan A', description: '' }, { label: 'Plan B', description: '' }], tabs: [{ header: 'Plan', answered: false }] });

const binding = { profileId: 'pal-cli-lab', phase: 'read-only', pid: 321, createdAt: '134000000000000321',
  executable: 'D:\\SyntheticPal\\bin\\claude.exe', configDir: 'D:\\SyntheticPal\\config',
  sessionFile: 'D:\\SyntheticPal\\config\\projects\\fixture\\00000000-0000-4000-8000-000000000321.jsonl',
  sessionId: '00000000-0000-4000-8000-000000000321' };
const identity = () => ({ ok: true, pid: binding.pid, identity: { exe: binding.executable, createdAt: binding.createdAt }, consolePids: [321] });

async function temporary(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-screen-question-test-')));
  t.after(async () => {
    const relative = path.relative(await fs.realpath(os.tmpdir()), root);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

// state.wizard is what the terminal shows; state.after is applied by the one
// input call, like the real wizard moving on after its confirming key.
function harness(root, state) {
  const tracker = createClaudeQuestionTracker(), calls = [];
  state.clock ??= 1000000;
  const session = new ClaudeDirectControlSession(binding, { projectRoot: root, autoPoll: false, panelAttempts: state.panelAttempts || 1, panelWait: async () => {}, now: () => state.clock,
    control: { approvedConsolePids: [321], receiptDirectory: path.join(root, '.aimix-local', 'control-receipts') },
    validateSelection: async () => binding, identify: async () => identity(),
    readRegistry: async () => ({ pid: 321, sessionId: binding.sessionId, status: state.status, waitingFor: state.status === 'waiting' ? state.waitingFor ?? 'input needed' : null }),
    createReader: () => ({ readNew: async () => ({ events: [], warnings: [], reset: false }), close: async () => {},
      questions: () => tracker.snapshot(), questionResolutions: () => tracker.resolutions() }),
    invokeNative: async request => {
      calls.push(request);
      if (request.operation === 'probe') return { ...identity(), code: 'PROBE_OK' };
      if (request.operation === 'question-discover') {
        if (state.discoverError) { const failure = new Error('redraw'); failure.code = state.discoverError; throw failure; }
        return { ...identity(), code: 'QUESTION_DISCOVERED', acknowledged: false, wizard: state.discover ? state.discover() : state.wizard };
      }
      if (request.operation === 'question-inspect') return { ...identity(), code: 'QUESTION_STATUS', acknowledged: false, questionReady: true, activeQuestionId: 'question-0' };
      assert.ok(['answer-screen-question', 'submit-question-review'].includes(request.operation), request.operation);
      if (state.inputError) { const failure = new Error('unconfirmed'); failure.code = state.inputError; failure.uncertain = true; throw failure; }
      const next = state.after ? state.after(request) : 'gone';
      return { ...identity(), code: request.operation === 'submit-question-review' ? 'QUESTION_REVIEW_SUBMITTED' : 'QUESTION_STEP_SUBMITTED',
        submitted: true, acknowledged: false, eventsWritten: 4, next };
    } });
  const writes = () => calls.filter(call => ['answer-screen-question', 'submit-question-review', 'answer-question'].includes(call.operation));
  return { session, state, tracker, calls, writes, reads: () => calls.filter(call => call.operation === 'question-discover').length };
}

test('a recognized wizard becomes a bounded card; malformed native data never does', () => {
  const wizard = sanitizeWizard({ ...color(), secret: 'never exposed' });
  const request = screenRequest(wizard, 3);
  assert.equal(isScreenRequestId(request.requestId), true); assert.equal(request.source, 'screen'); assert.equal(request.phase, 'question');
  assert.deepEqual(request.progress, { total: 2, answered: 0 });
  assert.deepEqual(request.questions.map(item => [item.id, item.header, item.multiSelect, item.allowCustom, item.options.length]), [['question-0', '', false, true, 2]]);
  assert.equal(JSON.stringify(request).includes('never exposed'), false);
  assert.deepEqual(nativeScreenCard(wizard).questions[0].options, [{ label: 'Red' }, { label: 'Green' }]);
  assert.equal(screenRequest(sanitizeWizard(single()), 1).progress, undefined);
  assert.equal(screenRequest(sanitizeWizard(single()), 1).questions[0].header, 'Plan');
  const card = screenRequest(sanitizeWizard(review()), 4);
  assert.equal(card.phase, 'review'); assert.equal(card.review.length, 2);
  assert.deepEqual(card.questions[0].options, [{ label: REVIEW_CONFIRM, description: '' }]); assert.equal(card.questions[0].allowCustom, false);
  // The same content keeps one identity; an answered tab is a different state.
  assert.equal(wizardKey(sanitizeWizard(color())), wizardKey(wizard));
  const answered = color(); answered.tabs[0].answered = true;
  assert.notEqual(wizardKey(sanitizeWizard(answered)), wizardKey(wizard));
  for (const bad of [null, 'text', { phase: 'other' }, { ...color(), question: 'bad\ntext' }, { ...color(), options: [] }, { ...color(), tabs: null },
    { ...color(), options: [{ label: 'Same' }, { label: 'Same' }] }, { ...color(), multiSelect: 'yes' }, { ...color(), header: '' },
    { ...review(), entries: [] }, { ...review(), entries: [{ question: 'Only a question' }] }, { ...review(), tabs: [{ header: 'x' }] }]) {
    assert.equal(sanitizeWizard(bad), null);
  }
  for (const id of ['toolu_question_fixture', 'screen-0-' + 'a'.repeat(24), 'screen-1-' + 'A'.repeat(24), 'screen-1-short']) assert.equal(isScreenRequestId(id), false);
});

test('native transport: reading is input-free, answering needs explicit input permission and exactly the visible step', async () => {
  const base = { pid: binding.pid, expectedExe: binding.executable, expectedCreatedAt: binding.createdAt, approvedConsolePids: [321] };
  const editorContext = { configDir: binding.configDir, sessionId: binding.sessionId };
  const seen = [];
  const spawnProcess = reply => () => {
    const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => {};
    let input = ''; child.stdin.on('data', chunk => { input += chunk; });
    child.stdin.on('finish', () => { seen.push(JSON.parse(input)); child.stdout.write(JSON.stringify({ ...identity(), ...reply })); child.emit('close', 0); });
    return child;
  };
  const found = await invokeNative({ ...base, operation: 'question-discover' }, { spawnProcess: spawnProcess({ code: 'QUESTION_DISCOVERED', acknowledged: false,
    wizard: { ...color(), secret: 'not exposed' }, extra: 'not exposed' }) });
  assert.equal(found.wizard.question, color().question); assert.equal(JSON.stringify(found).includes('not exposed'), false); assert.equal(found.acknowledged, false);
  const none = await invokeNative({ ...base, operation: 'question-discover' }, { spawnProcess: spawnProcess({ code: 'QUESTION_DISCOVERED', acknowledged: false, wizard: { phase: 'question', question: 7 } }) });
  assert.equal(none.wizard, null);
  assert.throws(() => invokeNative({ ...base, operation: 'question-discover', question: nativeScreenCard(sanitizeWizard(color())) }, { spawnProcess: spawnProcess({}) }), { code: 'QUESTION_REQUEST_INVALID' });
  const step = { ...base, operation: 'answer-screen-question', question: nativeScreenCard(sanitizeWizard(color())), answers: { 'question-0': ['Green'] }, editorContext };
  assert.throws(() => invokeNative(step, { spawnProcess: spawnProcess({}) }), { code: 'NATIVE_INPUT_DISABLED' });
  const two = { ...step.question, questions: [...step.question.questions, { ...step.question.questions[0], id: 'question-1' }] };
  assert.throws(() => invokeNative({ ...step, question: two }, { spawnProcess: spawnProcess({}), allowInput: true }), { code: 'QUESTION_REQUEST_INVALID' });
  assert.throws(() => invokeNative({ ...step, editorContext: undefined }, { spawnProcess: spawnProcess({}), allowInput: true }), { code: 'QUESTION_REQUEST_INVALID' });
  const answered = await invokeNative(step, { allowInput: true, spawnProcess: spawnProcess({ code: 'QUESTION_STEP_SUBMITTED', acknowledged: false, submitted: true, eventsWritten: 4, next: 'review', secret: 'x' }) });
  assert.equal(answered.next, 'review'); assert.equal(answered.submitted, true); assert.equal(answered.secret, undefined);
  const odd = await invokeNative(step, { allowInput: true, spawnProcess: spawnProcess({ code: 'QUESTION_STEP_SUBMITTED', acknowledged: false, submitted: true, eventsWritten: 4, next: 'elsewhere' }) });
  assert.equal(odd.next, undefined);
  const confirm = { ...base, operation: 'submit-question-review', review: review().entries, editorContext };
  assert.throws(() => invokeNative(confirm, { spawnProcess: spawnProcess({}) }), { code: 'NATIVE_INPUT_DISABLED' });
  assert.throws(() => invokeNative({ ...confirm, review: [] }, { spawnProcess: spawnProcess({}), allowInput: true }), { code: 'QUESTION_REQUEST_INVALID' });
  assert.throws(() => invokeNative({ ...confirm, answers: {} }, { spawnProcess: spawnProcess({}), allowInput: true }), { code: 'QUESTION_REQUEST_INVALID' });
  await invokeNative(confirm, { allowInput: true, spawnProcess: spawnProcess({ code: 'QUESTION_REVIEW_SUBMITTED', acknowledged: false, submitted: true, eventsWritten: 2, next: 'gone' }) });
  assert.deepEqual(seen.at(-1).review, review().entries); assert.equal(seen.at(-1).operation, 'submit-question-review');
});

test('a question visible only in the terminal is offered, answered step by step and confirmed through its review', async t => {
  const env = harness(await temporary(t), { status: 'waiting', wizard: color() });
  try {
    await env.session.initialize();
    const first = await env.session.questions();
    assert.equal(first.requests.length, 1); assert.equal(first.requests[0].source, 'screen'); assert.equal(first.requests[0].answerable, true);
    assert.deepEqual(first.waiting.question, true); assert.equal(first.waiting.reason, 'input needed');
    assert.equal(env.session.info().capabilities.answer, true); assert.equal(env.session.info().capabilities.write, false);
    assert.equal(env.session.info().control.waiting.question, true); assert.equal(env.writes().length, 0);
    // The same screen keeps the same card across reads.
    assert.equal((await env.session.questions()).requests[0].requestId, first.requests[0].requestId);

    env.state.after = () => { env.state.wizard = features(); return 'question'; };
    const body = { requestId: 'screen-answer-001', questionRequestId: first.requests[0].requestId, answers: { 'question-0': ['Green'] } };
    const one = await env.session.answer(body);
    assert.equal(one.action, 'answer'); assert.equal(one.applied, true); assert.equal(one.confirmed, true); assert.equal(one.acknowledged, true);
    assert.equal(one.code, 'QUESTION_STEP_ANSWERED'); assert.equal(one.next, 'question'); assert.equal(one.questionRequestId, body.questionRequestId);
    assert.equal(env.session.info().control.state, 'ready');
    assert.deepEqual(env.writes()[0].question, nativeScreenCard(sanitizeWizard(color())));
    assert.deepEqual(env.writes()[0].answers, { 'question-0': ['Green'] });
    assert.deepEqual(env.writes()[0].editorContext, { configDir: binding.configDir, sessionId: binding.sessionId });
    const again = await env.session.answer(body);
    assert.equal(again.deduplicated, true); assert.equal(again.applied, true); assert.equal(env.writes().length, 1);

    const second = await env.session.questions();
    assert.notEqual(second.requests[0].requestId, first.requests[0].requestId);
    assert.equal(second.requests[0].questions[0].multiSelect, true); assert.deepEqual(second.requests[0].progress, { total: 2, answered: 1 });
    assert.equal(second.requests[0].finishOnReview, true);
    env.state.after = req => {
      if (req.operation === 'answer-screen-question') { env.state.wizard = review(); return 'review'; }
      env.state.wizard = null; env.state.status = 'busy'; return 'gone';
    };
    const last = { requestId: 'screen-answer-002', questionRequestId: second.requests[0].requestId, answers: { 'question-0': ['A custom note', 'One'] } };
    const [done, duplicate] = await Promise.all([env.session.answer(last), env.session.answer(last)]);
    assert.equal(done.code, 'QUESTION_ANSWER_CONFIRMED'); assert.equal(done.applied, true); assert.equal(done.next, 'gone');
    assert.equal(duplicate.deduplicated, true); assert.equal(env.writes().length, 3);
    assert.deepEqual(env.writes()[1].answers, { 'question-0': ['One', 'A custom note'] });
    assert.equal(env.writes()[2].operation, 'submit-question-review'); assert.deepEqual(env.writes()[2].review, review().entries);
    assert.deepEqual((await env.session.questions()).requests, []);
    assert.equal(env.session.info().capabilities.answer, false); assert.equal(env.session.info().control.waiting, undefined);
  } finally { await env.session.close(); }
});

test('an incomplete phone history or changed review keeps explicit confirmation on the phone', async t => {
  for (const scenario of ['already answered on PC', 'desktop edited answer', 'one comma-delimited label', 'different tabs']) {
    const env = harness(await temporary(t), { status: 'waiting', wizard: scenario === 'already answered on PC' ? features() : color() });
    try {
      await env.session.initialize();
      const answer = async (requestId, values) => {
        const card = (await env.session.questions()).requests[0];
        return env.session.answer({ requestId, questionRequestId: card.requestId, answers: { 'question-0': values } });
      };
      if (scenario !== 'already answered on PC') {
        env.state.after = () => { env.state.wizard = features(); return 'question'; };
        await answer('screen-first-test', ['Green']);
      }
      const actual = review();
      if (scenario === 'desktop edited answer') actual.entries[1].answer = 'One, A customnote';
      if (scenario === 'one comma-delimited label') actual.entries[1].answer = '"One, A custom note"';
      if (scenario === 'different tabs') actual.tabs[0].header = 'Another wizard';
      env.state.after = () => { env.state.wizard = actual; return 'review'; };
      assert.equal((await answer('screen-last-test', ['One', 'A custom note'])).code, 'QUESTION_STEP_ANSWERED');
      assert.equal(env.writes().filter(item => item.operation === 'submit-question-review').length, 0);
      const manual = (await env.session.questions()).requests[0];
      assert.equal(manual.phase, 'review'); assert.deepEqual(manual.review, actual.entries);
      await assert.rejects(answer('screen-bad-confirm', ['Something else']), { code: 'INVALID_QUESTION_ANSWERS' });
      env.state.after = () => { env.state.wizard = null; env.state.status = 'busy'; return 'gone'; };
      assert.equal((await answer('screen-good-confirm', [REVIEW_CONFIRM])).code, 'QUESTION_ANSWER_CONFIRMED');
      assert.deepEqual(env.writes().at(-1).review, actual.entries);
    } finally { await env.session.close(); }
  }
});

test('redraws before the exact review are read-only; an uncertain final Submit is never replayed', async t => {
  const env = harness(await temporary(t), { status: 'waiting', wizard: color(), panelAttempts: 3 });
  try {
    await env.session.initialize();
    const first = (await env.session.questions()).requests[0];
    env.state.after = () => { env.state.wizard = features(); return 'question'; };
    await env.session.answer({ requestId: 'screen-redraw-first', questionRequestId: first.requestId, answers: { 'question-0': ['Green'] } });
    const second = (await env.session.questions()).requests[0];
    const last = { requestId: 'screen-redraw-final', questionRequestId: second.requestId, answers: { 'question-0': ['One', 'A custom note'] } };
    env.state.after = req => {
      if (req.operation === 'answer-screen-question') {
        let reads = 0;
        env.state.discover = () => ++reads === 1 ? null : review();
        return 'review';
      }
      throw new Error('input outcome unknown');
    };
    await assert.rejects(env.session.answer(last), { code: 'CONTROL_OUTCOME_UNKNOWN', uncertain: true });
    await assert.rejects(env.session.answer(last), { code: 'CONTROL_OUTCOME_UNKNOWN' });
    assert.deepEqual(env.writes().map(item => item.operation), ['answer-screen-question', 'answer-screen-question', 'submit-question-review']);
  } finally { await env.session.close(); }
});

test('multi-select labels and custom answers use the terminal review quoting without conflating choices', async t => {
  const env = harness(await temporary(t), { status: 'waiting', wizard: color() });
  try {
    await env.session.initialize();
    const first = (await env.session.questions()).requests[0], second = features();
    second.options = ['One, Two', 'One', 'Two', 'Use "quoted"'].map(label => ({ label, description: '' }));
    env.state.after = () => { env.state.wizard = second; return 'question'; };
    await env.session.answer({ requestId: 'screen-quotes-first', questionRequestId: first.requestId, answers: { 'question-0': ['Green'] } });
    const final = (await env.session.questions()).requests[0];
    const actual = review();
    actual.entries[1].answer = '"One, Two", "Use \\"quoted\\"", "自定义, 说明"';
    env.state.after = req => {
      if (req.operation === 'answer-screen-question') { env.state.wizard = actual; return 'review'; }
      env.state.wizard = null; env.state.status = 'busy'; return 'gone';
    };
    const done = await env.session.answer({ requestId: 'screen-quotes-last', questionRequestId: final.requestId,
      answers: { 'question-0': ['自定义, 说明', 'Use "quoted"', 'One, Two'] } });
    assert.equal(done.code, 'QUESTION_ANSWER_CONFIRMED');
    assert.deepEqual(env.writes().at(-1).review, actual.entries);
  } finally { await env.session.close(); }
});

test('a changed, vanished or unreadable wizard and invalid answers stop before any key', async t => {
  const env = harness(await temporary(t), { status: 'waiting', wizard: single() });
  try {
    await env.session.initialize();
    const shown = (await env.session.questions()).requests[0];
    const body = { requestId: 'screen-stale-001', questionRequestId: shown.requestId, answers: { 'question-0': ['Plan B'] } };
    await assert.rejects(env.session.answer({ ...body, answers: { 'question-0': ['Plan A', 'Plan B'] } }), { code: 'INVALID_QUESTION_ANSWERS' });
    await assert.rejects(env.session.answer({ ...body, answers: { 'question-0': ['bad\ntext'] } }), { code: 'INVALID_QUESTION_ANSWERS' });
    await assert.rejects(env.session.answer({ ...body, answers: {} }), { code: 'INVALID_QUESTION_ANSWERS' });
    env.state.wizard = { ...single(), question: 'A different question?' };
    await assert.rejects(env.session.answer(body), { code: 'QUESTION_CHANGED' });
    env.state.wizard = null;
    await assert.rejects(env.session.answer({ ...body, requestId: 'screen-stale-002' }), { code: 'QUESTION_CHANGED' });
    env.state.wizard = single(); env.state.discoverError = 'SCREEN_CHANGED';
    await assert.rejects(env.session.answer({ ...body, requestId: 'screen-stale-003' }), { code: 'SCREEN_CHANGED' });
    env.state.discoverError = null; env.state.status = 'busy';
    await assert.rejects(env.session.answer({ ...body, requestId: 'screen-stale-004' }), { code: 'QUESTION_CHANGED' });
    assert.equal(env.writes().length, 0); assert.equal(env.session.info().control.state, 'ready');
    // The question shown again later is a new card with a new identity.
    env.state.status = 'waiting';
    const later = (await env.session.questions()).requests[0];
    assert.notEqual(later.requestId, shown.requestId); assert.equal(later.questions[0].question, 'Which plan?');
  } finally { await env.session.close(); }
});

test('a single question finishes in one step, and a log question still takes precedence over the terminal', async t => {
  const env = harness(await temporary(t), { status: 'waiting', wizard: single() });
  try {
    await env.session.initialize();
    const shown = (await env.session.questions()).requests[0];
    assert.equal(shown.progress, undefined); assert.equal(shown.questions[0].header, 'Plan');
    env.state.after = () => { env.state.wizard = null; env.state.status = 'busy'; return 'gone'; };
    const done = await env.session.answer({ requestId: 'screen-single-001', questionRequestId: shown.requestId, answers: { 'question-0': ['自己填写的回答'] } });
    assert.equal(done.code, 'QUESTION_ANSWER_CONFIRMED'); assert.deepEqual(env.writes()[0].answers, { 'question-0': ['自己填写的回答'] });
    // An older CLI that logs the pending question keeps using the exact card.
    env.state.status = 'waiting'; env.state.wizard = single();
    env.tracker.observe({ type: 'assistant', message: { id: 'assistant-fixture', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_logged', name: 'AskUserQuestion',
      input: { questions: [{ header: 'Plan', question: 'Which plan?', options: [{ label: 'Plan A' }, { label: 'Plan B' }], multiSelect: false }] } }] } });
    env.calls.length = 0;
    const logged = await env.session.questions();
    assert.deepEqual(logged.requests.map(item => [item.requestId, item.source, item.answerable]), [['toolu_logged', undefined, true]]);
    assert.deepEqual(env.calls.map(call => call.operation), ['question-inspect']);
    assert.deepEqual(env.session.screenQuestionRequests(), []);
  } finally { await env.session.close(); }
});

test('polling reads the terminal only while the CLI waits, backs off, and drops the card when it stops waiting', async t => {
  const env = harness(await temporary(t), { status: 'busy', wizard: single() });
  try {
    await env.session.initialize();
    const states = []; env.session.on('state', value => states.push(value));
    await env.session.pump(); assert.equal(env.reads(), 0); assert.deepEqual(env.session.screenQuestionRequests(), []);
    env.state.status = 'waiting';
    await env.session.pump(); assert.equal(env.reads(), 1);
    assert.equal(env.session.screenQuestionRequests().length, 1); assert.equal(env.session.info().control.waiting.since, env.state.clock);
    assert.equal(states.at(-1).capabilities.answer, true); assert.equal(states.at(-1).control.waiting.question, true);
    await env.session.pump(); await env.session.pump(); assert.equal(env.reads(), 1);
    // Three quick reads, then every four seconds, then every fifteen.
    for (let index = 0; index < 40; index++) { env.state.clock += 1000; await env.session.pump(); }
    assert.ok(env.reads() >= 8 && env.reads() <= 10, String(env.reads()));
    const settled = env.reads();
    for (let index = 0; index < 30; index++) { env.state.clock += 1000; await env.session.pump(); }
    assert.ok(env.reads() - settled >= 1 && env.reads() - settled <= 3, String(env.reads() - settled));
    // A failed read keeps the card that was last confirmed on screen.
    env.state.discoverError = 'SCREEN_CHANGED'; env.state.clock += 60000; await env.session.pump();
    assert.equal(env.session.screenQuestionRequests().length, 1);
    env.state.discoverError = null; env.state.status = 'idle';
    const count = env.reads();
    await env.session.pump();
    assert.deepEqual(env.session.screenQuestionRequests(), []); assert.equal(env.reads(), count);
    assert.equal(env.session.info().control.waiting, undefined); assert.equal(env.session.info().capabilities.answer, false);
    // A prompt AImix cannot read is still reported as waiting, without a card.
    env.state.status = 'waiting'; env.state.wizard = null; env.state.waitingFor = 'dialog open'; env.state.clock += 5000;
    await env.session.pump();
    assert.deepEqual(env.session.info().control.waiting, { reason: 'dialog open', question: false, since: env.state.clock });
    assert.deepEqual((await env.session.questions()).requests, []);
    assert.equal(env.writes().length, 0);
  } finally { await env.session.close(); }
});

test('an unconfirmed step blocks further input until the terminal has been reviewed, without replay', async t => {
  const root = await temporary(t), env = harness(root, { status: 'waiting', wizard: color(), inputError: 'QUESTION_TRANSITION_UNCONFIRMED' });
  await env.session.initialize();
  const shown = (await env.session.questions()).requests[0];
  const body = { requestId: 'screen-unknown-001', questionRequestId: shown.requestId, answers: { 'question-0': ['Green'] } };
  await assert.rejects(env.session.answer(body), { code: 'CONTROL_OUTCOME_UNKNOWN', uncertain: true });
  assert.equal(env.session.info().control.state, 'unknown'); assert.equal(env.session.info().capabilities.answer, false);
  await env.session.close();
  const next = harness(root, { status: 'waiting', wizard: null, clock: env.state.clock });
  try {
    await next.session.initialize(); assert.equal(next.session.info().control.state, 'unknown');
    await assert.rejects(next.session.answer(body), { code: 'CONTROL_OUTCOME_UNKNOWN' });
    await assert.rejects(next.session.answer({ ...body, requestId: 'screen-unknown-002' }), { code: 'CONTROL_ACTION_PENDING' });
    // Still waiting but unreadable: the block stays.
    await assert.rejects(next.session.acknowledge({ requestId: 'screen-unknown-001' }), { code: 'QUESTION_LAYOUT_UNCONFIRMED' });
    next.state.wizard = features();
    const cleared = await next.session.acknowledge({ requestId: 'screen-unknown-001' });
    assert.equal(cleared.code, 'CONTROL_REVIEW_ACKNOWLEDGED'); assert.equal(next.session.info().control.state, 'ready');
    const fresh = (await next.session.questions()).requests[0];
    assert.equal(fresh.answerable, true); assert.equal(fresh.questions[0].question, 'Which fixture features?');
    assert.equal(next.writes().length, 0);
  } finally { await next.session.close(); }
});

test('the registry hint is a fixed vocabulary and never free text', async t => {
  const root = await temporary(t), configDir = path.join(root, 'config'), sessions = path.join(configDir, 'sessions');
  await fs.mkdir(sessions, { recursive: true });
  const target = { ...binding, configDir, executable: path.join(root, 'bin', 'claude.exe'), sessionFile: path.join(configDir, 'projects', 'fixture', binding.sessionId + '.jsonl') };
  const file = path.join(sessions, '321.json');
  const read = async value => { await fs.writeFile(file, JSON.stringify({ pid: 321, sessionId: binding.sessionId, ...value })); return readRegistryFile(file, target); };
  assert.deepEqual(await read({ status: 'waiting', waitingFor: 'input needed' }), { pid: 321, sessionId: binding.sessionId, status: 'waiting', waitingFor: 'input needed' });
  assert.equal((await read({ status: 'waiting', waitingFor: 'dialog open' })).waitingFor, 'dialog open');
  for (const value of ['Input Needed', 'x'.repeat(41), 'path C:\\Users', '<b>', 7, null]) assert.equal((await read({ status: 'waiting', waitingFor: value })).waitingFor, null);
  assert.equal((await read({ status: 'shell' })).status, 'idle');
});

test('notifications: one per terminal wizard, a delayed one for an unread prompt, none for local dialogs', () => {
  let clock = 1000000, screen = [], waiting = null, status = 'waiting';
  const session = { info: () => ({ id: 'pal-cli-lab', kind: 'real', provider: 'claude', executionStatus: status, capabilities: { read: true }, control: { ...(waiting ? { waiting } : {}) } }),
    reader: { completion: () => null, questions: () => [] }, screenQuestionRequests: () => screen };
  const hub = new ReplyNotifications({ getSessions: () => [session], now: () => clock }); const out = []; hub.on('reply', item => out.push(item));
  hub.refresh(); assert.equal(out.length, 0);
  waiting = { reason: 'input needed', question: true, since: clock }; screen = [{ requestId: 'screen-1-' + 'a'.repeat(24), questions: [{}] }];
  hub.refresh(); hub.refresh(); assert.equal(out.length, 1); assert.equal(out[0].kind, 'question'); assert.equal(out[0].title, 'Pal 需要你回答');
  assert.equal(out[0].sourceId, 'pal-cli-lab'); assert.equal('text' in out[0], false);
  // The next step of the same wizard does not notify again.
  screen = [{ requestId: 'screen-2-' + 'b'.repeat(24), questions: [{}] }]; clock += 3000; hub.refresh(); assert.equal(out.length, 1);
  // A later wizard does.
  status = 'busy'; waiting = null; screen = []; hub.refresh();
  status = 'waiting'; clock += 60000; waiting = { reason: 'input needed', question: true, since: clock }; screen = [{ requestId: 'screen-3-' + 'c'.repeat(24), questions: [{}] }];
  hub.refresh(); assert.equal(out.length, 2);
  // An unread prompt that needs input notifies only after it has stayed.
  status = 'busy'; waiting = null; screen = []; hub.refresh();
  status = 'waiting'; clock += 60000; waiting = { reason: 'input needed', question: false, since: clock };
  hub.refresh(); clock += 7000; hub.refresh(); assert.equal(out.length, 2);
  clock += 1500; hub.refresh(); hub.refresh(); assert.equal(out.length, 3); assert.equal(out[2].kind, 'question');
  // A local dialog (for example a settings panel) never does.
  status = 'busy'; waiting = null; hub.refresh();
  status = 'waiting'; clock += 60000; waiting = { reason: 'dialog open', question: false, since: clock };
  hub.refresh(); clock += 60000; hub.refresh(); assert.equal(out.length, 3);
  hub.close();
});
