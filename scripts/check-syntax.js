'use strict';
/** 对全部 JS 文件执行语法检查（node --check），不执行代码 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const dirs = ['core', 'electron', 'renderer', 'scripts'];
const files = ['server.js'];
for (const d of dirs) {
  const full = path.join(root, d);
  if (!fs.existsSync(full)) continue;
  for (const f of fs.readdirSync(full)) if (f.endsWith('.js')) files.push(`${d}/${f}`);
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
