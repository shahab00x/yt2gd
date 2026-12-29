import assert from 'node:assert/strict';
import { test } from 'node:test';
import { driveJobProperties, reconcileDriveJob } from './identity.js';

const job = { id: 'fixture:1:aaaaaaaaaaa', watcherId: 'fixture', videoId: 'aaaaaaaaaaa', rank: 7, destinationId: 'folder-1' };

test('only one verified, non-trashed regular file can reconcile an ambiguous Drive response', () => {
  const appProperties = driveJobProperties(job);
  assert.deepEqual(appProperties, { jobId: job.id, watcherId: job.watcherId, videoId: job.videoId, rank: '7' });
  const exact = { id: 'receipt', parents: ['folder-1'], trashed: false, mimeType: 'video/mp4', appProperties };
  const foreign = { ...exact, id: 'foreign', appProperties: undefined, name: 'aaaaaaaaaaa - fixture.mp4' };
  assert.equal(reconcileDriveJob([foreign], job).status, 'missing');
  assert.deepEqual(reconcileDriveJob([foreign, exact], job), { status: 'matched', file: exact });
  for (const conflicting of [
    { ...exact, id: 'duplicate' }, { ...exact, id: 'other-parent', parents: ['folder-2'] },
    { ...exact, id: 'shortcut', mimeType: 'application/vnd.google-apps.shortcut' },
    { ...exact, id: 'trash', trashed: true }, { ...exact, id: 'bad-rank', appProperties: { ...appProperties, rank: '3' } },
  ]) {
    assert.equal(reconcileDriveJob([exact, conflicting], job).status, 'conflict');
  }
});
