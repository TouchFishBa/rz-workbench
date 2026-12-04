'use strict';

const fs = require('node:fs');
const path = require('node:path');

function makeTempDir(prefix, disk = fs) {
  // libuv's Windows mkdtemp requires a namespaced path for deep directories.
  const created = disk.mkdtempSync(path.toNamespacedPath(prefix));
  return path.join(path.dirname(prefix), path.basename(created));
}

module.exports = { makeTempDir };
