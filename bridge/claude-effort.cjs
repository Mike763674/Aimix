'use strict';

const LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max', 'auto']);
const normalize = text => String(text || '').split('\n').map(line => line.trimEnd());

// Limit confirmation to the newly rendered part of a screen. Old command
// output already present before this request must never confirm a new write.
function changedLines(before, after) {
  const oldLines = normalize(before), lines = normalize(after);
  if (oldLines.join('\n') === lines.join('\n')) return [];
  let prefix = 0;
  while (prefix < oldLines.length && prefix < lines.length && oldLines[prefix] === lines[prefix]) prefix++;
  let overlap = 0;
  for (let size = Math.min(oldLines.length, lines.length); size > 0; size--) {
    if (oldLines.slice(-size).every((line, index) => line === lines[index])) { overlap = size; break; }
  }
  return lines.slice(Math.max(prefix, overlap));
}

function parseEffortResult(screen, level, beforeText) {
  if (!LEVELS.includes(level) || !screen || typeof screen.text !== 'string') return null;
  const lines = normalize(screen.text);
  const fresh = changedLines(beforeText, screen.text);
  if (!fresh.length) return null;
  const command = new RegExp('^\\s*[>❯›]\\s*/effort\\s+' + level + '\\s*$');
  const index = lines.findLastIndex(line => command.test(line));
  if (index < 0) return null;
  // Only Claude's local-command result immediately following its exact echo.
  const result = lines.slice(index + 1, index + 5).map(line => line.trim()).filter(Boolean);
  for (const line of result) {
    if (!fresh.some(value => value.trim() === line) ||
        lines.filter(value => value.trim() === line).length <= normalize(beforeText).filter(value => value.trim() === line).length) continue;
    const clean = line.replace(/^[⎿✓✔]\s*/, '');
    const match = /^(?:Set effort(?: level)? to|Effort(?: level)? (?:set to|is now|:))\s+(low|medium|high|xhigh|max|auto)\b(?:[ .(·—-].*)?$/i.exec(clean);
    if (match) return { confirmed: true, level: match[1].toLowerCase(), requestedLevel: level, limited: match[1].toLowerCase() !== level };
    if (level === 'auto' && /^(?:Reset effort(?: level)? to (?:auto|default)|Effort(?: level)? (?:reset|restored) to (?:auto|default))\b/i.test(clean)) {
      return { confirmed: true, level: 'auto', requestedLevel: level, limited: false };
    }
    if (/^(?:Invalid effort level|Unknown effort level|This model does not support effort|Effort .*not supported|Max effort .*not (?:available|supported)|The .* model does not support .* effort)\b/i.test(clean)) {
      return { confirmed: false, rejected: true, code: 'EFFORT_NOT_SUPPORTED', requestedLevel: level };
    }
  }
  return null;
}

function effortConfirmation(screen, level) {
  if (!LEVELS.includes(level) || !screen || screen.clipped || !screen.cursor) return null;
  const lines = normalize(screen.text), y = screen.cursor.y;
  if (!Number.isInteger(y) || !lines[y]) return null;
  const yes = new RegExp('^\\s*([>❯›])?\\s*1\\.\\s*Yes, switch to ' + level + '\\s*$');
  const no = /^\s*([>❯›])?\s*2\.\s*No, go back\s*$/;
  const yesRow = lines.findIndex(line => yes.test(line)), noRow = lines.findIndex(line => no.test(line));
  if (yesRow < 0 || noRow !== yesRow + 1 || !((y === yesRow && yes.exec(lines[y])[1]) || (y === noRow && no.exec(lines[y])[1]))) return null;
  const above = lines.slice(Math.max(0, yesRow - 10), yesRow).join(' ');
  if (!/Change effort level\?/.test(above) || !above.includes('Switching to ' + level + ' means the full history gets re-read')) return null;
  return { selected: y === yesRow ? 'yes' : 'no', level };
}

module.exports = { EFFORT_LEVELS: LEVELS, changedLines, parseEffortResult, effortConfirmation };
