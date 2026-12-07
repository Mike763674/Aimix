'use strict';

// Which dialogs act on one particular entry, so none of them follows the
// selection to another entry.
//
// A dialog bound to one entry (a window's usage or context panel, its effort,
// its projects, its project changes, closing that window) registers its own
// dismiss step when it is opened for that entry. When the workbench moves to
// another entry, every registration bound elsewhere is dismissed that way:
// the dialog is hidden, its target cleared and its in-flight requests
// invalidated by its own version counter or abort controller. Each dismiss
// step checks its own target first, so a registration whose dialog was
// already closed costs nothing. A step that returns false (an operation of
// that dialog is still running) keeps its registration for the next switch.
// Dialogs not bound to an entry (directory, system status, quota overview,
// device info...) never register.
(function (root) {
  function create() {
    const bound = new Map();
    function opened(id, { profileId, dismiss } = {}) {
      if (typeof id !== 'string' || !id || typeof profileId !== 'string' || !profileId || typeof dismiss !== 'function') {
        throw new TypeError('A bound dialog needs an id, the entry it acts on and its dismiss step.');
      }
      bound.set(id, { profileId, dismiss });
    }
    function leaveProfile(nextProfileId) {
      const dismissed = [];
      for (const [id, entry] of [...bound]) {
        if (entry.profileId === nextProfileId || bound.get(id) !== entry) continue;
        bound.delete(id);
        if (entry.dismiss() === false) { if (!bound.has(id)) bound.set(id, entry); continue; }
        dismissed.push(id);
      }
      return dismissed;
    }
    return Object.freeze({ opened, leaveProfile, boundTo: id => bound.get(id)?.profileId ?? null, boundIds: () => [...bound.keys()] });
  }
  const api = Object.freeze({ create });
  root.AImixDialogLifecycle = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
