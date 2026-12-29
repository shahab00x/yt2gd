import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { createClock, createFixture } from '../../test/helpers.js';

test('legacy watcher history migrates once, preserves receipts and holds capped baselines', async t => {
  const fixture = createFixture(t);
  const clock = createClock(Date.now());
  const at = clock.now() - 1000;
  const seenVideoIds = Array.from({ length: 2000 }, (_, index) => `old_${index}`);
  const earlierUpload = { videoId: 'known_upload', txid: 'fixture-receipt', title: 'old post', at };
  fixture.writeJSON('data/bastyon-watchers.json', { watchers: [{
    id: 'legacy-watch', name: 'legacy', type: 'playlist', seeded: true, dailyLimit: 3,
    sourceUrl: 'https://www.youtube.com/playlist?list=PLfixture', seenVideoIds, uploadLog: [earlierUpload],
    recentErrors: [{ error: 'legacy audit message', at }],
  }] });
  fixture.writeJSON('data/gdrive-watchers.json', { schemaVersion: 1, watchers: [{
    id: 'legacy-drive', name: 'legacy Drive', type: 'playlist', seeded: true, initialMode: 'future',
    sourceUrl: 'https://www.youtube.com/playlist?list=PLfixture', seenVideoIds: ['drive_old'],
    uploadLog: [{ videoId: 'drive_old', fileId: 'fixture-drive-id', at }], driveFolderId: 'folder-fixture',
  }] });
  const bastyon = await import('../bastyon/watchers.js');
  const gdrive = await import('../gdrive-auto/watchers.js');
  bastyon.prepareWatchers();
  gdrive.prepareWatchers();

  const before = fixture.read('data/bastyon-watchers.json');
  const driveBefore = fixture.read('data/gdrive-watchers.json');
  bastyon.prepareWatchers();
  gdrive.prepareWatchers();
  assert.equal(fixture.read('data/bastyon-watchers.json'), before);
  assert.equal(fixture.read('data/gdrive-watchers.json'), driveBefore);
  assert.equal(JSON.parse(before).schemaVersion, 2);
  const watcher = bastyon.getWatcher('legacy-watch');
  assert.equal(watcher.baselineStatus, 'review');
  assert.equal(watcher.baselineAt, null);
  assert.equal(watcher.playlistAddAt, 'end');
  assert.equal(watcher.seenVideoIds.length, 2001);
  assert.equal(watcher.quotaEvents.length, 1);
  assert.equal(bastyon.uploadsInWindow(watcher, clock.now()), 1);
  assert.equal(bastyon.findJob(watcher.id, 'known_upload').txid, 'fixture-receipt');
  assert.equal(watcher.recentErrors[0].error, 'legacy audit message');
  const drive = gdrive.getWatcher('legacy-drive');
  assert.equal(drive.initialMode, 'future');
  assert.equal(drive.playlistAddAt, 'start');
  assert.equal(drive.driveFolderId, 'folder-fixture');
  assert.equal(drive.baselineStatus, 'ready');

  const equivalent = gdrive.updateWatcher(drive.id, { sourceUrl: 'https://m.youtube.com/playlist?list=PLfixture&si=auxiliary' });
  assert.equal(equivalent.sourceRevision, 1);
  assert.equal(equivalent.configVersion, 2);
  assert.deepEqual(equivalent.seenVideoIds, ['drive_old']);
  assert.equal(equivalent.requestedSourceUrl, 'https://m.youtube.com/playlist?list=PLfixture&si=auxiliary');
  const changed = gdrive.updateWatcher(drive.id, { sourceUrl: 'https://youtube.com/playlist?list=PLnew' });
  assert.equal(changed.sourceRevision, 2);
  assert.equal(changed.seenVideoIds.length, 0);
  assert.equal(gdrive.findJob(drive.id, 'drive_old', 1).fileId, 'fixture-drive-id');

  const input = Array.from({ length: 10001 }, (_, index) => `fresh_${index}`);
  const startedAt = performance.now();
  const updated = bastyon.mutateWatcher(watcher.id, record => {
    record.seenVideoIds = [...record.seenVideoIds, ...input];
  });
  t.diagnostic(`10,001-ID batch took ${(performance.now() - startedAt).toFixed(1)} ms`);
  assert.equal(updated.seenVideoIds.length, 12002);
  assert.equal(JSON.parse(fixture.read('data/.astra-backups/bastyon-watchers.json')).watchers[0].seenVideoIds.length, 2001);
  assert.equal(bastyon.getWatcher(watcher.id).seenVideoIds.includes('old_0'), true);
  bastyon.resetHistory(watcher.id);
  const reset = bastyon.getWatcher(watcher.id);
  assert.equal(reset.configVersion, 2);
  assert.equal(reset.sourceRevision, 2);
  assert.equal(reset.baselineStatus, 'awaiting');
  assert.equal(reset.uploadLog.length, 1);
  assert.equal(reset.quotaEvents.length, 1);
  assert.equal(bastyon.findJob(watcher.id, 'known_upload', 1).txid, 'fixture-receipt');

  fixture.write('data/gdrive-watchers.json', '{"schemaVersion":900,"watchers":[]}');
  assert.throws(() => gdrive.getWatcher(drive.id), { code: 'STORE_UNAVAILABLE' });
});
