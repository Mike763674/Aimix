'use strict';

// Tells the phone when a nearly used-up quota window resets. It only reacts to
// usage the user already read: no polling and no extra account request. A read
// that shows 10 % or less left schedules one local timer for that reset.
const fs = require('node:fs/promises');
const path = require('node:path');
const { readPrivateJsonSnapshot, assertPrivateDirectory, replacePrivateJson } = require('./private-config.cjs');
const { isInstalledWorkspace, isPalProfileId } = require('./claude-profile.cjs');

const PROFILES = new Set(['codex', 'pal-cli-lab', 'claude-xx', 'claude-line02']);
const LOW_PERCENT = 10;
const MAX_REMINDERS = 16;
const MAX_ANNOUNCED = 64;
const MAX_AHEAD_MS = 8 * 24 * 60 * 60 * 1000;
// A reset passed while the bridge was down is still announced within this.
const LATE_MS = 12 * 60 * 60 * 1000;
// Windows of one account resetting together produce one notification.
const SAME_RESET_MS = 60 * 1000;
// A delivery that could not be saved (a transient Windows file lock) is retried.
const RETRY_MS = 60 * 1000;

const resetTime = window => typeof window?.resetsAt === 'number' ? window.resetsAt : typeof window?.resetAt === 'string' ? Date.parse(window.resetAt) : NaN;
const valid = item => item && PROFILES.has(item.profileId) && typeof item.windowId === 'string' && item.windowId.length <= 160 &&
  Number.isSafeInteger(item.resetAt) && item.resetAt > 0;
const validAnnouncement = item => item && PROFILES.has(item.profileId) && Number.isSafeInteger(item.resetAt) && item.resetAt > 0;

class QuotaReminders {
  constructor({ projectRoot, notifications, now = Date.now, retirePal = isInstalledWorkspace(projectRoot) }) {
    this.projectRoot = projectRoot; this.notifications = notifications; this.now = now;
    this.retirePal = retirePal;
    this.reminders = []; this.announced = []; this.timer = null; this.chain = Promise.resolve(); this.closed = false;
  }
  queue(task) {
    const run = this.chain.then(() => this.closed ? undefined : task());
    this.chain = run.catch(() => {});
    return run;
  }
  async file() {
    const root = await assertPrivateDirectory(this.projectRoot);
    await fs.mkdir(path.join(root, 'alerts'), { recursive: true });
    return path.join(await assertPrivateDirectory(this.projectRoot, 'alerts'), 'quota-reminders.json');
  }
  start() {
    return this.queue(async () => {
      const saved = await readPrivateJsonSnapshot(this.projectRoot, 'alerts/quota-reminders.json', { optional: true }).catch(() => null);
      const listed = Array.isArray(saved?.value?.reminders) ? saved.value.reminders.filter(item => valid(item) && !(this.retirePal && isPalProfileId(item.profileId))) : [];
      this.reminders = listed.slice(0, MAX_REMINDERS).map(item => ({ profileId: item.profileId, windowId: item.windowId, resetAt: item.resetAt }));
      this.announced = (Array.isArray(saved?.value?.announced) ? saved.value.announced : []).filter(validAnnouncement)
        .filter(item => !(this.retirePal && isPalProfileId(item.profileId)))
        .filter(item => item.resetAt >= this.now() - LATE_MS - SAME_RESET_MS && item.resetAt <= this.now() + SAME_RESET_MS)
        .slice(-MAX_ANNOUNCED).map(item => ({ profileId: item.profileId, resetAt: item.resetAt }));
      await this.deliver();
    });
  }
  // Callers feed usage reads in passing and never wait for the reminder. A
  // failed save leaves the previous reminders in place and is never an
  // unhandled rejection that could stop the bridge.
  observe(profileId, usage) {
    if (!PROFILES.has(profileId) || (this.retirePal && isPalProfileId(profileId)) || usage?.available !== true || !Array.isArray(usage.windows)) return Promise.resolve();
    return this.queue(async () => {
      const now = this.now(); let added = false;
      let next = [...this.reminders];
      for (const window of usage.windows.slice(0, 32)) {
        const resetAt = resetTime(window), windowId = String(window?.id ?? '').slice(0, 160);
        if (!windowId || typeof window.remainingPercent !== 'number' || window.remainingPercent > LOW_PERCENT ||
            !Number.isSafeInteger(resetAt) || resetAt <= now || resetAt - now > MAX_AHEAD_MS) continue;
        if (next.some(item => item.profileId === profileId && item.windowId === windowId && item.resetAt === resetAt)) continue;
        // A newer reset time for the same window replaces its older reminder.
        next = next.filter(item => item.profileId !== profileId || item.windowId !== windowId);
        next.push({ profileId, windowId, resetAt }); added = true;
      }
      if (!added) return;
      next = next.sort((left, right) => left.resetAt - right.resetAt).slice(0, MAX_REMINDERS);
      await this.save({ reminders: next });
      this.reminders = next;
      this.schedule();
    }).catch(() => {});
  }
  async save({ reminders = this.reminders, announced = this.announced } = {}) {
    await replacePrivateJson(this.projectRoot, await this.file(), { version: 1, reminders, announced });
  }
  schedule() {
    clearTimeout(this.timer); this.timer = null;
    if (this.closed || !this.reminders.length) return;
    const next = Math.min(...this.reminders.map(item => item.resetAt));
    // A delivery whose save fails keeps its reminders; the next schedule retries it.
    this.timer = setTimeout(() => { this.timer = null; void this.queue(() => this.deliver()).catch(() => { this.retryLater(); }); }, Math.max(0, Math.min(next - this.now(), 2147483647)));
    this.timer.unref?.();
  }
  retryLater() {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.schedule(); }, RETRY_MS);
    this.timer.unref?.();
  }
  async deliver() {
    const now = this.now();
    const due = this.reminders.filter(item => item.resetAt <= now);
    if (due.length) {
      const reminders = this.reminders.filter(item => item.resetAt > now);
      const announced = this.announced.filter(item => item.resetAt >= now - LATE_MS - SAME_RESET_MS);
      const notifications = [];
      for (const item of due.sort((left, right) => left.resetAt - right.resetAt)) {
        if (now - item.resetAt > LATE_MS || announced.some(other => other.profileId === item.profileId && Math.abs(item.resetAt - other.resetAt) <= SAME_RESET_MS)) continue;
        announced.push({ profileId: item.profileId, resetAt: item.resetAt }); notifications.push(item);
      }
      const retained = announced.sort((left, right) => left.resetAt - right.resetAt).slice(-MAX_ANNOUNCED);
      // Keep the reset anchor as well as the remaining timers, before notifying.
      // A nearby reset in another delivery or after a reload stays deduplicated.
      await this.save({ reminders, announced: retained });
      this.reminders = reminders; this.announced = retained;
      for (const item of notifications) this.notifications.alert('quota-reset', item.profileId);
    }
    this.schedule();
  }
  async close() { this.closed = true; clearTimeout(this.timer); this.timer = null; await this.chain; }
}

module.exports = { QuotaReminders, LOW_PERCENT };
