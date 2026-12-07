'use strict';

class BridgeError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.status = status;
  }
}
module.exports = { BridgeError };

