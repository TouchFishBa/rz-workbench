'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EngineeringJobs } = require('../core/engineering-jobs');
const { WBCore } = require('../core/modules');

const scope = { userId: 'tester', workspaceId: 'workspace' };
const jobId = '95be1f2c-2c9c-4aad-9c28-88f205f30cf0';
const baseSlot = '8559a950-7e38-4015-96a5-61a3f82ff489';
const candidate = { revision: 3, candidateId: '2'.repeat(64), files: [] };

test('engineering release gates on the exact verified snapshot and automatically packages then activates it', async () => {
  const adapter = new WBCore.Storage.MemoryAdapter();
  adapter.set(`job_${jobId}`, JSON.stringify({ ...scope, id: jobId, createdAt: 1 }));
  const check = { kind: 'acceptance', state: 'passed', phase: 'finished', startedAt: 1, checkedAt: 2, revision: 3, candidateId: candidate.candidateId };
  let cur = candidate;
  const calls = [];
  const driver = {
    target: 'D:\\test-launcher',
    async active() { return { slot: baseSlot, version: '1.0.0' }; },
    version() { return '1.0.1'; },
    async pack(snapshot, ticket) { calls.push(['pack', snapshot, ticket]); return { candidateId: 'f'.repeat(64) }; },
    async submit(pack, ticket) { calls.push(['submit', pack, ticket]); return { state: 'activated', active: { version: '1.0.1' } }; },
    async receipt() { return null; },
  };
  const jobs = new EngineeringJobs({ adapter, releaseDriver: driver, workspaces: {
    info: () => ({ revision: cur.revision }),
    candidate: (id, revision) => { assert.equal(revision, cur.revision); return cur; },
  } });
  await assert.rejects(jobs.releaseWorkspace(jobId, scope, 'releasePreview', { revision: 3 }), /验收/);
  adapter.set(`check_${jobId}_fixture`, JSON.stringify({ ...check, candidateId: '1'.repeat(64) }));
  await assert.rejects(jobs.releaseWorkspace(jobId, scope, 'releasePreview', { revision: 3 }), /验收/);
  adapter.set(`check_${jobId}_fixture`, JSON.stringify(check));
  const preview = await jobs.releaseWorkspace(jobId, scope, 'releasePreview', { revision: 3 });
  assert.equal(preview.base.slot, baseSlot);
  assert.equal(preview.version, '1.0.1');
  assert.equal(calls.length, 0);
  await assert.rejects(jobs.releaseWorkspace(jobId, scope, 'release', { revision: 3, confirmation: 'wrong' }), /授权/);
  const result = await jobs.releaseWorkspace(jobId, scope, 'release', { revision: 3, confirmation: preview.confirmation });
  assert.equal(result.state, 'activated');
  assert.deepEqual(calls.map(([name]) => name), ['pack', 'submit']);
  assert.equal(calls[0][1], candidate);
  assert.equal(calls[1][2].candidateId, check.candidateId);
  assert.equal(calls[1][2].base.slot, baseSlot);
  assert.equal((await jobs.releaseWorkspace(jobId, scope, 'releaseStatus')).artifactId, 'f'.repeat(64));
  cur = { ...candidate, revision: 4 };
  await assert.rejects(jobs.releaseWorkspace(jobId, scope, 'releasePreview', { revision: 4 }), /验收/);
  assert.equal(calls.length, 2);

  adapter.set(`check_${jobId}_fixture`, JSON.stringify({ ...check, revision: 4, checkedAt: 3 }));
  const later = await jobs.releaseWorkspace(jobId, scope, 'releasePreview', { revision: 4 });
  driver.pack = async () => {
    cur = { ...candidate, revision: 5 }; // Another edit occurred while packaging.
    return { candidateId: 'a'.repeat(64) };
  };
  const rejected = await jobs.releaseWorkspace(jobId, scope, 'release', { revision: 4, confirmation: later.confirmation });
  assert.equal(rejected.state, 'failed');
  assert.match(rejected.detail, /更新未提交/);
  assert.equal(calls.length, 2);
});
