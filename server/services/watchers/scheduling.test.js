import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClock, createFixture } from '../../test/helpers.js';

const A = { videoId: 'aaaaaaaaaaa', title: 'A' };
const B = { videoId: 'bbbbbbbbbbb', title: 'B' };
const C = { videoId: 'ccccccccccc', title: 'C' };
const D = { videoId: 'ddddddddddd', title: 'D' };
const E = { videoId: 'eeeeeeeeeee', title: 'E' };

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
  clock.advanceBy(15 * 60_000);
  entries = [A, B, B];
  await runWatcherCheck(w.id, options);
  assert.equal(watchers.findJob(w.id, B.videoId).phase, 'pending');
  const locked = watchers.getWatcher(w.id);
  assert.deepEqual(Object.values(locked.jobs).map(job => job.videoId), [B.videoId]);
  assert.equal(watchers.isDue(locked, clock.now() + 60_000, false), false);
  assert.equal(watchers.isDue(locked, clock.now() + 15 * 60_000, false), true);
  assert.equal(watchers.isDue(locked, clock.now(), true), true);
  assert.equal(watchers.isDue({ ...locked, enabled: false }, clock.now(), true), false);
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

  const limited = watchers.createWatcher({
    type: 'channel', name: 'request budget', accountId: 'fixture', dailyLimit: 2, limitWindowHours: 1,
    sourceUrl: 'https://www.youtube.com/@budget/videos',
  });
  const dates = [];
  const attempts = [];
  const limitedOptions = {
    ...options,
    fetchDate: async url => {
      dates.push(url);
      return url.endsWith(B.videoId) ? null : '29990101';
    },
    downloadVideo: async url => {
      attempts.push(url);
      throw new Error('restricted');
    },
  };
  entries = [A];
  await runWatcherCheck(limited.id, limitedOptions);
  entries = [D, C, B, A];
  await runWatcherCheck(limited.id, limitedOptions);
  clock.advanceBy(60_000);
  await runWatcherCheck(limited.id, limitedOptions);
  assert.deepEqual(dates.map(url => url.slice(-11)), [B.videoId, C.videoId]);
  assert.deepEqual(attempts.map(url => url.slice(-11)), [C.videoId]);
  assert.equal(watchers.uploadsInWindow(watchers.getWatcher(limited.id), clock.now()), 0);
  // B is due for retry. D was deferred untouched, and E just appeared.
  entries = [E, D, C, B, A];
  clock.advanceBy(3_600_000);
  await runWatcherCheck(limited.id, limitedOptions);
  assert.deepEqual(dates.slice(2).map(url => url.slice(-11)), [D.videoId, E.videoId]);

  const real = watchers.createWatcher({
    type: 'playlist', name: 'checkpoint fixture', accountId: 'fixture',
    sourceUrl: 'https://www.youtube.com/playlist?list=PLcheckpoint',
  });
  let receiptDuringCleanup;
  let phaseDuringUpload;
  let txDuringBroadcast;
  let uploadCount = 0;
  const txid = '1'.repeat(64);
  const { publishDraftById } = await import('../bastyon/publisher.js');
  const injected = {
    getAccount: id => ({ id, address: 'fixture' }),
    unlockAccount: () => ({ address: 'fixture' }),
    createRpc: () => ({
      getUtxos: async () => [{ confirmations: 1, amount: 10_000 }],
      broadcast: async () => {
        txDuringBroadcast = watchers.findJob(real.id, D.videoId).expectedTxid;
        return txid;
      },
    }),
    upload: async (_, __, ___, ____, { beforeUpload, onMediaReady }) => {
      beforeUpload();
      phaseDuringUpload = watchers.findJob(real.id, D.videoId).phase;
      uploadCount++;
      onMediaReady('peertube://fake.example/video');
    },
    sign: () => ({ txid }),
    unlink: async () => {
      const current = watchers.getWatcher(real.id);
      receiptDuringCleanup = { phase: watchers.findJob(real.id, D.videoId).phase, quota: current.quotaEvents.length };
    },
  };
  const realOptions = {
    ...options,
    publishVideo: (draftId, publishOptions) => {
      drafts.updateDraft(draftId, { transcode: false });
      return publishDraftById(draftId, { ...publishOptions, services: injected });
    },
  };
  entries = [A];
  await runWatcherCheck(real.id, realOptions);
  entries = [A, D];
  await runWatcherCheck(real.id, realOptions);
  await runWatcherCheck(real.id, realOptions);
  assert.deepEqual(receiptDuringCleanup, { phase: 'succeeded', quota: 1 });
  assert.equal(phaseDuringUpload, 'uploading');
  assert.equal(txDuringBroadcast, txid);
  assert.equal(uploadCount, 1);
  assert.equal(watchers.getWatcher(real.id).uploadLog.length, 1);
  assert.equal(drafts.getDraft(watchers.findJob(real.id, D.videoId).draftId).status, 'published');
});
