'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeCodexUserText: normalize } = require('../bridge/codex-display.cjs');

const environment = '<environment_context>\n<cwd>X:\\SyntheticProject</cwd>\n<shell>powershell</shell>\n</environment_context>';
const page = '<external_codex_apps_open_page>{"page_id":null}</external_codex_apps_open_page>';
const browser = '<in-app-browser-context source=ambient tab_id="synthetic-tab">\nCurrent page: synthetic preview\n</in-app-browser-context>';
const reply = value => '<send_user_message_question_reply>' + JSON.stringify(value) + '</send_user_message_question_reply>';

test('known metadata-only user messages do not produce visible content', () => {
  for (const text of [environment, page, browser, ' \n\t' + environment + '\n ', environment + '\n' + page + '\n' + browser]) {
    assert.equal(normalize(text), null);
  }
});

test('preserves the real request after leading context blocks', () => {
  assert.equal(normalize(environment + '\n\n请继续。'), '请继续。');
  assert.equal(normalize(page + '请继续。'), '请继续。');
  assert.equal(normalize(' \n' + browser + '\n\n## My request:\n修复按钮。'), '修复按钮。');
  assert.equal(normalize(environment + '\n' + page + '\n' + browser + '\n## My request:\n真实请求\n第二行'), '真实请求\n第二行');
});

test('continues removing leading context after the automatic request marker', () => {
  assert.equal(normalize(browser + '\n\n## My request:\n' + environment + '真实用户请求'), '真实用户请求');
  assert.equal(normalize(browser + '\n\n## My request:\n' + environment + '\n' + page), null);
  const body = '真实用户请求\n' + environment + '\n请保留句中的示例。';
  assert.equal(normalize(browser + '\n\n## My request:\n' + environment + body), body);
  const literalHeading = '## My request:\n用户自己写的标题';
  assert.equal(normalize(browser + '\n## My request:\n' + literalHeading), literalHeading);
});

test('quoted attribute values and nested metadata tags have complete boundaries', () => {
  assert.equal(normalize('<in-app-browser-context source="ambient > preview">metadata</in-app-browser-context>\n正文'), '正文');
  assert.equal(normalize('<environment_context><filesystem><root>X:\\Fake</root></filesystem></environment_context>\n正文'), '正文');
  assert.equal(normalize('<environment_context><!-- </environment_context> --><cwd>X:\\Fake</cwd></environment_context>\n正文'), '正文');
});

test('request heading is stripped only immediately after a recognized automatic wrapper', () => {
  for (const text of ['## My request:\n手写标题', ' \n## My request:\n手写标题', '<unknown>metadata</unknown>\n## My request:\n正文']) {
    assert.equal(normalize(text), text);
  }
  assert.equal(normalize(environment + '\n正文\n## My request:\n保留标题'), '正文\n## My request:\n保留标题');
  assert.equal(normalize(environment + '\n<unknown>metadata</unknown>\n## My request:\n正文'), '<unknown>metadata</unknown>\n## My request:\n正文');
  assert.equal(normalize(environment + '\n## My request:'), null);
});

test('fenced, quoted, inline-code and prose examples remain literal', () => {
  const examples = [
    '```xml\n' + environment + '\n```',
    ' \n~~~xml\n' + page + '\n~~~',
    '> ' + page,
    '>\n> ' + browser,
    '`' + page + '`',
    '请解释 <environment_context>这个标签</environment_context> 的作用。',
    '示例：\n' + environment,
    '<unknown_html>内容</unknown_html>\n' + environment
  ];
  for (const text of examples) assert.equal(normalize(text), text);
  const literalAfterMetadata = '```xml\n' + page + '\n```';
  assert.equal(normalize(environment + '\n' + literalAfterMetadata), literalAfterMetadata);
});

test('cleans only leading automatic blocks, never tags inside the actual request', () => {
  const body = '请说明以下示例：\n' + environment + '\n不要删除示例。';
  assert.equal(normalize(page + '\n## My request:\n' + body), body);
});

test('malformed or unmatched wrappers preserve all following user text', () => {
  const malformed = [
    '<environment_context>metadata\n用户正文',
    '<environment_context>metadata</external_codex_apps_open_page>\n用户正文',
    '<environment_context><environment_context>nested</environment_context>\n用户正文',
    '<environment_context>metadata</environment_context broken>\n用户正文',
    '<in-app-browser-context source="unterminated>metadata</in-app-browser-context>\n用户正文',
    '<in-app-browser-context source=>metadata</in-app-browser-context>\n用户正文',
    '<environment_context/>\n用户正文',
    '<environment_context>metadata\n## My request:\n用户正文</environment_context>',
    '<environment_context><!-- unclosed comment </environment_context>\n用户正文'
  ];
  for (const text of malformed) assert.equal(normalize(text), text);
});

test('an incomplete second wrapper does not swallow the request after it', () => {
  const remainder = '<in-app-browser-context source=ambient>incomplete\n## My request:\n用户正文';
  assert.equal(normalize(environment + '\n' + remainder), remainder);
});

test('whole valid question replies are readable without internal item identifiers', () => {
  const text = reply([
    { questionItemId: 'synthetic-internal-id-1', question: '需要哪种方案？', answer: '只读方案' },
    { questionItemId: 'synthetic-internal-id-2', question: '是否继续？', answer: '继续\n请保留原设置。' }
  ]);
  const expected = '问题：需要哪种方案？\n回答：只读方案\n\n问题：是否继续？\n回答：继续\n请保留原设置。';
  assert.equal(normalize(text), expected);
  assert.equal(normalize(' \n' + text + '\n '), expected);
  assert.equal(normalize(environment + '\n' + text), expected);
  assert.ok(!normalize(text).includes('questionItemId'));
  assert.ok(!normalize(text).includes('synthetic-internal-id'));
});

test('invalid JSON and invalid question-answer shapes remain untouched', () => {
  for (const text of [
    '<send_user_message_question_reply>{broken}</send_user_message_question_reply>',
    reply({ question: '问题', answer: '回答' }),
    reply([]),
    reply([{ question: '问题' }]),
    reply([{ question: '问题', answer: ['不能隐式转换'] }]),
    reply([{ question: '问题', answer: '回答' }, { question: 123, answer: 'invalid' }]),
    reply([null])
  ]) assert.equal(normalize(text), text);
});

test('question wrappers with surrounding prose, code or quotes are not transformed', () => {
  const wrapped = reply([{ questionItemId: 'literal-id', question: '示例问题', answer: '示例回答' }]);
  for (const text of [
    '用户说明：' + wrapped,
    wrapped + '\n用户补充说明',
    '```xml\n' + wrapped + '\n```',
    '> ' + wrapped,
    wrapped + wrapped
  ]) assert.equal(normalize(text), text);
});

test('question or answer text containing a closing-tag literal is preserved', () => {
  const answer = '请展示 </send_user_message_question_reply> 标签。';
  assert.equal(normalize(reply([{ question: '什么标签？', answer }])), '问题：什么标签？\n回答：' + answer);
});
