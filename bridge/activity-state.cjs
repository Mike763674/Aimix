'use strict';

// Merge public activity projections, including bounded CLI text. Hidden reasoning
// is always replaced with status-only metadata below.
function createActivityState(sourceId) {
  const states = new Map();
  function combine(listA, listB, key) {
    const values = new Map();
    for (const value of [...(listA || []), ...(listB || [])]) {
      if (!value || typeof value !== 'object') continue;
      const id = key(value);
      if (id) values.set(id, { ...(values.get(id) || {}), ...value });
    }
    return [...values.values()];
  }
  return {
    merge(candidate) {
      const id = sourceId + ':' + candidate.activityId;
      const previous = states.get(id);
      const generic = candidate.kind === 'tool' && !candidate.details?.tool && previous && previous.kind !== 'tool';
      const details = { ...(previous?.details || {}), ...(candidate.details || {}) };
      const files = combine(previous?.details?.files, candidate.details?.files, (item) => item.path + ':' + item.operation);
      const authoritativeAgents = (candidate.details?.agents || []).filter((item) => item.id && item.name && item.id !== item.name);
      const previousAgents = (previous?.details?.agents || []).filter((old) => !authoritativeAgents.some((current) => {
        const provisionalName = old.name || old.id;
        return old.id === current.name || old.name === current.name ||
          (typeof provisionalName === 'string' && !provisionalName.includes('/') && current.name.endsWith('/' + provisionalName));
      }));
      const agents = combine(previousAgents, candidate.details?.agents, (item) => item.id);
      if (files.length) details.files = files;
      if (agents.length) details.agents = agents;
      const kind = generic ? previous.kind : candidate.kind;
      const title = generic || (previous?.kind === 'subagent' && previous.details?.tool && candidate.title === '子代理活动') ? previous.title : candidate.title;
      // A tool returning from spawn/send is not evidence that its agent finished.
      const status = generic && previous.kind === 'subagent' ? previous.status : candidate.status;
      const summary = generic ? previous.summary : candidate.summary;
      const value = { id, kind, title, status, summary, details };
      const duration = candidate.durationMs ?? previous?.durationMs;
      if (Number.isFinite(duration) && duration >= 0) value.durationMs = duration;
      if (kind === 'thinking') {
        value.title = '思考';
        value.summary = status === 'completed' ? '思考完成' : status === 'started' || status === 'running' ? '正在思考' : '思考状态更新';
        value.details = {};
      }
      states.set(id, value);
      if (states.size > 10000) states.delete(states.keys().next().value);
      return value;
    },
    clear() { states.clear(); }
  };
}
module.exports = { createActivityState };
