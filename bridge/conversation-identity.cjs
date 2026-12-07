'use strict';

// A public conversation identity is only an opaque UUID. Never derive it from
// a file path, process ID, account directory or any credential-bearing value.
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function publicConversationId(value) {
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null;
}
module.exports = { publicConversationId };
