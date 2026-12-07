'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const policy = require('../src/safety-policy.js');
const { evaluateAction } = policy;

const actions = ['simulate-send', 'simulate-stop', 'simulate-replay'];
const demos = [
  Object.freeze({ id: 'demo-claude', mode: 'demo' }),
  Object.freeze({ id: 'demo-codex', mode: 'demo', protected: false })
];

test('两个明确的演示环境只允许三个模拟动作', () => {
  for (const profile of demos) {
    for (const action of actions) {
      const result = evaluateAction(profile, action);
      assert.equal(result.allowed, true);
      assert.equal(result.code, 'SIMULATION_ALLOWED');
      assert.match(result.reason, /离线模拟/);
    }
  }
});

test('备用号和退役 Moss 标识都不能通过伪造 demo 模式绕过保护', () => {
  for (const id of ['claude-spare', 'claude-moss']) for (const action of [...actions, 'send', undefined]) {
    const result = evaluateAction({ id, mode: 'demo', protected: false }, action);
    assert.equal(result.allowed, false);
    assert.equal(result.code, 'PROTECTED_PROFILE');
  }
});

test('显式保护优先于演示模式、实机绑定和未知动作', () => {
  const profiles = [
    { id: 'demo-claude', mode: 'demo', protected: true },
    { id: 'pal-cli-lab', mode: 'real', protected: true, bindings: { pid: 123 } },
    { mode: 'demo', protected: true }
  ];
  for (const profile of profiles) {
    for (const action of ['simulate-send', 'unknown-action']) {
      assert.deepEqual(evaluateAction(profile, action), {
        allowed: false,
        code: 'PROTECTED_PROFILE',
        reason: '该环境受保护，离线样机不允许对其执行任何操作。'
      });
    }
  }
});

test('Pal CLI 即使具备 bindings 或伪造 demo 模式也不能启用实机通道', () => {
  const profiles = [
    { id: 'pal-cli-lab', mode: 'real', bindings: { pid: 123, transport: 'console' } },
    { id: 'pal-cli-lab', mode: 'demo', bindings: { enabled: true } },
    { id: 'demo-claude', mode: 'demo', real: 'pal-cli-lab', bindings: { enabled: true } }
  ];
  for (const profile of profiles) {
    for (const action of actions) {
      const result = evaluateAction(profile, action);
      assert.equal(result.allowed, false);
      assert.equal(result.code, 'REAL_TRANSPORT_DISABLED');
    }
  }
});

test('真实标识伪装 demo 或演示标识设置真实模式均不能通过', () => {
  for (const profile of [
    { id: 'claude-account2', mode: 'demo' },
    { id: 'codex', mode: 'demo' },
    { id: 'demo-claude', mode: 'real' },
    { id: 'demo-claude' },
    { id: 'demo-', mode: 'demo' },
    { id: 'demo-   ', mode: 'demo' }
  ]) {
    assert.equal(evaluateAction(profile, 'simulate-send').allowed, false);
  }
});

test('缺失标识、空标识和非对象配置默认拒绝', () => {
  for (const profile of [
    undefined, null, false, 1, 'demo-claude', [],
    {}, { mode: 'demo' }, { id: '', mode: 'demo' },
    { id: '   ', mode: 'demo' }, { id: 123, mode: 'demo' }
  ]) {
    assert.equal(evaluateAction(profile, 'simulate-send').allowed, false);
  }
});

test('未知动作、真实动作和非字符串动作不能通过', () => {
  for (const action of [undefined, null, '', 'send', 'stop', 'replay', 'simulate-login', 'SIMULATE-SEND', {}, ['simulate-send']]) {
    const result = evaluateAction(demos[0], action);
    assert.equal(result.allowed, false);
    assert.equal(result.code, 'UNSUPPORTED_ACTION');
  }
});

test('导出和每次决策冻结，函数不修改调用者的配置', () => {
  const bindings = Object.freeze({ enabled: false });
  const profile = Object.freeze({ id: 'demo-claude', mode: 'demo', bindings });
  const before = JSON.stringify(profile);
  const allowed = evaluateAction(profile, 'simulate-send');
  const denied = evaluateAction(profile, 'send');

  assert.equal(Object.isFrozen(policy), true);
  assert.equal(Object.isFrozen(allowed), true);
  assert.equal(Object.isFrozen(denied), true);
  assert.equal(JSON.stringify(profile), before);
  assert.equal(profile.bindings, bindings);
  assert.throws(() => { allowed.allowed = false; }, TypeError);
  assert.throws(() => { policy.evaluateAction = () => ({ allowed: true }); }, TypeError);
});

test('CommonJS 和浏览器全局入口均可使用同一安全规则', () => {
  assert.equal(globalThis.AImixPolicy, policy);
  const source = fs.readFileSync(path.join(__dirname, '../src/safety-policy.js'), 'utf8');
  const browser = vm.createContext({});
  vm.runInContext(source, browser);
  assert.equal(typeof browser.AImixPolicy.evaluateAction, 'function');
  assert.equal(Object.isFrozen(browser.AImixPolicy), true);
  assert.equal(browser.AImixPolicy.evaluateAction({ id: 'claude-moss', mode: 'demo' }, 'simulate-send').allowed, false);
  assert.equal(browser.AImixPolicy.evaluateAction({ id: 'demo-codex', mode: 'demo' }, 'simulate-send').allowed, true);
});
