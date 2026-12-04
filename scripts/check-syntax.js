'use strict';
/** 对全部 JS 文件执行语法检查（node --check），不执行代码；递归覆盖子目录 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const dirs = ['core', 'electron', 'launcher', 'renderer', 'scripts'];
const files = ['server.js'];

function walk(dir, rel) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      walk(full, relPath);
    } else if (entry.name.endsWith('.js')) files.push(relPath);
  }
}
for (const d of dirs) {
  const full = path.join(root, d);
  if (!fs.existsSync(full)) continue;
  walk(full, d);
}

let failed = 0;
for (const rel of files) {
  try {
    execFileSync(process.execPath, ['--check', path.join(root, rel)], { stdio: 'pipe' });
    console.log(`  ✓ ${rel}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${rel}\n${err.stderr ? err.stderr.toString() : err.message}`);
  }
}
console.log(`\n  语法检查：${files.length - failed}/${files.length} 通过`);
process.exit(failed ? 1 : 0);
