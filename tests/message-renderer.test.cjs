'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { renderRichText } = require('../src/message-renderer.js');

function mockDom() {
  const created = [];
  class Node {
    constructor(tag = '#text', text = '') {
      this.tagName = tag;
      this.children = [];
      this.attributes = {};
      this.text = text;
      this.ownerDocument = document;
      created.push(this);
    }
    set textContent(value) { this.text = String(value); this.children = []; }
    get textContent() { return this.text + this.children.map((child) => child.textContent).join(''); }
    set innerHTML(value) { throw new Error('Unsafe HTML insertion: ' + value); }
    append(...nodes) {
      for (const node of nodes) {
        if (node.tagName === '#fragment') this.append(...node.children);
        else this.children.push(node);
      }
    }
    replaceChildren(...nodes) { this.text = ''; this.children = []; this.append(...nodes); }
    setAttribute(name, value) { this.attributes[name] = String(value); }
  }
  const document = {
    createElement: (tag) => new Node(tag),
    createTextNode: (text) => new Node('#text', text),
    createDocumentFragment: () => new Node('#fragment')
  };
  const container = document.createElement('div');
  function find(tag, root = container) {
    return root.children.flatMap((child) => [ ...(child.tagName === tag ? [child] : []), ...find(tag, child) ]);
  }
  return { document, container, created, find };
}

test('renders paragraphs, strong, inline code, headings, lists and block quotes as DOM', () => {
  const dom = mockDom();
  renderRichText(dom.container, '# 进度\n\n第一段 **已完成** 和 `const x = 1`。\n同段下一行。\n\n## C#\n\n- 第一项\n- __第二项__\n\n3. 第三步\n4. 第四步\n\n> 核对 **原有会话**\n> 不发送命令');
  assert.equal(dom.find('h1')[0].textContent, '进度');
  assert.equal(dom.find('h2')[0].textContent, 'C#');
  assert.deepEqual(dom.find('strong').map((node) => node.textContent), ['已完成', '第二项', '原有会话']);
  assert.equal(dom.find('code')[0].textContent, 'const x = 1');
  assert.equal(dom.find('ul').length, 1);
  assert.equal(dom.find('ol')[0].attributes.start, '3');
  assert.equal(dom.find('li').length, 4);
  assert.match(dom.find('blockquote')[0].textContent, /不发送命令/);
  assert.match(dom.find('p')[0].textContent, /同段下一行/);
});

test('fenced code is literal, including apparent tables, links, images and HTML', () => {
  const dom = mockDom();
  const code = '**not bold**\n| col | other |\n| --- | --- |\n[link](https://example.com)\n![image](https://example.com/track)\n<script>alert(1)</script>';
  renderRichText(dom.container, '```javascript\n' + code + '\n```\n\n正常 **文字**');
  assert.equal(dom.find('pre').length, 1);
  assert.equal(dom.find('pre')[0].textContent, code);
  assert.equal(dom.find('code')[0].attributes['data-language'], 'javascript');
  assert.equal(dom.find('table').length, 0);
  assert.equal(dom.find('a').length, 0);
  assert.equal(dom.find('strong').length, 1);
  assert.equal(dom.find('img').length, 0);
});

