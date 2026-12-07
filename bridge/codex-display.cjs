'use strict';

// Presentation only. Original transcript files are never modified. Restrict
// cleanup to recognized leading wrappers; ordinary prose and literal examples
// must not undergo a global tag/HTML replacement.
const CONTEXT_TAGS = new Set([
  'environment_context',
  'external_codex_apps_open_page',
  'in-app-browser-context'
]);
const REPLY_TAG = 'send_user_message_question_reply';

function tagAt(text, start) {
  const match = /^<(\/?)([A-Za-z][A-Za-z0-9_-]*)(?=[\s/>])/.exec(text.slice(start));
  if (!match) return null;
  const closing = match[1] === '/';
  let cursor = start + match[0].length;
  while (cursor < text.length) {
    const whitespace = /^\s*/.exec(text.slice(cursor))[0];
    cursor += whitespace.length;
    if (text[cursor] === '>') return { name: match[2], closing, end: cursor + 1 };
    if (closing || !whitespace.length) return null;
    // Quoted values may contain '>'; malformed attributes or self-closing
    // wrappers fail closed rather than consuming later user text.
    const attribute = /^[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:"[^"<]*"|'[^'<]*'|[^\s"'=<>`/]+))?/.exec(text.slice(cursor));
    if (!attribute) return null;
    cursor += attribute[0].length;
  }
  return null;
}

function leadingContextEnd(text) {
  const opening = tagAt(text, 0);
  if (!opening || opening.closing || !CONTEXT_TAGS.has(opening.name)) return null;
  let cursor = opening.end;
  while (cursor < text.length) {
    const next = text.indexOf('<', cursor);
    if (next < 0) return null;
    if (text.startsWith('<!--', next)) {
      const commentEnd = text.indexOf('-->', next + 4);
      if (commentEnd < 0) return null;
      cursor = commentEnd + 3;
      continue;
    }
    const name = /^<\/?([A-Za-z][A-Za-z0-9_-]*)(?=[\s/>])/.exec(text.slice(next))?.[1];
    if (CONTEXT_TAGS.has(name)) {
      const token = tagAt(text, next);
      if (!token || !token.closing || token.name !== opening.name) return null;
      // A request marker inside an unclosed context is ambiguous/malformed.
      // Keep it, including the user's request, instead of swallowing the text.
      if (/^\s*## My request:/m.test(text.slice(opening.end, next))) return null;
      return token.end;
    }
    cursor = next + 1;
  }
  return null;
}

function readableQuestionReply(text) {
  const trimmed = text.trim();
  const opening = `<${REPLY_TAG}>`;
  const closing = `</${REPLY_TAG}>`;
  if (!trimmed.startsWith(opening) || !trimmed.endsWith(closing)) return text;
  let answers;
  try {
    answers = JSON.parse(trimmed.slice(opening.length, -closing.length));
  } catch {
    return text;
  }
  if (!Array.isArray(answers) || !answers.length || answers.some(item =>
    !item || typeof item !== 'object' || Array.isArray(item) ||
    typeof item.question !== 'string' || typeof item.answer !== 'string')) return text;
  return answers.map(item => `问题：${item.question}\n回答：${item.answer}`).join('\n\n');
}

function normalizeCodexUserText(text) {
  if (typeof text !== 'string') return text;
  let remainder = text;
  let removedContext = false;
  let mayStripRequestMarker = false;
  while (true) {
    const candidate = remainder.trimStart();
    const end = leadingContextEnd(candidate);
    if (end !== null) {
      removedContext = true;
      mayStripRequestMarker = true;
      remainder = candidate.slice(end);
      continue;
    }
    if (mayStripRequestMarker && /^## My request:(?=\s|$)/.test(candidate)) {
      remainder = candidate.slice('## My request:'.length);
      mayStripRequestMarker = false;
      continue;
    }
    break;
  }
  if (removedContext) {
    remainder = remainder.trimStart();
    if (!remainder.trim()) return null;
  }
  return readableQuestionReply(remainder);
}

module.exports = Object.freeze({ normalizeCodexUserText });
