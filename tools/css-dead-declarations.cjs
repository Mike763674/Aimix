'use strict';

// Finds (and with --apply removes) declarations in a stylesheet that can never
// take effect: a later rule with an identical selector, in the same or a less
// constrained @media/@supports context, sets the same property (and the
// earlier one is not !important unless the later one is too). Kept on
// purpose: a declaration whose override uses a feature an older WebView may
// reject (the earlier value is then a real fallback), and duplicates inside
// one rule (deliberate fallbacks). Line endings are preserved.
// tests/styles-dead-declarations.test.cjs keeps src/styles.css at zero.
//   node tools/css-dead-declarations.cjs [styles.css] [--apply]
const fs = require('node:fs');
const path = require('node:path');

// Units follow a number directly (100dvh), so they are matched without a
// leading word boundary.
const RISKY = /(?:dvh|svh|lvh|dvw|svw|lvw|dvi|dvb|cqw|cqh|cqi|cqb)\b|env\(|color-mix\(|oklch\(|oklab\(|\blch\(|\blab\(|light-dark\(|round\(|mod\(|rem\(/i;

function skipString(text, index) { const quote = text[index]; index++; while (index < text.length && text[index] !== quote) { if (text[index] === '\\') index++; index++; } return index + 1; }
function skipComment(text, index) { const end = text.indexOf('*/', index + 2); if (end < 0) throw new Error('unterminated comment'); return end + 2; }
function blockEnd(text, open) {
  let depth = 0;
  for (let index = open; index < text.length;) {
    const ch = text[index];
    if (ch === '"' || ch === "'") { index = skipString(text, index); continue; }
    if (ch === '/' && text[index + 1] === '*') { index = skipComment(text, index); continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return index; }
    index++;
  }
  throw new Error('unbalanced braces');
}
function splitTop(text, separator) {
  const parts = []; let depth = 0, start = 0;
  for (let index = 0; index < text.length;) {
    const ch = text[index];
    if (ch === '"' || ch === "'") { index = skipString(text, index); continue; }
    if (ch === '/' && text[index + 1] === '*') { index = skipComment(text, index); continue; }
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    else if (ch === separator && depth === 0) { parts.push({ text: text.slice(start, index), start, end: index }); start = index + 1; }
    index++;
  }
  parts.push({ text: text.slice(start), start, end: text.length });
  return parts;
}
const stripComments = text => text.replace(/\/\*[\s\S]*?\*\//g, ' ');
const norm = text => stripComments(text).replace(/\s+/g, ' ').trim();

function parse(css) {
  const rules = []; let order = 0;
  (function walk(start, end, context) {
    let index = start;
    while (index < end) {
      const ch = css[index];
      if (/\s/.test(ch)) { index++; continue; }
      if (ch === '/' && css[index + 1] === '*') { index = skipComment(css, index); continue; }
      let cursor = index, open = -1;
      while (cursor < end) {
        const c = css[cursor];
        if (c === '"' || c === "'") { cursor = skipString(css, cursor); continue; }
        if (c === '/' && css[cursor + 1] === '*') { cursor = skipComment(css, cursor); continue; }
        if (c === '{') { open = cursor; break; }
        if (c === ';' && css[index] === '@') break;
        cursor++;
      }
      if (open < 0) { index = cursor + 1; continue; }
      const prelude = norm(css.slice(index, open));
      const close = blockEnd(css, open);
      if (prelude.startsWith('@media') || prelude.startsWith('@supports')) walk(open + 1, close, [...context, prelude]);
      else if (!prelude.startsWith('@')) {
        const declarations = [];
        for (const part of splitTop(css.slice(open + 1, close), ';')) {
          const text = stripComments(part.text), colon = text.indexOf(':');
          if (colon < 0 || !text.trim()) continue;
          const name = text.slice(0, colon).trim(), value = text.slice(colon + 1).trim();
          declarations.push({ name: name.startsWith('--') ? name : name.toLowerCase(), value, important: /!\s*important\s*$/i.test(value),
            start: open + 1 + part.start, end: open + 1 + part.end });
        }
        rules.push({ order: order++, context, selectors: splitTop(prelude, ',').map(part => norm(part.text)).filter(Boolean), declarations, open, close, prelude });
      }
      index = close + 1;
    }
  })(0, css.length, []);
  return rules;
}

function analyze(css) {
  const rules = parse(css);
  const isPrefix = (shorter, longer) => shorter.length <= longer.length && shorter.every((item, index) => item === longer[index]);
  const dead = [];
  for (const rule of rules) for (const declaration of rule.declarations) {
    const overridden = rule.selectors.every(selector => rules.some(later => later.order > rule.order && isPrefix(later.context, rule.context) &&
      later.selectors.includes(selector) && later.declarations.some(other => other.name === declaration.name &&
        (!declaration.important || other.important) && !RISKY.test(other.value))));
    if (overridden) dead.push({ rule, declaration });
  }
  return { rules, dead };
}

function removeDead(css, dead) {
  const byRule = new Map();
  for (const item of dead) { if (!byRule.has(item.rule)) byRule.set(item.rule, []); byRule.get(item.rule).push(item.declaration); }
  const edits = [];
  for (const [rule, list] of byRule) {
    if (list.length === rule.declarations.length) {
      const lineStart = css.lastIndexOf('\n', rule.open) + 1;
      const ownLine = norm(css.slice(lineStart, rule.open)) === rule.prelude;
      const start = ownLine ? lineStart : rule.open - css.slice(0, rule.open).length + css.slice(0, rule.open).trimEnd().length;
      let end = rule.close + 1; if (ownLine && css[end] === '\n') end++;
      edits.push([start, end]);
      continue;
    }
    for (const declaration of list) {
      let start = declaration.start; while (start > 0 && (css[start - 1] === ' ' || css[start - 1] === '\t')) start--;
      let end = declaration.end; if (css[end] === ';') end++;
      edits.push([start, end]);
    }
  }
  edits.sort((a, b) => b[0] - a[0]);
  for (let index = 1; index < edits.length; index++) if (edits[index][1] > edits[index - 1][0]) throw new Error('overlapping edits');
  let next = css;
  for (const [start, end] of edits) next = next.slice(0, start) + next.slice(end);
  return next.replace(/\{\s*;/g, '{').replace(/[ \t]+\n/g, '\n');
}

function deadDeclarations(text) {
  const css = text.split('\r\n').join('\n');
  const line = position => css.slice(0, position).split('\n').length;
  return analyze(css).dead.map(({ rule, declaration }) => ({ line: line(declaration.start), selector: rule.prelude, property: declaration.name }));
}

if (require.main === module) {
  const args = process.argv.slice(2), apply = args.includes('--apply');
  const file = args.find(arg => arg !== '--apply') || path.join(__dirname, '..', 'src', 'styles.css');
  const raw = fs.readFileSync(file, 'utf8'), crlf = raw.includes('\r\n'), css = raw.split('\r\n').join('\n');
  const { rules, dead } = analyze(css);
  console.log(JSON.stringify({ rules: rules.length, deadDeclarations: dead.length }));
  for (const item of deadDeclarations(raw).slice(0, 40)) console.log('  L' + item.line + ' ' + item.selector.slice(0, 60) + ' { ' + item.property + ' }');
  if (apply && dead.length) {
    const next = removeDead(css, dead);
    fs.writeFileSync(file, crlf ? next.split('\n').join('\r\n') : next);
    console.log('removed', dead.length, 'declarations');
  }
}

module.exports = { deadDeclarations };