test('longer fences and unfinished fences keep their contents literal; mermaid is code only', () => {
  const dom = mockDom();
  renderRichText(dom.container, '````mermaid\ngraph LR\nA --> B\n```\n**literal**\n````\n\n~~~txt\n# unfinished fence\n![x](data:image/svg+xml,x)');
  assert.equal(dom.find('pre').length, 2);
  assert.equal(dom.find('code')[0].attributes['data-language'], 'mermaid');
  assert.match(dom.find('code')[0].textContent, /```\n\*\*literal\*\*/);
  assert.match(dom.find('code')[1].textContent, /^# unfinished fence/);
  assert.equal(dom.find('h1').length, 0);
  assert.equal(dom.find('svg').length, 0);
  assert.equal(dom.find('strong').length, 0);
});

test('renders a scrollable Markdown table with inline formatting and escaped/code pipes', () => {
  const dom = mockDom();
  renderRichText(dom.container, '| 工具 | 状态 |\n| :--- | ---: |\n| **Codex** | `a | b` |\n| Pal \\| CLI | [说明](https://example.com/docs) |');
  assert.equal(dom.find('table').length, 1);
  assert.equal(dom.find('th').length, 2);
  assert.equal(dom.find('td').length, 4);
  assert.equal(dom.find('td')[1].textContent, 'a | b');
  assert.equal(dom.find('td')[2].textContent, 'Pal | CLI');
  assert.equal(dom.find('strong')[0].textContent, 'Codex');
  const wrap = dom.container.children[0];
  assert.equal(wrap.className, 'rich-table-scroll');
  assert.equal(wrap.attributes.tabindex, '0');
  assert.equal(dom.find('a')[0].attributes.href, 'https://example.com/docs');
});

test('a path ending in a backslash closes emphasis and table cells like any other text', () => {
  const dom = mockDom();
  // \\ is one literal backslash, so the marker after it is not escaped.
  renderRichText(dom.container, '目录 **C:\\Work\\\\** 已建好\n\n| 路径 | 说明 |\n| --- | --- |\n| C:\\Work\\\\ | 末尾是反斜杠 |\n| a \\| b | 转义的竖线 |');
  assert.equal(dom.find('strong')[0].textContent, 'C:\\Work\\');
  assert.equal(dom.find('td').length, 4);
  assert.equal(dom.find('td')[0].textContent, 'C:\\Work\\');
  assert.equal(dom.find('td')[1].textContent, '末尾是反斜杠');
  assert.equal(dom.find('td')[2].textContent, 'a | b');
});

test('only absolute HTTP(S) destinations become links; local or executable schemes stay text', () => {
  const dom = mockDom();
  renderRichText(dom.container, [
    '[HTTPS](https://example.com/a_(b))',
    '[HTTP](http://example.com/ "title")',
    '[script](javascript:alert(1))',
    '[data](data:text/html,x)',
    '[file](file:///C:/Windows/notepad.exe)',
    '[local](C:\\Windows\\notepad.exe)',
    '[relative](/tmp/run.exe)',
    '[network](//example.com/run.exe)',
    '[custom](codex://threads/123)',
    '[entity](j&#97;vascript:alert(1))',
    '[control](https://exam\u0000ple.com)',
    '[credentials](https://user:password@example.com)'
  ].join('\n\n'));
  const links = dom.find('a');
  assert.equal(links.length, 2);
  assert.equal(links[0].attributes.href, 'https://example.com/a_(b)');
  for (const link of links) {
    assert.equal(link.attributes.target, '_blank');
    assert.equal(link.attributes.rel, 'noopener noreferrer');
  }
  assert.match(dom.container.textContent, /javascript:alert\(1\)/);
  assert.match(dom.container.textContent, /file:\/\/\/C:\/Windows\/notepad.exe/);
  assert.match(dom.container.textContent, /C:\\Windows\\notepad.exe/);
});

test('raw HTML is text and Markdown images expose only alt text without network elements', () => {
  const dom = mockDom();
  renderRichText(dom.container, '<img src="https://evil.test/pixel" onerror="alert(1)">\n<iframe src="https://evil.test"></iframe>\n<script>alert(1)</script>\n\n![截图](https://evil.test/pixel)\n![<img onerror=alert(2)>](javascript:alert(2))\n![](data:image/svg+xml,x)');
  for (const tag of ['img', 'iframe', 'script', 'svg', 'object', 'embed']) assert.equal(dom.find(tag).length, 0);
  assert.equal(dom.find('a').length, 0);
  assert.match(dom.container.textContent, /<script>alert\(1\)<\/script>/);
  assert.match(dom.container.textContent, /截图/);
  assert.match(dom.container.textContent, /<img onerror=alert\(2\)>/);
  assert.match(dom.container.textContent, /\[图片\]/);
  assert.equal(dom.created.some((node) => Object.keys(node.attributes).some((key) => /^(src|on)/i.test(key))), false);
});

test('escaped markers remain text and replacement does not retain an earlier reply', () => {
  const dom = mockDom();
  renderRichText(dom.container, '**old reply**');
  renderRichText(dom.container, '\\*\\*literal\\*\\* and ``code with ` ticks``');
  assert.equal(dom.find('strong').length, 0);
  assert.doesNotMatch(dom.container.textContent, /old reply/);
  assert.match(dom.container.textContent, /\*\*literal\*\*/);
  assert.equal(dom.find('code')[0].textContent, 'code with ` ticks');
  const ticks = '`'.repeat(12000);
  renderRichText(dom.container, '未闭合 ' + ticks);
  assert.equal(dom.container.textContent, '未闭合 ' + ticks);
});

test('browser UMD export renders without remote dependencies or a CommonJS loader', () => {
  const dom = mockDom();
  const context = vm.createContext({ URL, document: dom.document });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/message-renderer.js'), 'utf8'), context);
  context.AImixMessageRenderer.renderRichText(dom.container, '**浏览器路径**');
  assert.equal(dom.find('strong')[0].textContent, '浏览器路径');
});
