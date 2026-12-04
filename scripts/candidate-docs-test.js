'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Workbench } = require('../core');

const file = (path, text) => ({ path, bytes: Buffer.from(text) });
const source = (files, examples = []) => JSON.stringify({ files, examples });

test('checks Markdown link and image destinations, reference links and heading fragments in the snapshot', async () => {
  const { parseDocs, checkDocs } = require('../core/engineering-docs');
  const definition = parseDocs(source(['guides/README.md']));
  assert.match(definition.resourceCheckId, /^[a-f0-9]{64}$/);
  const candidate = { files: [
    file('guides/README.md', [
      '# 使用说明', '', '[自身](#使用说明) [脚本][script] ![图](/assets/a%20b.png)',
      '[章节](../index.md#use-it-1) [目录](../assets/) [跳过](https://example.invalid/a)', '',
      '[script]: <../src/main(1).js>', '[unused]: ../missing.js', '',
      '`[内联代码](missing.js)`', '', '```text', '[代码块](missing.js)', '```', '',
      '<!-- [注释](missing.js) -->',
    ].join('\n')),
    file('index.md', 'Use *it*!\n===========\n\n## Use it!\n'),
    file('assets/a b.png', 'sample'), file('src/main(1).js', 'sample'),
  ] };
  const result = await checkDocs(candidate, definition);
  assert.equal(result.state, 'passed');
  assert.equal(result.checked, 1);
  assert.equal(result.linkCount, 5);
  assert.equal(result.externalLinkCount, 1);
  assert.deepEqual(result.issues, []);
});

test('diagnoses missing targets, typos in anchors, unsafe paths, and unreadable selected documents', async () => {
  const { parseDocs, checkDocs } = require('../core/engineering-docs');
  const definition = parseDocs(source(['docs/guide.md', 'missing.md', 'bad.md']));
  const result = await checkDocs({ files: [
    file('docs/guide.md', [
      '# Head', '', '[missing](../missing.js)', '[anchor](#elsewhere)', '[case](../readme.md)',
      '[outside](../../outside.js)', '[drive](C:/Windows/system.ini)', '[file](file:///secret)',
      '[encoded](..%2F..%2Foutside.js)', '[protected](../.env)',
      '', '| 说明 |', '| --- |', '| [表格链接](missing-in-table.md) |',
    ].join('\n')),
    file('README.md', 'valid'), file('bad.md', [255]),
  ] }, definition);
  assert.equal(result.state, 'failed');
  assert.equal(result.failed, 3);
  assert.equal(result.issues.length, 11);
  assert.match(result.issues[0].message, /第 3 行.*missing\.js/);
  assert.match(result.issues[1].message, /标题锚点/);
  assert.match(result.issues[8].message, /第 14 行.*missing-in-table/);
  assert.match(result.issues.at(-1).message, /UTF-8/);
  for (const input of [source(['../guide.md']), source(['guide.md', 'Guide.md']),
    source(['guide.md'], [{ path: 'other.md', line: 1 }]), source(['guide.md'], [{ path: 'guide.md', line: 0 }])]) {
    assert.throws(() => parseDocs(input), (err) => ['PATH_ESCAPE_DENIED', 'INVALID_PARAMS'].includes(err.code));
  }
});

