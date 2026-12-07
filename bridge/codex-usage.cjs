'use strict';

const object = value => value && typeof value === 'object' && !Array.isArray(value);
const label = (value, fallback) => typeof value === 'string' && value.trim() && value.length <= 160 && !/[\u0000-\u001f\u007f@]/.test(value) ? value.trim() : fallback;
function credits(value) {
  if (!object(value)) return null;
  const result = {};
  if (typeof value.hasCredits === 'boolean') result.hasCredits = value.hasCredits;
  if (typeof value.unlimited === 'boolean') result.unlimited = value.unlimited;
  if ((typeof value.balance === 'string' || typeof value.balance === 'number') && /^-?\d+(?:\.\d+)?$/.test(String(value.balance)) && String(value.balance).length <= 64) result.balance = String(value.balance);
  return Object.keys(result).length ? result : null;
}
function windowLabel(duration, slot) {
  if (duration === 10080) return '每周额度';
  if (duration && duration % 1440 === 0) return duration / 1440 + ' 天额度';
  if (duration && duration % 60 === 0) return duration / 60 + ' 小时额度';
  if (duration) return duration + ' 分钟额度';
  return slot === 'primary' ? '主要额度' : '次要额度';
}

function normalizeCodexUsage(value, checkedAt = Date.now()) {
  const base = { available: false, source: 'codex-account', checkedAt, windows: [] };
  if (!object(value)) return { ...base, errorCode: 'CODEX_USAGE_UNAVAILABLE' };
  const grouped = object(value.rateLimitsByLimitId) ? Object.entries(value.rateLimitsByLimitId).filter(([key, bucket]) => /^[A-Za-z0-9._:-]{1,120}$/.test(key) && object(bucket)) : [];
  const legacy = object(value.rateLimits) ? value.rateLimits : null;
  const buckets = grouped.length ? grouped : legacy ? [[label(legacy.limitId, 'codex'), legacy]] : [];
  const windows = [];
  for (const [key, bucket] of buckets.slice(0, 128)) {
    const limitId = label(bucket.limitId, key), groupLabel = label(bucket.limitName, limitId === 'codex' ? 'Codex' : limitId);
    for (const slot of ['primary', 'secondary']) {
      if (!Object.hasOwn(bucket, slot)) continue;
      const window = object(bucket[slot]) ? bucket[slot] : null;
      const usedPercent = typeof window?.usedPercent === 'number' && Number.isFinite(window.usedPercent) && window.usedPercent >= 0 ? window.usedPercent : null;
      const windowDurationMins = Number.isSafeInteger(window?.windowDurationMins) && window.windowDurationMins > 0 ? window.windowDurationMins : null;
      const resetsAt = Number.isSafeInteger(window?.resetsAt) && window.resetsAt > 0 && Number.isSafeInteger(window.resetsAt * 1000) && window.resetsAt * 1000 <= 8640000000000000 ? window.resetsAt * 1000 : null;
      windows.push({ id: key + ':' + slot, limitId, groupLabel, label: windowLabel(windowDurationMins, slot),
        usedPercent, remainingPercent: usedPercent === null ? null : Math.max(0, Math.min(100, 100 - usedPercent)), windowDurationMins, resetsAt });
    }
  }
  const creditCandidates = [credits(value.credits), ...buckets.map(([, bucket]) => credits(bucket.credits))].filter(Boolean);
  const sameCredits = creditCandidates.length && creditCandidates.every(item => JSON.stringify(item) === JSON.stringify(creditCandidates[0]));
  return { ...base, available: buckets.length > 0 || creditCandidates.length > 0, windows,
    ...(sameCredits ? { credits: creditCandidates[0] } : {}), ...(buckets.length > 128 ? { truncated: true } : {}),
    ...(!buckets.length && !creditCandidates.length ? { errorCode: 'CODEX_USAGE_UNAVAILABLE' } : {}) };
}

module.exports = Object.freeze({ normalizeCodexUsage });
