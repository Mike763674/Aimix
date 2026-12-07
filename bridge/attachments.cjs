'use strict';

// Files sent from the phone are saved under the user's Documents folder, never
// inside a project, and the message only receives their path. The AI reads them
// like any other file; nothing here opens, converts or runs them.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { BridgeError } = require('./errors.cjs');

const MAX_BYTES = 4 * 1024 * 1024;
// Never keep anything Windows would run or interpret when opened.
const BLOCKED = new Set(['.exe', '.com', '.bat', '.cmd', '.ps1', '.psm1', '.psd1', '.ps1xml', '.psc1', '.vbs', '.vbe', '.vb', '.js', '.jse',
  '.wsf', '.wsh', '.ws', '.msi', '.msp', '.mst', '.scr', '.pif', '.lnk', '.url', '.dll', '.cpl', '.ocx', '.sys', '.drv', '.hta', '.jar',
  '.reg', '.inf', '.scf', '.appx', '.appxbundle', '.msix', '.msixbundle', '.application', '.gadget', '.settingcontent-ms', '.library-ms']);
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
const fail = (code, message, status = 400) => new BridgeError(code, message, status);
const pad = value => String(value).padStart(2, '0');

function attachmentName(encoded) {
  if (typeof encoded !== 'string' || !encoded || encoded.length > 1024) throw fail('ATTACHMENT_NAME_REQUIRED', '附件需要文件名。');
  let name;
  try { name = decodeURIComponent(encoded); } catch { throw fail('ATTACHMENT_NAME_INVALID', '附件文件名无效。'); }
  name = path.win32.basename(path.posix.basename(name.normalize('NFC')))
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '').replace(/\s+/g, '_').replace(/^[.\s_]+|[.\s]+$/g, '');
  if (!name) name = 'attachment';
  if (RESERVED.test(name)) name = '_' + name;
  const originalExtension = path.extname(name), extension = originalExtension.toLowerCase();
  if (BLOCKED.has(extension)) {
    throw fail('ATTACHMENT_TYPE_BLOCKED', '不接收可执行程序或脚本类附件。', 415);
  }
  // Keep the extension and a bounded, readable stem. Both are cut on code
  // points, so an emoji is never split into a lone surrogate.
  const stem = path.basename(name, originalExtension);
  return Array.from(stem).slice(0, 80).join('') + Array.from(extension).slice(0, 20).join('');
}

async function plainDirectory(directory) {
  const metadata = await fs.lstat(directory);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw fail('ATTACHMENT_FOLDER_UNSAFE', '附件目录不是普通文件夹，未保存。', 409);
}

async function saveAttachment(bytes, encodedName, { root = path.join(os.homedir(), 'Documents', 'AImix-Attachments'), now = () => new Date() } = {}) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw fail('ATTACHMENT_EMPTY', '附件内容为空。');
  if (bytes.length > MAX_BYTES) throw fail('ATTACHMENT_TOO_LARGE', '附件不能超过 4 MB。', 413);
  const name = attachmentName(encodedName);
  const date = now();
  // Check the folder itself before creating anything inside it. A redirected
  // parent (for example a Documents folder moved by OneDrive) is resolved
  // once, and every later path is built from that real folder, so no link in
  // the parents can change where the file lands after the check.
  await fs.mkdir(root, { recursive: true }); await plainDirectory(root);
  const realRoot = await fs.realpath(root);
  await plainDirectory(realRoot);
  const directory = path.join(realRoot, date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()));
  await fs.mkdir(directory).catch(error => { if (error.code !== 'EEXIST') throw error; }); await plainDirectory(directory);
  const realDirectory = await fs.realpath(directory);
  if (path.relative(realRoot, realDirectory) !== path.basename(directory)) throw fail('ATTACHMENT_FOLDER_UNSAFE', '附件目录不是普通文件夹，未保存。', 409);
  const stamp = pad(date.getHours()) + pad(date.getMinutes()) + pad(date.getSeconds());
  for (let attempt = 0; attempt < 50; attempt++) {
    const file = path.join(directory, stamp + (attempt ? '-' + attempt : '') + '-' + name);
    let handle;
    try { handle = await fs.open(file, 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') continue; throw fail('ATTACHMENT_WRITE_FAILED', '附件未能保存。', 500); }
    try { await handle.writeFile(bytes); await handle.sync(); }
    catch { await handle.close().catch(() => {}); await fs.unlink(file).catch(() => {}); throw fail('ATTACHMENT_WRITE_FAILED', '附件未能保存。', 500); }
    await handle.close();
    return { path: file, name: path.basename(file), size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  }
  throw fail('ATTACHMENT_WRITE_FAILED', '附件未能保存。', 500);
}

async function readAttachmentBody(request, maximum = MAX_BYTES) {
  if (!/^application\/octet-stream$/i.test(request.headers['content-type'] || '')) throw fail('ATTACHMENT_CONTENT_TYPE', '附件需要以文件内容上传。', 415);
  if (Number(request.headers['content-length']) > maximum) throw fail('ATTACHMENT_TOO_LARGE', '附件不能超过 4 MB。', 413);
  const chunks = []; let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maximum) throw fail('ATTACHMENT_TOO_LARGE', '附件不能超过 4 MB。', 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

module.exports = { saveAttachment, readAttachmentBody, attachmentName, MAX_BYTES };
