import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFixture, loginApp, requestApp } from '../../test/helpers.js';
import { canRetry, retryTransition } from './recovery.js';

test('safe retries wait five bounded intervals and cancellation and locks never spend attempts', () => {
  const failed = retryTransition({}, 'DOWNLOAD_REVIEW', 'pending');
  assert.equal(canRetry(failed), true);
  assert.equal(canRetry({ ...failed, reviewFrom: 'uploading' }), false);
  assert.equal(canRetry({ ...failed, fileId: 'receipt' }), false);
  const delays = [1, 5, 15, 60, 240];
  const now = 10_000;
  for (const [attempt, minutes] of delays.entries()) {
    const next = retryTransition({ attempt }, 'FUNDING_UNAVAILABLE', 'media_ready', { now, random: () => 1 });
    assert.equal(next.phase, 'retry_wait');
    assert.equal(next.attempt, attempt + 1);
    assert.equal(next.resumePhase, 'media_ready');
    assert.equal(next.nextAttemptAt, now + minutes * 66_000);
  }
  assert.equal(retryTransition({ attempt: 5 }, 'DOWNLOAD_FAILED', 'pending', { now }).phase, 'failed');
  assert.equal(retryTransition({ attempt: 2 }, 'PUBLISH_CANCELLED', 'staged', { now }).phase, 'cancelled');
  assert.equal(retryTransition({ attempt: 2 }, 'VAULT_LOCKED', 'staged', { now }).attempt, 2);
  assert.equal(retryTransition({ attempt: 0 }, 'DOWNLOAD_FAILED', 'pending', { now, serverDelayMs: 500_000 }).nextAttemptAt, now + 500_000);
});

