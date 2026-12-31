import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFixture, loginApp, requestApp } from '../../test/helpers.js';
import { completeWatcherJob, findWatcherJob, newWatcherJob } from './repository.js';

test('Bastyon review previews show ignored videos and prospective deliveries in watcher order', async t => {
  const f = createFixture(t);
  const { default: bcrypt } = await import('bcryptjs');
  f.writeJSON('data/settings.json', { users: [{ username: 'operator', passwordHash: await bcrypt.hash('fixture', 4) }] });
  const watchers = await import('../bastyon/watchers.js');
  const { createApp } = await import('../../create-app.js');
  const app = createApp({ serveClient: false, log: { info() {}, error() {} } });
  const published = { videoId: 'aaaaaaaaaaa', title: 'Published' };
  const known = { videoId: 'bbbbbbbbbbb', title: 'Remembered' };
  const newest = { videoId: 'ccccccccccc', title: 'Newest discovery' };
  const oldest = { videoId: 'ddddddddddd', title: 'Oldest discovery' };
  const pending = { videoId: 'eeeeeeeeeee', title: 'Previously queued' };
  const now = Date.now();
  const watcher = watchers.createWatcher({
    type: 'playlist', name: 'Fixture watcher', accountId: 'fixture-account', playlistAddAt: 'start',
    sourceUrl: 'https://www.youtube.com/playlist?list=PLfixture',
  });
  watchers.mutateWatcher(watcher.id, current => {
    current.seeded = true;
    current.baselineStatus = 'review';
    current.seenVideoIds = [published.videoId, known.videoId, pending.videoId];
    const completed = newWatcherJob(current, published.videoId);
    completeWatcherJob(current, completed, { videoId: published.videoId, at: now, txid: 'fixture-receipt' });
    const retry = newWatcherJob(current, pending.videoId, { title: pending.title, phase: 'retry_wait', nextAttemptAt: now + 1000 });
    current.jobs[retry.id] = retry;
  });
  let checks = 0;
  app.locals.watcherReadAdapters = { bastyon: {
    now: () => now,
    fetchListing: async (_, options) => {
      assert.equal(options.readOnly, true);
      return { entries: [newest, oldest, published, known] };
    },
    runCheck: async () => { checks++; return {}; },
  } };
  const login = await loginApp(app, 'operator', 'fixture');
  const headers = { cookie: login.headers['set-cookie'][0].split(';')[0], 'x-csrf-token': login.json.csrfToken };
  const call = (suffix, json) => requestApp(app, `/api/bastyon/watchers/${watcher.id}${suffix}`, { method: 'POST', headers, json });
  const preview = decision => call('/preview', { action: 'check', patch: { decision } });
  const before = watchers.getWatcher(watcher.id);

  const accepted = await preview('accept');
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.json.deliveryPreview, {
    reviewReason: 'unverified_legacy_history',
    ignored: [{ ...published, reason: 'published' }, { ...known, reason: 'already_seen' }],
    upcoming: [
      { ...oldest, reason: 'eligible', proposed: true },
      { ...newest, reason: 'eligible', proposed: true },
      { ...pending, reason: 'retry_wait', proposed: false },
    ],
  });
  const reseeded = (await preview('reseed')).json.deliveryPreview;
  assert.deepEqual(reseeded.ignored, [
    { ...newest, reason: 'baseline' }, { ...oldest, reason: 'baseline' },
    { ...published, reason: 'published' }, { ...known, reason: 'already_seen' },
  ]);
  assert.deepEqual(reseeded.upcoming, [{ ...pending, reason: 'retry_wait', proposed: false }]);
  assert.deepEqual(watchers.getWatcher(watcher.id), before);
  assert.equal(checks, 0);

  watchers.mutateWatcher(watcher.id, current => { findWatcherJob(current, pending.videoId).phase = 'review'; });
  assert.equal((await call('/check', { decision: 'accept', confirmationToken: accepted.json.confirmationToken })).json.code, 'PLAN_CHANGED');
  assert.equal(checks, 0);
  const fresh = (await preview('accept')).json;
  assert.equal((await call('/check', { decision: 'accept', confirmationToken: fresh.confirmationToken })).status, 200);
  assert.equal(checks, 1);
});
