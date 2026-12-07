'use strict';
const { gzipSync, createGzip } = require('node:zlib');
const preferences = new WeakMap();
const TYPES = new Set(['application/json', 'text/html', 'text/css', 'text/javascript', 'application/javascript', 'image/svg+xml']);
const MIN_BYTES = 1024;

function acceptsGzip(header) {
  if (typeof header !== 'string' || header.length > 8192) return false;
  let explicit, wildcard;
  for (const item of header.split(',')) {
    const [name, ...parameters] = item.trim().toLowerCase().split(';').map(value => value.trim());
    if (name !== 'gzip' && name !== '*') continue;
    let quality = 1;
    for (const parameter of parameters) {
      if (parameters.length > 1 || !/^q=(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(parameter)) { quality = 0; break; }
      quality = Number(parameter.slice(2));
    }
    if (name === 'gzip') explicit = explicit === undefined ? quality : Math.min(explicit, quality);
    else wildcard = wildcard === undefined ? quality : Math.min(wildcard, quality);
  }
  return (explicit ?? wildcard ?? 0) > 0;
}
function prepareCompression(request, response) {
  preferences.set(response, request.method === 'GET' && acceptsGzip(request.headers['accept-encoding']));
}
function eligible(response, status, type) {
  return preferences.get(response) === true && status === 200 && TYPES.has(String(type).split(';')[0].trim().toLowerCase());
}
function vary(response) {
  const previous = String(response.getHeader('Vary') || '');
  if (!previous.split(',').some(value => value.trim().toLowerCase() === 'accept-encoding')) response.setHeader('Vary', previous ? previous + ', Accept-Encoding' : 'Accept-Encoding');
}
function sendBody(response, status, type, body) {
  if (response.destroyed || response.writableEnded) return;
  let bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const headers = { 'Content-Type': type };
  if (eligible(response, status, type) && bytes.length >= MIN_BYTES) {
    // Keep credential serialization synchronous: no new asynchronous gap after
    // the gateway's final authentication/revocation check. Bodies are bounded.
    bytes = gzipSync(bytes); headers['Content-Encoding'] = 'gzip'; vary(response);
  }
  headers['Content-Length'] = bytes.length;
  response.writeHead(status, headers); response.end(bytes);
}
function sendPrecompressed(response, status, type, raw, precompressed = null) {
  if (response.destroyed || response.writableEnded) return;
  let bytes = raw;
  const headers = { 'Content-Type': type };
  if (eligible(response, status, type) && raw.length >= MIN_BYTES) {
    bytes = precompressed || gzipSync(raw);
    headers['Content-Encoding'] = 'gzip';
    vary(response);
  }
  headers['Content-Length'] = bytes.length;
  response.writeHead(status, headers);
  response.end(bytes);
}
function pipeBody(response, incoming, type, { stream = false } = {}) {
  const status = incoming.statusCode || 502;
  const encoding = incoming.headers['content-encoding'];
  const rawLength = incoming.headers['content-length'];
  const knownLength = rawLength !== undefined && /^\d+$/.test(String(rawLength).trim()) ? Number(rawLength) : null;
  const smallKnown = knownLength !== null && knownLength < MIN_BYTES;
  const compress = !stream && !encoding && !smallKnown && eligible(response, status, type);
  const headers = { 'Content-Type': type, ...(stream ? { 'X-Accel-Buffering': 'no' } : {}) };
  if (encoding) headers['Content-Encoding'] = encoding;
  if (compress) { headers['Content-Encoding'] = 'gzip'; vary(response); }
  else if (!stream && knownLength !== null) headers['Content-Length'] = knownLength;
  response.writeHead(status, headers);
  incoming.once('error', () => response.destroy());
  if (!compress) { incoming.pipe(response); return; }
  // Live events never enter this transform. The caller retains ownership until
  // response finish/close so device revocation still terminates this read.
  const encoder = createGzip();
  encoder.once('error', () => { incoming.destroy(); response.destroy(); });
  response.once('close', () => { encoder.destroy(); incoming.destroy(); });
  incoming.pipe(encoder).pipe(response);
}
module.exports = { prepareCompression, sendBody, sendPrecompressed, pipeBody, acceptsGzip };
