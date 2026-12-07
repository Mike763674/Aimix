'use strict';

// Project only documented public string fields. Never stringify tool objects,
// message envelopes, binary blocks, reasoning blocks or account metadata.
const MAX_SCAN = 128 * 1024;
const HIDDEN = '[隐藏推理或认证元数据已省略]';
const SECRET = '[敏感内容已隐藏]';
const hiddenMetadata = /"(?:thinking|redacted_thinking|reasoning|encrypted_content|credentials)"\s*:|"(?:channel|phase)"\s*:\s*"analysis"|"type"\s*:\s*"(?:thinking|redacted_thinking|reasoning)"/i;
const secretName = '(?:[A-Za-z0-9_]*_)?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|password|passwd|client[_-]?secret|secret|authorization|cookie|set-cookie|private[_-]?key)';
const assignments = new RegExp('(?<![A-Za-z0-9_])((?:["\']?' + secretName + '["\']?)\\s*[:=]\\s*)(?:"(?:\\\\.|[^"\\\\])*(?:"|$)|\'(?:\\\\.|[^\'\\\\])*(?:\'|$)|[^\\s,;&}]+)', 'gi');
const querySecrets = new RegExp('([?&](?:' + secretName + '|key)=)[^&#\\s"\']*', 'gi');

function clean(value) {
  let text = value
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\|$)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '');
  if (hiddenMetadata.test(text)) return HIDDEN;
  text = text.replace(/<(thinking|analysis|reasoning|redacted_thinking)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, HIDDEN)
    .replace(/-----BEGIN(?: [A-Z]+)* PRIVATE KEY-----[\s\S]*?(?:-----END(?: [A-Z]+)* PRIVATE KEY-----|$)/g, SECRET)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 ' + SECRET)
    .replace(/\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b/g, SECRET)
    .replace(/\bAKIA[A-Z0-9]{16}\b/g, SECRET)
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1' + SECRET + '@')
    .replace(querySecrets, '$1' + SECRET)
    .replace(assignments, '$1' + SECRET);
  return text.trim();
}

function publicText(value, limit) {
  if (typeof value !== 'string' || !Number.isSafeInteger(limit) || limit < 1) return { text: '', truncated: false };
  const scanned = value.slice(0, MAX_SCAN);
  let text = clean(scanned), truncated = value.length > MAX_SCAN || text.length > limit;
  if (text.length > limit) {
    text = text.slice(0, Math.max(0, limit - 1));
    if (/[\ud800-\udbff]$/.test(text)) text = text.slice(0, -1);
    text += '…';
  }
  return { text, truncated };
}

function publicResult(content, limit = 6000) {
  if (typeof content === 'string') return publicText(content, limit);
  if (!Array.isArray(content)) return { text: '', truncated: false };
  const parts = []; let length = 0, truncated = false;
  for (let index = 0; index < Math.min(content.length, 256); index++) {
    const block = content[index];
    if (!block || typeof block !== 'object' || Array.isArray(block) || block.type !== 'text' || typeof block.text !== 'string') continue;
    const available = MAX_SCAN - length;
    if (available <= 0) { truncated = true; break; }
    parts.push(block.text.slice(0, available)); length += parts[parts.length - 1].length + 2;
    if (block.text.length > available) truncated = true;
  }
  const result = publicText(parts.join('\n\n'), limit);
  return { text: result.text, truncated: result.truncated || truncated || content.length > 256 };
}

module.exports = { publicText, publicResult };
