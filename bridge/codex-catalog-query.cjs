'use strict';
const { BridgeError } = require('./errors.cjs');

function validHistoryCursor(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 2048 && !/[\u0000-\u001f\u007f-\u009f\uFFFD]/u.test(value);
}

function catalogPageQuery(url) {
  if (!url.search) return null;
  const params = url.searchParams;
  const cursor = params.get('cursor');
  if (params.getAll('older').length !== 1 || params.get('older') !== '1' ||
      params.getAll('cursor').length > 1 || (cursor !== null && !validHistoryCursor(cursor)) ||
      [...params.keys()].some(name => name !== 'older' && name !== 'cursor')) {
    throw new BridgeError('INVALID_QUERY', '对话目录的分页参数无效。', 400);
  }
  return { cursor };
}

module.exports = { validHistoryCursor, catalogPageQuery };
