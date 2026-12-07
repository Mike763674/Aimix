(function (root, factory) {
  'use strict';
  const renderer = factory();
  if (typeof module === 'object' && module.exports) module.exports = renderer;
  root.AImixMessageRenderer = renderer;
})(globalThis, function () {
  'use strict';

  function node(document, tag, text) {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function safeHref(destination) {
    if (!/^https?:\/\//i.test(destination) || /[\s\\\u0000-\u001f\u007f]/.test(destination)) return null;
    try {
      const url = new URL(destination);
      return ['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password ? url.href : null;
    } catch { return null; }
  }

  function linkAt(text, offset) {
    const image = text[offset] === '!';
    const start = offset + (image ? 1 : 0);
    if (text[start] !== '[') return null;
    let index = start + 1;
    let depth = 1;
    for (; index < text.length; index++) {
      if (text[index] === '\\') { index++; continue; }
      if (text[index] === '[') depth++;
      if (text[index] === ']' && --depth === 0) break;
      if (depth > 8 || text[index] === '\n') return null;
    }
    if (text[index] !== ']' || text[index + 1] !== '(') return null;
    const label = text.slice(start + 1, index);
    const destinationStart = index + 2;
    depth = 1;
    index = destinationStart;
    for (; index < text.length; index++) {
      if (text[index] === '\\') { index++; continue; }
      if (text[index] === '(') depth++;
      if (text[index] === ')' && --depth === 0) break;
      if (depth > 8 || text[index] === '\n') return null;
    }
    if (depth !== 0) return null;
    const inside = text.slice(destinationStart, index).trim();
    const match = inside.match(/^(?:<([^>]*)>|(\S+?))(?:\s+["'][\s\S]*["'])?$/);
    const destination = match ? (match[1] ?? match[2]).replace(/\\([()\\])/g, '$1') : inside;
    return { image, label, destination, end: index + 1 };
  }

  // Whether the character at index is escaped: an odd run of backslashes
  // before it. An even run is literal backslashes, as at the end of a path.
  function escapedAt(text, index) {
    let count = 0;
    for (let at = index - 1; at >= 0 && text[at] === '\\'; at--) count++;
    return count % 2 === 1;
  }

  function closingRun(text, marker, from) {
    let index = text.indexOf(marker, from);
    while (index !== -1) {
      if (!escapedAt(text, index) && text[index - 1] !== marker[0] && text[index + marker.length] !== marker[0]) return index;
      index = text.indexOf(marker, index + marker.length);
    }
    return -1;
  }

  function inline(parent, text, document, depth = 0, allowLinks = true) {
    if (depth > 8) { parent.append(document.createTextNode(text)); return; }
    let buffer = '';
    const flush = () => {
      if (buffer) parent.append(document.createTextNode(buffer));
      buffer = '';
    };
    for (let index = 0; index < text.length;) {
      if (text[index] === '\\' && /[\\`*_[\]{}()#+.!|>~-]/.test(text[index + 1] || '')) {
        buffer += text[index + 1]; index += 2; continue;
      }
      if (text[index] === '`') {
        const marker = text.slice(index).match(/^`+/)[0];
        const end = closingRun(text, marker, index + marker.length);
        if (end !== -1) {
          flush();
          parent.append(node(document, 'code', text.slice(index + marker.length, end).replace(/\n/g, ' ')));
          index = end + marker.length;
          continue;
        }
        // Keep an unmatched run as one literal token rather than rescanning
        // its progressively shorter suffixes.
        buffer += marker;
        index += marker.length;
        continue;
      }
      if (text[index] === '[' || (text[index] === '!' && text[index + 1] === '[')) {
        const link = linkAt(text, index);
        if (link) {
          flush();
          if (link.image) parent.append(document.createTextNode(link.label || '[图片]'));
          else {
            const href = allowLinks ? safeHref(link.destination) : null;
            if (href) {
              const anchor = node(document, 'a');
              anchor.setAttribute('href', href);
              anchor.setAttribute('target', '_blank');
              anchor.setAttribute('rel', 'noopener noreferrer');
              inline(anchor, link.label, document, depth + 1, false);
              parent.append(anchor);
            } else parent.append(document.createTextNode(link.label + ' (' + link.destination + ')'));
          }
          index = link.end;
          continue;
        }
      }
      const marker = text.slice(index, index + 2);
      if (marker === '**' || marker === '__') {
        const end = closingRun(text, marker, index + 2);
        if (end > index + 2) {
          flush();
          const strong = node(document, 'strong');
          inline(strong, text.slice(index + 2, end), document, depth + 1, allowLinks);
          parent.append(strong);
          index = end + 2;
          continue;
        }
      }
      buffer += text[index++];
    }
    flush();
  }

  function cells(line) {
    let source = line.trim();
    if (source.startsWith('|')) source = source.slice(1);
    if (source.endsWith('|') && !escapedAt(source, source.length - 1)) source = source.slice(0, -1);
    const result = [];
    let cell = '';
    let ticks = 0;
    for (let index = 0; index < source.length; index++) {
      const character = source[index];
      if (character === '\\' && index + 1 < source.length) { cell += character + source[++index]; continue; }
      if (character === '`') {
        const run = source.slice(index).match(/^`+/)[0];
        if (!ticks) ticks = run.length;
        else if (ticks === run.length) ticks = 0;
        cell += run;
        index += run.length - 1;
      } else if (character === '|' && !ticks) { result.push(cell.trim()); cell = ''; }
      else cell += character;
    }
    result.push(cell.trim());
    return result;
  }

  const fenceStart = (line) => line.match(/^ {0,3}(`{3,}|~{3,})\s*(.*)$/);
  const heading = (line) => line.match(/^ {0,3}(#{1,6})\s+(.+)$/);
  const listItem = (line) => line.match(/^ {0,3}([-+*]|\d{1,9}[.)])\s+(.+)$/);
  const quoteLine = (line) => /^ {0,3}>/.test(line);
  function tableHeader(lines, index) {
    if (!lines[index]?.includes('|') || index + 1 >= lines.length) return null;
    const columns = cells(lines[index]);
    const separators = cells(lines[index + 1]);
    if (columns.length !== separators.length || !separators.every((value) => /^:?-{3,}:?$/.test(value))) return null;
    return { columns, separators };
  }

  function blocks(parent, lines, document, depth = 0) {
    if (depth > 8) { parent.append(node(document, 'p', lines.join('\n'))); return; }
    for (let index = 0; index < lines.length;) {
      if (!lines[index].trim()) { index++; continue; }
      const fence = fenceStart(lines[index]);
      if (fence) {
        const marker = fence[1][0];
        const length = fence[1].length;
        const content = [];
        index++;
        while (index < lines.length) {
          const ending = lines[index].match(/^ {0,3}(`+|~+)\s*$/);
          if (ending && ending[1][0] === marker && ending[1].length >= length) { index++; break; }
          content.push(lines[index++]);
        }
        const pre = node(document, 'pre');
        pre.className = 'rich-code';
        const code = node(document, 'code', content.join('\n'));
        if (/^[\w.+-]{1,32}$/.test(fence[2])) code.setAttribute('data-language', fence[2]);
        pre.append(code);
        parent.append(pre);
        continue;
      }
      const title = heading(lines[index]);
      if (title) {
        const element = node(document, 'h' + title[1].length);
        inline(element, title[2].replace(/\s+#+\s*$/, '').trim(), document);
        parent.append(element);
        index++;
        continue;
      }
      if (quoteLine(lines[index])) {
        const quoted = [];
        while (index < lines.length && quoteLine(lines[index])) quoted.push(lines[index++].replace(/^ {0,3}> ?/, ''));
        const quote = node(document, 'blockquote');
        blocks(quote, quoted, document, depth + 1);
        parent.append(quote);
        continue;
      }
      const table = tableHeader(lines, index);
      if (table) {
        const wrap = node(document, 'div');
        wrap.className = 'rich-table-scroll';
        wrap.setAttribute('tabindex', '0');
        wrap.setAttribute('role', 'region');
        wrap.setAttribute('aria-label', '表格，可横向滚动');
        const element = node(document, 'table');
        const head = node(document, 'thead');
        const row = node(document, 'tr');
        for (const value of table.columns) { const cell = node(document, 'th'); cell.setAttribute('scope', 'col'); inline(cell, value, document); row.append(cell); }
        head.append(row);
        element.append(head);
        const body = node(document, 'tbody');
        index += 2;
        while (index < lines.length && lines[index].trim() && lines[index].includes('|') && !fenceStart(lines[index]) && !heading(lines[index]) && !listItem(lines[index]) && !quoteLine(lines[index])) {
          const values = cells(lines[index++]);
          const row = node(document, 'tr');
          for (let column = 0; column < table.columns.length; column++) { const cell = node(document, 'td'); inline(cell, values[column] || '', document); row.append(cell); }
          body.append(row);
        }
        element.append(body);
        wrap.append(element);
        parent.append(wrap);
        continue;
      }
      const item = listItem(lines[index]);
      if (item) {
        const ordered = /^\d/.test(item[1]);
        const list = node(document, ordered ? 'ol' : 'ul');
        if (ordered && parseInt(item[1], 10) !== 1) list.setAttribute('start', String(parseInt(item[1], 10)));
        while (index < lines.length) {
          const entry = listItem(lines[index]);
          if (!entry || /^\d/.test(entry[1]) !== ordered) break;
          const element = node(document, 'li');
          inline(element, entry[2], document);
          list.append(element);
          index++;
        }
        parent.append(list);
        continue;
      }
      const paragraph = [lines[index++]];
      while (index < lines.length && lines[index].trim() && !fenceStart(lines[index]) && !heading(lines[index]) && !listItem(lines[index]) && !quoteLine(lines[index]) && !tableHeader(lines, index)) paragraph.push(lines[index++]);
      const element = node(document, 'p');
      inline(element, paragraph.join('\n'), document);
      parent.append(element);
    }
  }

  function renderRichText(container, text) {
    const document = container?.ownerDocument || globalThis.document;
    if (!container || !document?.createElement || !document?.createTextNode) throw new TypeError('A DOM container is required.');
    const fragment = document.createDocumentFragment();
    blocks(fragment, String(text ?? '').replace(/\r\n?/g, '\n').split('\n'), document);
    container.replaceChildren(fragment);
    return container;
  }

  const copyControls = new WeakMap();
  function copySelectionState(document, window) {
    const active = document.activeElement, selection = window.getSelection?.();
    const ranges = [];
    try { for (let index = 0; index < (selection?.rangeCount || 0); index++) ranges.push(selection.getRangeAt(index).cloneRange()); } catch {}
    let editor = null;
    try { if (active && Number.isInteger(active.selectionStart)) editor = { value: active.value, start: active.selectionStart, end: active.selectionEnd, direction: active.selectionDirection, top: active.scrollTop, left: active.scrollLeft }; } catch {}
    const scroll = [], seen = new Set();
    for (const origin of [active, selection?.anchorNode?.parentElement, document.getElementById?.('conversation')]) {
      for (let current = origin; current; current = current.parentElement || current.parentNode) {
        if (seen.has(current)) continue; seen.add(current);
        if (typeof current.scrollTop === 'number') scroll.push({ node: current, top: current.scrollTop, left: current.scrollLeft });
      }
    }
    return { active, editor, selection, ranges, anchorNode: selection?.anchorNode, anchorOffset: selection?.anchorOffset, focusNode: selection?.focusNode, focusOffset: selection?.focusOffset,
      scroll, x: window.scrollX, y: window.scrollY };
  }
  function legacyCopy(document, window, text, valid) {
    if (typeof document.execCommand !== 'function' || !document.body || !valid()) return false;
    const saved = copySelectionState(document, window), field = document.createElement('textarea');
    field.value = text; field.readOnly = true; field.tabIndex = -1; field.setAttribute('aria-hidden', 'true');
    field.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;padding:0;border:0;opacity:0;pointer-events:none;font-size:16px;';
    document.body.append(field);
    let ownedFocus = false;
    try { field.focus({ preventScroll: true }); ownedFocus = document.activeElement === field; field.select(); return document.execCommand('copy') === true; }
    finally {
      const restore = valid() && ownedFocus && document.activeElement === field;
      field.remove();
      if (restore) {
        try {
          if (saved.active?.isConnected !== false) saved.active?.focus?.({ preventScroll: true });
          if (saved.selection) {
            saved.selection.removeAllRanges();
            if (saved.anchorNode?.isConnected !== false && saved.focusNode?.isConnected !== false && saved.anchorNode && saved.focusNode && typeof saved.selection.setBaseAndExtent === 'function') saved.selection.setBaseAndExtent(saved.anchorNode, saved.anchorOffset, saved.focusNode, saved.focusOffset);
            else for (const range of saved.ranges) if (range.startContainer?.isConnected !== false && range.endContainer?.isConnected !== false) saved.selection.addRange(range);
          }
        } catch { /* Detached reading nodes must not steal focus from a new view. */ }
        // Keep this separate: a stale document range must not prevent the
        // still-focused editor from recovering its own selection last.
        try { if (saved.editor && document.activeElement === saved.active && saved.active?.value === saved.editor.value) saved.active.setSelectionRange?.(saved.editor.start, saved.editor.end, saved.editor.direction); } catch {}
        for (const item of saved.scroll) if (item.node.isConnected !== false) { item.node.scrollTop = item.top; item.node.scrollLeft = item.left; }
        if (Number.isFinite(saved.x) && Number.isFinite(saved.y)) window.scrollTo?.(saved.x, saved.y);
      }
    }
  }
  function attachCopyControl(article, options = {}) {
    const existing = copyControls.get(article);
    if (existing) { existing.update(options); return existing; }
    const document = options.document || article?.ownerDocument || globalThis.document, window = options.window || document?.defaultView || globalThis.window || globalThis;
    if (!article || !document?.createElement) return null;
    const control = node(document, 'div'); control.className = 'message-copy-control';
    const button = node(document, 'button'); button.className = 'message-copy'; button.type = 'button';
    const icon = node(document, 'span'); icon.className = 'message-copy-icon'; icon.setAttribute('aria-hidden', 'true');
    const feedback = node(document, 'span'); feedback.className = 'message-copy-feedback sr-only'; feedback.setAttribute('role', 'status'); feedback.setAttribute('aria-live', 'polite');
    button.append(icon); control.append(button, feedback); article.append(control);
    let current = options, pending = null, serial = 0, timer = null, displayedText = '';
    const read = () => { const value = typeof current.getText === 'function' ? current.getText() : current.text; return typeof value === 'string' ? value : ''; };
    const active = () => { try { return article.isConnected !== false && (typeof current.isCurrent !== 'function' || current.isCurrent()); } catch { return false; } };
    const clearTimer = () => { if (timer !== null) { if (typeof window.clearTimeout === 'function') window.clearTimeout(timer); else globalThis.clearTimeout?.(timer); } timer = null; };
    function state(value, label = '') {
      button.dataset.copyState = value; button.setAttribute('aria-busy', String(value === 'copying'));
      button.setAttribute('aria-label', value === 'copied' ? '已复制完整消息' : value === 'error' ? '复制失败，点击重试' : '复制此消息原文');
      button.title = value === 'copied' ? '已复制' : value === 'error' ? '复制失败，可重试或长按正文复制' : '复制原文';
      feedback.textContent = label; button.disabled = Boolean(pending) || !read().trim();
    }
    const keepFocus = event => { if (event.button === undefined || event.button === 0) event.preventDefault(); };
    button.addEventListener('pointerdown', keepFocus); button.addEventListener('mousedown', keepFocus);
    button.addEventListener('click', async event => {
      event.preventDefault();
      if (pending || !active()) return;
      const text = read(); if (!text.trim()) return;
      clearTimer(); const job = { serial: ++serial, scope: current.scopeKey, text }; pending = job; state('copying');
      const valid = () => pending === job && serial === job.serial && current.scopeKey === job.scope && active();
      let copied = false;
      try {
        try { const clipboard = window.navigator?.clipboard; if (typeof clipboard?.writeText !== 'function') throw new Error('Clipboard API unavailable'); await clipboard.writeText(text); copied = true; }
        catch { if (valid()) copied = legacyCopy(document, window, text, valid); }
      } catch { copied = false; }
      if (!valid()) { if (pending === job) { pending = null; state('idle'); } return; }
      pending = null;
      const changed = read() !== text, message = copied ? changed ? '已复制点击时的内容，回答仍在更新。' : '已复制' : '复制失败，请重试或长按正文手动复制。';
      state(copied && !changed ? 'copied' : copied ? 'idle' : 'error', message); current.onFeedback?.(message, copied);
      const reset = () => { timer = null; if (serial === job.serial && current.scopeKey === job.scope && active() && !pending) state('idle'); };
      timer = typeof window.setTimeout === 'function' ? window.setTimeout(reset, 2000) : globalThis.setTimeout?.(reset, 2000) ?? null;
    });
    const controller = Object.freeze({ element: control, button, update(next) {
      const scopeChanged = current.scopeKey !== next.scopeKey;
      if (scopeChanged) { serial++; pending = null; clearTimer(); }
      current = next; const text = read(), empty = !text.trim(); control.hidden = empty; article.classList?.toggle('has-message-copy', !empty);
      if (scopeChanged || text !== displayedText && !pending || !button.dataset.copyState) { clearTimer(); state('idle'); } else button.disabled = Boolean(pending) || empty;
      displayedText = text;
    } });
    copyControls.set(article, controller); controller.update(options); return controller;
  }

  return Object.freeze({ renderRichText, attachCopyControl });
});
