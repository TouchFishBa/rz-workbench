'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

function observe(t, entry, exportName, inputs, source) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const stage = fs.mkdtempSync(path.join(parent, 'my-ip-accept-driver-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(stage)), parent);
    fs.rmSync(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const runtimeDir = path.join(stage, 'runtime');
  const workDir = path.join(stage, 'candidate');
  fs.mkdirSync(runtimeDir);
  fs.mkdirSync(path.dirname(path.join(workDir, entry)), { recursive: true });
  fs.writeFileSync(path.join(workDir, entry), source);
  fs.copyFileSync(path.join(__dirname, '../core/native/accept-js.cjs'), path.join(runtimeDir, 'accept-js.cjs'));
  fs.writeFileSync(path.join(runtimeDir, 'accept-files.json'), JSON.stringify({ entry, exportName, inputs }));
  return spawnSync(process.execPath, ['--no-addons', path.join(runtimeDir, 'accept-js.cjs')], { cwd: workDir, encoding: 'utf8', timeout: 15000 });
}

test('observes CommonJS exports in a separate process for each input and discards console output', (t) => {
  const source = `
    let calls = 0;
    const name = 'sum';
    module.exports = { [name]: (a, b) => {
      console.log('not report output'.repeat(12000));
      return { total: a + b, calls: ++calls };
    } };
  `;
  for (const [a, b] of [[2, 3], [8, 5]]) {
    const result = observe(t, 'src/加法.cjs', 'sum', [[a, b]], source);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { observations: [{ returned: true, value: { total: a + b, calls: 1 } }] });
  }
});

test('observes async ESM defaults and preserves JSON arrays and nulls', (t) => {
  const result = observe(t, 'src/calculate.mjs', 'default', [[3, null, '测试']], `
    export default async (...values) => Promise.resolve(values);
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { observations: [{ returned: true, value: [3, null, '测试'] }] });
});

test('non-JSON, oversized and thrown returns remain unavailable with a bounded report', (t) => {
  const source = `
    module.exports = (mode) => {
      if (mode === 0) throw new Error('C:/Users/private/path.txt');
      if (mode === 1) return 'x'.repeat(5000);
      if (mode === 2) return { missing: undefined };
      if (mode === 3) return new Date('2020-01-01');
      return 'y'.repeat(4000);
    };
  `;
  for (const mode of [0, 1, 2, 3, 4]) {
    const result = observe(t, 'src/calculate.cjs', 'default', [[mode]], source);
    assert.equal(result.status, mode === 4 ? 0 : 1, result.stderr);
    assert.ok(Buffer.byteLength(result.stdout) < 24000);
    assert.doesNotMatch(result.stdout, /private|path\.txt/);
    const { observations } = JSON.parse(result.stdout);
    assert.equal(observations.length, 1);
    if (mode === 4) assert.deepEqual(observations[0], { returned: true, value: 'y'.repeat(4000) });
    else assert.ok(observations[0].returned === false && typeof observations[0].reason === 'string');
  }
});

test('a silent early exit emits no observation', (t) => {
  const result = observe(t, 'src/calculate.cjs', 'default', [[0]], `
    module.exports = () => {
      console.log(JSON.stringify({ observations: [{ returned: true, value: 42 }] }));
      process.exit(0);
    };
  `);
  assert.equal(result.stdout, '');
});

test('raw descriptor writes are candidate-controlled and cannot be read as the normal report', (t) => {
  const result = observe(t, 'src/calculate.cjs', 'default', [[0]], `
    module.exports = () => {
      require('node:fs').writeSync(1, '{"observations":[{"returned":true,"value":42}]}');
      return 1;
    };
  `);
  assert.throws(() => JSON.parse(result.stdout), SyntaxError);
});

test('driver refuses more than one case in a candidate process', (t) => {
  const result = observe(t, 'src/calculate.cjs', 'default', [[0], [1]], `
    module.exports = (value) => value;
  `);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
});