test('startup repair, versioned resolution and cleanup-only retries never dispatch delivery', async t => {
  const f = createFixture(t);
  const { default: bcrypt } = await import('bcryptjs');
  f.writeJSON('data/settings.json', { users: [{ username: 'fixture', passwordHash: await bcrypt.hash('fake', 4) }] });
  const { createApp } = await import('../../create-app.js');
  const { repairDelivery } = await import('./repair.js');
  const watchers = await import('../bastyon/watchers.js');
  const driveWatchers = await import('../gdrive-auto/watchers.js');
  const drafts = await import('../bastyon/drafts.js');
  const { newWatcherJob } = await import('./repository.js');
  const { driveJobProperties } = await import('../gdrive-auto/identity.js');
  const w = watchers.createWatcher({ type: 'playlist', name: 'Fixture', accountId: 'fixture',
    sourceUrl: 'https://youtube.com/playlist?list=fixture' });
  const drive = driveWatchers.createWatcher({ type: 'playlist', name: 'Fixture', sourceUrl: w.sourceUrl });
  driveWatchers.setDriveFolder(drive.id, { id: 'folder', name: 'Fixture', parentId: 'parent' });
  let driveJob;
  driveWatchers.mutateWatcher(drive.id, current => {
    driveJob = newWatcherJob(current, 'ddddddddddd', { phase: 'uploading' });
    current.jobs[driveJob.id] = driveJob;
  });
  let job;
  const txid = 'b'.repeat(64);
  watchers.mutateWatcher(w.id, current => {
    job = newWatcherJob(current, 'aaaaaaaaaaa', { phase: 'broadcasting', expectedTxid: txid, quotaReserved: true });
    const draft = drafts.createDraft({ title: 'Fixture', watcherId: w.id, jobId: job.id, status: 'publishing' });
    job.draftId = draft.id;
    job.cleanupPaths = [f.write(drafts.draftStagingDir(draft.id) + '/file', 'fixture')];
    drafts.updateDraft(draft.id, { filePath: job.cleanupPaths[0] });
    current.jobs[job.id] = job;
  });
  await repairDelivery({
    connect: () => ({}), readFolder: async () => ({ id: 'folder' }),
    listFiles: async () => [{ id: 'receipt', name: 'Fixture', trashed: false, mimeType: 'video/mp4', parents: ['folder'],
      appProperties: driveJobProperties(driveJob) }],
  });
  assert.equal(driveWatchers.findJob(drive.id, driveJob.videoId).fileId, 'receipt');
  assert.equal(watchers.findJob(w.id, job.videoId).phase, 'review');
  assert.equal(drafts.getDraft(job.draftId).status, 'failed');

  const app = createApp({ serveClient: false, log: { info() {}, error() {} } });
  const login = await loginApp(app, 'fixture', 'fake');
  const headers = { cookie: login.headers['set-cookie'][0].split(';')[0], 'x-csrf-token': login.json.csrfToken };
  const path = '/api/bastyon/watchers/' + w.id + '/jobs';
  const call = (url, method, json) => requestApp(app, url, { method, json, headers });
  const unbound = driveWatchers.createWatcher({
    type: 'channel', name: 'Before first upload', sourceUrl: 'https://youtube.com/@fixture/videos',
  });
  let blocked;
  driveWatchers.mutateWatcher(unbound.id, current => {
    blocked = newWatcherJob(current, 'bbbbbbbbbbb', {
      phase: 'failed', errorCode: 'COOKIES_UNAVAILABLE', resumePhase: 'pending',
    });
    current.jobs[blocked.id] = blocked;
  });
  const retryPath = '/api/gdrive/watchers/' + unbound.id + '/jobs/' + encodeURIComponent(blocked.id) + '/retry';
  const retried = await call(retryPath, 'POST', { version: blocked.version });
  assert.equal(retried.status, 200);
  assert.equal(retried.json.job.phase, 'pending');
  driveWatchers.mutateWatcher(unbound.id, current => {
    Object.assign(current.jobs[blocked.id], { phase: 'failed', errorCode: 'COOKIES_UNAVAILABLE' });
    current.driveFolderId = 'changed-folder';
  });
  const changed = await call(retryPath, 'POST', { version: retried.json.job.version });
  assert.equal(changed.json.code, 'DESTINATION_CHANGED');
  const list = await call(path + '?limit=1', 'GET');
  assert.equal(list.status, 200);
  assert.equal(list.json.jobs[0].expectedTxid, txid);
  assert.equal('cleanupPaths' in list.json.jobs[0], false);
  const version = list.json.jobs[0].version;
  const base = path + '/' + encodeURIComponent(job.id);
  assert.equal((await call(base + '/retry', 'POST', { version })).status, 409);
  assert.equal((await call(base + '/resolve', 'POST', { version, action: 'confirm', txid: 'c'.repeat(64), evidence: 'Operator receipt' })).status, 409);
  const confirm = { version, action: 'confirm', txid, evidence: 'Operator receipt' };
  assert.equal((await call(base + '/resolve', 'POST', confirm)).status, 200);
  assert.equal((await call(base + '/resolve', 'POST', confirm)).status, 409);
  assert.equal(watchers.getWatcher(w.id).quotaEvents.length, 1);
  assert.equal(watchers.getWatcher(w.id).uploadLog.length, 1);
  let current = watchers.findJob(w.id, job.videoId);
  if (current.cleanupPending) {
    assert.equal((await call(base + '/retry', 'POST', { version: current.version })).status, 200);
  }
  await repairDelivery({ connect: () => { assert.fail('Confirmed work must never reconnect'); } });
  current = watchers.findJob(w.id, job.videoId);
  assert.equal(current.cleanupPending, false);
  assert.equal(drafts.getDraft(job.draftId).status, 'published');
  assert.equal(watchers.getWatcher(w.id).quotaEvents.length, 1);

  const manual = drafts.createDraft({ title: 'Standalone', status: 'publishing' });
  drafts.updateDraft(manual.id, { delivery: { phase: 'broadcasting', expectedTxid: txid, quotaReserved: true } });
  await repairDelivery({});
  const draftPath = '/api/bastyon/drafts/' + manual.id;
  const manualState = (await call(draftPath + '/delivery', 'GET')).json.job;
  assert.equal(manualState.phase, 'review');
  assert.equal((await call(draftPath + '/resolve', 'POST', {
    version: manualState.version, action: 'abandon', evidence: 'Reviewed by operator',
  })).status, 200);
  assert.equal((await call(draftPath + '/publish', 'POST')).status, 409);
  assert.equal(drafts.getDraft(manual.id).delivery.phase, 'cancelled');
  assert.equal((await call(draftPath + '/retry', 'POST', { version: manualState.version + 1 })).status, 409);
});