test('only executes chosen JS fences and keeps expected stdout in the host', async () => {
  const { parseDocs, checkDocs } = require('../core/engineering-docs');
  const candidate = { files: [file('guide.md', [
    '```sh', 'exit 1', '```', '', '```js', 'console.log(42)', '```', '',
    '```js', 'throw new Error("unexpected example")', '```',
  ].join('\n'))] };
  const definition = parseDocs(source(['guide.md'], [{ path: 'guide.md', line: 5, stdout: '42\n' }]));
  const observed = [];
  const run = (override) => checkDocs(candidate, definition, (snippet) => {
    observed.push(snippet);
    return { backend: 'windows-appcontainer', exitCode: 0, stdout: '42\r\n', ...override };
  });
  assert.equal((await run()).state, 'passed');
  assert.deepEqual(observed, [{ path: 'guide.md', line: 5, extension: 'cjs', code: 'console.log(42)\n' }]);
  assert.match((await run({ stdout: '43\n' })).issues[0].message, /标准输出/);
  assert.match((await run({ exitCode: 1 })).issues[0].message, /退出码 1/);
  assert.equal((await run({ timedOut: true })).state, 'failed');
  assert.equal((await checkDocs(candidate, definition)).state, 'skipped');
  const wrong = parseDocs(source(['guide.md'], [{ path: 'guide.md', line: 1 }]));
  assert.equal((await checkDocs(candidate, wrong, () => assert.fail('shell must not run'))).state, 'failed');
  const noClose = { files: [file('guide.md', '```js\nconsole.log(42)\n')] };
  const open = parseDocs(source(['guide.md'], [{ path: 'guide.md', line: 1 }]));
  assert.equal((await checkDocs(noClose, open, () => assert.fail('unclosed fence must not run'))).state, 'failed');
});

test('Workbench runs a documented example in Windows isolation and marks report stale after candidate edits',
  { skip: process.platform !== 'win32' }, async (t) => {
    const parent = fs.realpathSync.native(os.tmpdir());
    const root = fs.mkdtempSync(path.join(parent, 'wb-doc-checks-'));
    const workspace = path.join(root, 'source');
    fs.mkdirSync(path.join(workspace, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'docs', 'util.cjs'), 'exports.answer = 42;');
    const original = [
      '# 用法', '', '[源码](util.cjs)', '', '```js',
      "console.log(require('./util.cjs').answer);", '```', '',
    ].join('\n');
    fs.writeFileSync(path.join(workspace, 'docs', 'guide.md'), original);
    const options = { dataFile: path.join(root, 'data', 'workbench.json'), controlRoot: path.join(root, 'control'), engineeringRunner: null };
    let host = new Workbench(options);
    t.after(async () => {
      await host.shutdown();
      const real = fs.realpathSync.native(root);
      assert.equal(path.dirname(real), parent);
      assert.match(path.basename(real), /^wb-doc-checks-/);
      fs.rmSync(real, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    });

    assert.equal((await host.rpc('engineering.list')).data.candidateDocsAvailable, true);
    const { data: task } = await host.rpc('engineering.create', { folder: workspace, goal: '核对用法', acceptance: '链接有效且示例打印 42' });
    assert.ok(task);
    const id = task.id;
    const contract = source(['docs/guide.md'], [{ path: 'docs/guide.md', line: 5, stdout: '42\n' }]);
    const input = { id, revision: task.workspace.revision, contract };
    assert.equal((await host.rpc('engineering.workspace.docs', { ...input, actor: 'agent' })).error.code, 'PERMISSION_DENIED');
    const passed = await host.rpc('engineering.workspace.docs', input);
    assert.equal(passed.data?.state, 'passed', JSON.stringify(passed));
    assert.equal(passed.data.docExamples[0].backend, 'windows-appcontainer');
    assert.equal(passed.data.docExamples[0].exitCode, 0);
    const oldFile = (await host.rpc('engineering.workspace.read', { id, path: 'docs/guide.md' })).data;
    const changed = await host.rpc('engineering.workspace.patch', { id, revision: oldFile.revision, changes: [
      { path: 'docs/guide.md', expectedSha256: oldFile.sha256, text: original.replace('.answer', '.missing') },
    ] });
    assert.ok(changed.success);
    await host.shutdown();
    host = new Workbench(options);
    const stale = (await host.rpc('engineering.workspace.checkResult', { id })).data;
    assert.equal(stale.stale, true);
    assert.equal(stale.candidateId, passed.data.candidateId);
    const failed = (await host.rpc('engineering.workspace.docs', { ...input, revision: changed.data.revision })).data;
    assert.equal(failed.state, 'failed');
    assert.notEqual(failed.candidateId, passed.data.candidateId);
    assert.match(failed.issues[0].message, /标准输出/);
    assert.equal(fs.readFileSync(path.join(workspace, 'docs', 'guide.md'), 'utf8'), original);
  });
