'use strict';

// The workbench app as the page loads it: its feature modules (src/app-*.js)
// and src/app.js, in the order of src/workbench-assets.json.
const fs = require('node:fs');
const path = require('node:path');
const assets = require('../../src/workbench-assets.json');

const root = path.resolve(__dirname, '..', '..');
const parts = assets.scripts.filter(name => /^\/src\/app(?:-[a-z0-9-]+)?\.js$/.test(name));
module.exports = parts.map(name => fs.readFileSync(path.join(root, name.slice(1)), 'utf8')).join('\n;\n');
