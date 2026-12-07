'use strict';

// Matched against the observed local Claude /usage layout. Unknown layouts are
// left unconfirmed. Percentages are read only from their named usage sections;
// reset labels remain the original text, without guessing a timestamp.
function isUsagePanel(screen) {
  if (!screen || typeof screen.text !== 'string' || !screen.cursor) return false;
  const lines = screen.text.split('\n');
  const header = lines.findIndex(line => /^\s*Settings\s+Status\s+Config\s+Usage\s+Stats\s*$/.test(line));
  if (header < 0 || screen.cursor.y !== header || !Number.isInteger(screen.cursor.x)) return false;
  const start = lines[header].indexOf('Usage');
  if (screen.cursor.x < start || screen.cursor.x >= start + 5) return false;
  const body = lines.slice(header + 1);
  const footer = body.some(line => /^\s*(?:r to retry\s*·\s*)?Esc to cancel\s*$/.test(line));
  // Newer Claude versions prepend a session cost/duration overview and make
  // Usage scrollable. In a short terminal the Escape footer is below the
  // viewport. Require that exact focused tab plus its observed overview and
  // named quota sections; a stray transcript heading is not enough.
  const overview = body.some(line => /^\s*Session\s*$/.test(line)) &&
    body.some(line => /^\s*Total cost:\s+\$\d+(?:\.\d+)?\s*$/.test(line)) &&
    body.some(line => /^\s*Total duration \(API\):\s+\S.*$/.test(line)) &&
    body.some(line => /^\s*Current session\s*$/.test(line)) &&
    body.some(line => /^\s*Current week \(all models\)\s*$/.test(line));
  return footer || overview;
}

function parseUsagePanel(screen) {
  if (!isUsagePanel(screen)) return null;
  const lines = screen.text.split('\n');
  const header = screen.cursor.y;
  // Claude retains its previous percentages when refreshing fails. A visible
  // error or retry footer invalidates those cached figures; never present them
  // as current values or manufacture a zero in their place.
  if (lines.some((line, index) => index > header && (/^\s*Could not refresh usage data\s*$/.test(line) ||
      /^\s*r to retry\s*·\s*Esc to cancel\s*$/.test(line)))) return null;
  const section = heading => {
    const index = lines.findIndex((line, row) => row > header && line.trim() === heading);
    if (index < 0) return null;
    const percent = /(?:^|\s)(\d+(?:\.\d+)?)%\s+used\s*$/.exec(lines[index + 1] || '');
    const reset = /^\s*Resets\s+(.+?)\s*$/.exec(lines[index + 2] || '');
    if (!percent || !reset) return null;
    const usedPercent = Number(percent[1]);
    if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100 || reset[1].length > 160) return null;
    return { usedPercent, remainingPercent: Math.round((100 - usedPercent) * 100) / 100, resetText: reset[1] };
  };
  const session = section('Current session'), week = section('Current week (all models)');
  return session && week ? { session, week } : null;
}

function usagePanelError(screen) {
  if (!isUsagePanel(screen)) return null;
  return screen.text.split('\n').some((line, index) => index > screen.cursor.y && /^\s*Could not refresh usage data\s*$/.test(line))
    ? 'Could not refresh usage data' : null;
}

// This recognizes returning from a modal to the editor. It is never evidence
// of an empty draft and must not be used to authorize text injection.
function isObservedEditorFrame(screen) {
  if (!screen || screen.clipped === true || typeof screen.text !== 'string' || screen.cursor?.x !== 2 || !Number.isInteger(screen.cursor?.y)) return false;
  const lines = screen.text.split('\n'), y = screen.cursor.y;
  if (y < 1 || y + 1 >= lines.length || !/^[>❯›][ \u00a0].+$/u.test(lines[y]) || /[\p{Cc}\p{Cf}]/u.test(lines[y]) || !/[\p{L}\p{N}\p{P}\p{S}]/u.test(lines[y].slice(2))) return false;
  return [lines[y - 1], lines[y + 1]].every(line => /^[─━]{8,}$/.test(line.trim()) && line.trim().length >= lines[y].length);
}

module.exports = { parseUsagePanel, isUsagePanel, usagePanelError, isObservedEditorFrame };
