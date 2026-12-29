import assert from 'node:assert/strict';
import { test } from 'node:test';
import { driveJobProperties } from './identity.js';
import { runDriveRetention } from './retention.js';

function fixture() {
  const watcher = { id: 'watcher', driveFolderId: 'folder', driveFolderParentId: 'parent', sourceRevision: 1, configVersion: 3, keepFiles: 1, jobs: {} };
  const files = new Map();
  const calls = [];
  for (const [rank, videoId] of ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc'].entries()) {
    const fileId = 'file-' + (rank + 1);
    const job = {
      id: `watcher:1:${videoId}`, videoId, rank: rank + 1, watcherId: 'watcher',
      phase: 'succeeded', destinationId: 'folder', fileId, sourceRevision: 1,
    };
    watcher.jobs[job.id] = job;
    files.set(fileId, {
      id: fileId, name: videoId + ' - synthetic.mp4', mimeType: 'video/mp4',
      parents: ['folder'], trashed: false, appProperties: driveJobProperties(job),
    });
  }
  files.set('foreign', { ...files.get('file-1'), id: 'foreign', appProperties: {}, mimeType: 'application/pdf' });
  const deps = {
    guard: () => watcher,
    list: async () => [...files.values()].filter(file => !file.trashed),
    inspect: async id => files.get(id),
    trash: async id => { calls.push(id); files.set(id, { ...files.get(id), trashed: true }); },
  };
  return { watcher, deps, files, calls };
}

test('retention trashes only eligible ranked files and later retries only outstanding trash', async () => {
  const f = fixture();
  const actual = f.deps.trash;
  let firstFailure = true;
  f.deps.trash = async id => {
    if (id === 'file-1' && firstFailure) {
      firstFailure = false;
      f.calls.push(id);
      throw new Error('simulated Drive failure');
    }
    await actual(id);
  };
  const first = await runDriveRetention(f.deps);
  assert.equal(first.warnings.length, 1);
  assert.equal(f.files.get('file-3').trashed, false);
  assert.equal(f.files.get('foreign').trashed, false);
  assert.equal(Object.values(f.watcher.jobs).every(job => job.phase === 'succeeded'), true);
  const second = await runDriveRetention(f.deps);
  assert.deepEqual(second.trashed, ['file-1']);
  assert.equal(f.calls.filter(id => id === 'file-2').length, 1);
  assert.equal(f.calls.filter(id => id === 'file-1').length, 2);
});

test('changes after preview, incomplete reads and unresolved replacements block mutation', async () => {
  const f = fixture();
  f.watcher.retentionApproval = { fileIds: ['file-1'] };
  const changed = await runDriveRetention(f.deps);
  assert.equal(changed.warnings[0].code, 'RETENTION_PLAN_CHANGED');
  assert.deepEqual(f.calls, []);
  f.watcher.retentionApproval = null;
  const { inspect } = f.deps;
  f.deps.inspect = async id => ({ ...await inspect(id), parents: ['moved'] });
  const moved = await runDriveRetention(f.deps);
  assert.ok(moved.warnings.length);
  assert.deepEqual(f.calls, []);
  const loading = f.deps.list;
  f.deps.list = async () => { throw new Error('page two failed'); };
  const incomplete = await runDriveRetention(f.deps);
  assert.equal(incomplete.warnings[0].code, 'RETENTION_LIST_UNAVAILABLE');
  assert.deepEqual(f.calls, []);
  f.deps.list = loading;
  f.watcher.jobs.unresolved = { sourceRevision: 1, destinationId: 'folder', phase: 'review' };
  const held = await runDriveRetention(f.deps);
  assert.equal(held.skipped, 'replacement_unresolved');
  assert.deepEqual(f.calls, []);
});
