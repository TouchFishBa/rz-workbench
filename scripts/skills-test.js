'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Skills } = require('../core/skills');
const { importSkill, parseSkill } = require('../core/skill-package');
const { LocalCandidateChecks } = require('../core/local-candidate-checks');
const { EngineeringJobs } = require('../core/engineering-jobs');
const { EngineeringWorkspaces } = require('../core/engineering-workspaces');
const { createKernel, WBCore } = require('../core/modules');

const scope = { workspaceId: 'default', userId: 'local-user' };
const skillDoc = (name, extra = '') => Buffer.from('---\nname: ' + name + '\ndescription: >-\n  用于整理验收文档。\n' + extra + '---\n工作说明\n');

function fixture(t) {
  const parent = fs.realpathSync.native(process.env.MYDESK_SKILLS_TEST_ROOT || os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'mydesk-skills-'));
  t.after(() => {
    if (fs.realpathSync.native(root) === root && path.dirname(root) === parent) {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
    }
  });
  return root;
}

function createBundle(root, name, extra = '') {
  const folder = path.join(root, name);
  fs.mkdirSync(path.join(folder, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(folder, 'references'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'SKILL.md'), skillDoc(name, extra));
  fs.writeFileSync(path.join(folder, 'references', 'notes.txt'), '包内资源\n' + '文'.repeat(8000));
  fs.writeFileSync(path.join(folder, 'scripts', 'run.cjs'), 'module.exports = true;');
  return folder;
}

test('Skill registry installs bundles, isolates scopes, paginates resources and enforces invocation policy', async t => {
  const root = fixture(t);
  const adapter = new WBCore.Storage.FsAdapter(path.join(root, 'control'));
  const engine = { localChecks: { skillRuntimes: () => ({ javascript: true, python: false }) } };
  const options = { adapter, engineering: engine, defaultWorkspace: root };
  const skills = new Skills(options);
  for (const name of ['bravo', 'alpha', 'delta', 'charlie', 'foxtrot', 'echo']) {
    await skills.install(scope, { type: 'folder', source: createBundle(root, name, name === 'echo' ? 'disable-model-invocation: true\n' : '') });
  }
  assert.equal(skills.list(scope).pageSize, 5);
  const restarted = new Skills(options);
  assert.deepEqual(restarted.list(scope).items.map(item => item.name), ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot']);
  assert.deepEqual(restarted.list({ ...scope, userId: 'other' }).items, []);
  assert.ok(!restarted.prompt(scope).includes('echo'));
  assert.match(restarted.details(scope, 'echo').markdown, /工作说明/);
  assert.throws(() => restarted.load(scope, { name: 'echo' }), { code: 'PERMISSION_DENIED' });
  const doc = restarted.load(scope, { name: 'alpha' });
  assert.match(doc.content, /工作说明/);
  const first = restarted.load(scope, { name: 'alpha', path: 'references/notes.txt' });
  assert.equal(first.nextOffset, 6000);
  assert.equal(restarted.load(scope, { name: 'alpha', path: first.path, offset: first.nextOffset }).nextOffset, null);
  assert.throws(() => restarted.load(scope, { name: 'alpha', path: '../notes.txt' }), { code: 'PATH_ESCAPE_DENIED' });
  assert.throws(() => restarted.plan(scope, { name: 'alpha', path: 'scripts/run.cjs' }, 'old'), { code: 'PERMISSION_DENIED' });
  restarted.setEnabled(scope, 'alpha', false);
  assert.throws(() => restarted.run(scope, { name: 'alpha', packageId: doc.packageId }), { code: 'PERMISSION_DENIED' });
  restarted.uninstall(scope, 'alpha');
  assert.throws(() => restarted.details(scope, 'alpha'), { code: 'NOT_FOUND' });
  assert.throws(() => parseSkill(Buffer.from('---\nname: wrong--name\ndescription: x\n---\nBody')), { code: 'VALIDATION_ERROR' });
});

test('GitHub directory source resolves to a public pinned commit', async () => {
  const contents = new Map([['SKILL.md', skillDoc('from-github')], ['scripts/run.cjs', Buffer.from('console.log("ok");')]]);
  const head = 'a'.repeat(40), tree = 'b'.repeat(40);
  const base = 'https://api.github.com/repos/owner/public';
  const raw = 'https://raw.githubusercontent.com/owner/public/' + head + '/bundles/from-github/';
  const result = await importSkill('github', 'https://github.com/owner/public/tree/main/bundles/from-github', async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    if (url === base + '/commits/main') return Response.json({ sha: head, commit: { tree: { sha: tree } } });
    if (url === base + '/git/trees/' + tree + '?recursive=1') {
      return Response.json({ tree: [...contents].map(([name, bytes]) => ({
        type: 'blob', mode: '100644', size: bytes.length, path: 'bundles/from-github/' + name,
        sha: createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex'),
      })) });
    }
    assert.ok(url.startsWith(raw));
    return new Response(contents.get(url.slice(raw.length)));
  });
  assert.equal(result.source.revision, head);
  assert.equal(result.metadata.name, 'from-github');
  await assert.rejects(importSkill('github', 'https://github.com.example.invalid/owner/repo', () => assert.fail('host must be validated')));
});

test('Windows Skill flow requires confirmation even in automatic mode and stages JS/Python changes', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = fixture(t);
  const workspace = path.join(root, 'project');
  fs.mkdirSync(workspace);
  const originalFile = path.join(workspace, 'note.txt');
  fs.writeFileSync(originalFile, 'original');
  const shelf = path.join(root, 'shelf');
  fs.mkdirSync(shelf);
  const outside = path.join(shelf, 'outside.txt');
  fs.writeFileSync(outside, 'outside fixture');
  const folder = createBundle(root, 'format-note');
  fs.writeFileSync(path.join(folder, 'scripts', 'run.cjs'), [
    'const fs = require("node:fs");',
    'if (fs.existsSync(process.argv[3])) throw new Error("external file should be inaccessible");',
    'if (fs.readFileSync(require("node:path").join(__dirname,"..","references","notes.txt"),"utf8").length < 10) throw new Error("missing resource");',
    'fs.appendFileSync("note.txt", " " + process.argv[2]);',
  ].join('\n'));
  fs.writeFileSync(path.join(folder, 'scripts', 'run.py'), 'from pathlib import Path\nimport sys\nPath("generated.txt").write_text(sys.argv[1], encoding="utf-8")\n');
  const checks = new LocalCandidateChecks({ root: path.join(root, 'isolated') });
  const adapter = new WBCore.Storage.MemoryAdapter();
  const workspaces = new EngineeringWorkspaces({ root: path.join(root, 'candidates') });
  const engineering = new EngineeringJobs({ adapter, workspaces, localChecks: checks, defaultWorkspace: workspace,
    runner: { probe: async () => assert.fail('Skill must stay local') } });
  const skills = new Skills({ adapter, engineering, defaultWorkspace: workspace });
  await skills.install(scope, { type: 'folder', source: folder });
  const kernel = createKernel({ adapter, seedSamples: false, host: { skills, engineering } });
  t.after(() => kernel.destroy());
  kernel.agent.setWriteMode('auto');
  kernel.agent.setConfig({ model: 'fixture', provider: 'openai', apiKey: 'fixture-key' });
  let step = 0;
  kernel.agent.llm.chat = async ({ system }) => {
    assert.match(system, /format-note/);
    const call = step++ === 0 ? { name: 'skill', arguments: { name: 'format-note' } }
      : { name: 'propose_skill_run', arguments: { name: 'format-note', path: 'scripts/run.cjs', args: ['带 空格', outside] } };
    return { ok: true, text: '', toolCalls: [{ ...call, id: String(step) }] };
  };
  const turn = await kernel.agent.chat({ message: '用 Skill 整理验收说明' });
  assert.equal(turn.preview.kind, 'skill');
  assert.equal(turn.needsConfirm, true);
  assert.equal(turn.toolTrace[0].skillName, 'format-note');
  assert.equal(engineering.list(scope).items.length, 0);
  assert.equal((await WBCore.RPC.handle(kernel, 'agent.confirm', { actor: 'agent', token: turn.preview.token })).error.code, 'PERMISSION_DENIED');
  const result = await kernel.agent.confirm({ token: turn.preview.token });
  assert.equal(result.ok, true, result.reply);
  assert.equal(fs.readFileSync(originalFile, 'utf8'), 'original');
  const changes = workspaces.diff(result.skillTaskId);
  assert.equal(changes.items[0].path, 'note.txt');
  await engineering.reconcile(result.skillTaskId, scope);
  assert.equal(engineering.applyWorkspace(result.skillTaskId, scope, 'applyPreview', { revision: 2 }).state, 'unverified');
  assert.equal((await kernel.agent.confirm({ token: turn.preview.token })).ok, false);
  if (checks.skillRuntimes(workspace).python) {
    const doc = skills.load(scope, { name: 'format-note' });
    const plan = skills.plan(scope, { name: doc.name, path: 'scripts/run.py', args: ['中文 参数'] }, doc.packageId);
    const python = await skills.run(scope, plan);
    assert.equal(python.ok, true, python.detail || python.stderr);
    assert.equal(fs.existsSync(path.join(workspace, 'generated.txt')), false);
    assert.equal(workspaces.candidate(python.id, python.revision).files.find(f => f.path === 'generated.txt').bytes.toString(), '中文 参数');
  } else {
    assert.equal(skills.list(scope).runtimes.python, false);
  }
});
