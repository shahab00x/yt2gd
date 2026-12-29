import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClock, createFixture } from '../../test/helpers.js';

const A = { videoId: 'aaaaaaaaaaa', title: 'A' };
const B = { videoId: 'bbbbbbbbbbb', title: 'B' };
const C = { videoId: 'ccccccccccc', title: 'C' };
const D = { videoId: 'ddddddddddd', title: 'D' };

test('locked discovery persists pending jobs, enforces overlap and stops stale dispatch on edit', async t => {
  const f = createFixture(t);
  const clock = createClock(Date.now());
  const watchers = await import('../bastyon/watchers.js');
  const drafts = await import('../bastyon/drafts.js');
  const { runWatcherCheck } = await import('../bastyon/scheduler.js');
  const w = watchers.createWatcher({
    type: 'playlist', name: 'fixture watcher', accountId: 'fixture',
    sourceUrl: 'https://www.youtube.com/playlist?list=PLfixture', dailyLimit: 2,
  });
  let entries = [A];
  let unlocked = false;
  let downloads = 0;
  let publications = 0;
  let deferred;
  const options = {
    now: clock.now,
    fetchListing: async () => ({ entries }),
    isUnlocked: () => unlocked,
    getAccount: id => ({ id, name: id }),
    downloadVideo: async (url, { outputDir }) => {
      downloads++;
      if (deferred) await deferred;
      return { title: 'fixture staged title', description: 'copied text', tags: ['tag'], filePath: f.write(outputDir + '/fake.mp4', 'synthetic'), originalUrl: url };
    },
    publishVideo: async () => ({ txid: 'fixture-' + (++publications) }),
  };

  await runWatcherCheck(w.id, options);
  assert.equal(watchers.getWatcher(w.id).baselineStatus, 'ready');
  entries = [A, B, B];
  await runWatcherCheck(w.id, options);
  assert.equal(watchers.findJob(w.id, B.videoId).phase, 'pending');
  assert.equal(downloads, 0);
  assert.equal(publications, 0);

  unlocked = true;
  await runWatcherCheck(w.id, options);
  const published = watchers.findJob(w.id, B.videoId);
  assert.equal(published.phase, 'succeeded');
  const staged = drafts.getDraft(published.draftId);
  assert.equal(staged.description, 'copied text\n\n🔗 Original: https://www.youtube.com/watch?v=' + B.videoId);
  assert.equal(staged.sourceMetadata.description, 'copied text');
  assert.deepEqual(staged.tags, ['tag']);
  assert.equal(downloads, 1);
  assert.equal(publications, 1);

  entries = [A, B, C];
  let release;
  let started;
  deferred = new Promise(resolve => { release = resolve; });
  const entering = new Promise(resolve => { started = resolve; });
  const original = options.downloadVideo;
  const inFlight = runWatcherCheck(w.id, { ...options, downloadVideo: (...args) => { started(); return original(...args); } });
  await entering;
  await assert.rejects(runWatcherCheck(w.id, { ...options, reason: 'schedule' }), { code: 'WATCHER_BUSY' });
  watchers.updateWatcher(w.id, { accountId: 'different' });
  release();
  await inFlight;
  assert.equal(publications, 1);
  assert.equal(watchers.findJob(w.id, C.videoId).destinationId, 'fixture');

  entries = [A, B, C, D];
  process.env.ASTRA_WORKERS_PAUSED = '1';
  try {
    await assert.rejects(runWatcherCheck(w.id, options), { code: 'WORKERS_PAUSED' });
    assert.deepEqual(await runWatcherCheck(w.id, { ...options, reason: 'schedule' }), { skipped: true, reason: 'workers_paused' });
  } finally {
    delete process.env.ASTRA_WORKERS_PAUSED;
  }
  assert.equal(watchers.findJob(w.id, D.videoId), null);

  const channel = watchers.createWatcher({
    type: 'channel', name: 'quota fixture', accountId: 'fixture', dailyLimit: 1, limitWindowHours: 1,
    sourceUrl: 'https://www.youtube.com/@fixture/videos',
  });
  deferred = undefined;
  entries = [A];
  let dateCalls = 0;
  const channelOptions = { ...options, fetchDate: async () => { dateCalls++; return '29990101'; } };
  await runWatcherCheck(channel.id, channelOptions);
  watchers.logUpload(channel.id, { videoId: C.videoId, txid: 'fixture-quota-receipt', at: clock.now() });
  entries = [A, D];
  await runWatcherCheck(channel.id, channelOptions);
  assert.equal(watchers.findJob(channel.id, D.videoId).phase, 'pending');
  assert.equal(dateCalls, 0);
  clock.advanceBy(3_600_000);
  await runWatcherCheck(channel.id, channelOptions);
  assert.equal(dateCalls, 1);
  assert.equal(watchers.findJob(channel.id, D.videoId).phase, 'succeeded');
});
