import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClock, createFixture, loginApp, requestApp } from '../../test/helpers.js';

test('preview is read-only and tokens reject a different session, config, listing, expiry and replay', async t => {
  const f = createFixture(t);
  const clock = createClock(1_000_000);
  const { default: bcrypt } = await import('bcryptjs');
  f.writeJSON('data/settings.json', { users: [{ username: 'operator', passwordHash: await bcrypt.hash('fixture', 4) }] });
  const watchers = await import('../gdrive-auto/watchers.js');
  const { createApp } = await import('../../create-app.js');
  const app = createApp({ serveClient: false, log: { info() {}, error() {} } });
  let entries = [{ videoId: 'aaaaaaaaaaa', title: 'Fixture title' }];
  let retention = [];
  let deliveryCalls = 0;
  let deliveredPlan;
  app.locals.watcherReadAdapters = {
    drive: {
      now: clock.now,
      fetchListing: async (_, options) => {
        assert.equal(options.readOnly, true);
        return { entries };
      },
      previewRetention: async () => retention,
      runCheck: async (_, options) => { deliveryCalls++; deliveredPlan = await options.fetchListing(); return {}; },
    },
  };
  const watcher = watchers.createWatcher({
    type: 'playlist', name: 'fixture watcher', keepFiles: 3, initialMode: 'latest',
    sourceUrl: 'https://www.youtube.com/playlist?list=PLfixture',
  });
  const path = `/api/gdrive/watchers/${watcher.id}`;
  const headersFor = async () => {
    const login = await loginApp(app, 'operator', 'fixture');
    return { cookie: login.headers['set-cookie'][0].split(';')[0], 'x-csrf-token': login.json.csrfToken };
  };
  const headers = await headersFor();
  const anotherSession = await headersFor();
  const call = (suffix, method, json, session = headers) => requestApp(app, path + suffix, { method, headers: session, json });
  const preview = (action, patch) => call('/preview', 'POST', { action, patch });
  const reset = (confirmationToken, session) => call('/reset', 'POST', { confirmationToken }, session);
  const before = f.read('data/gdrive-watchers.json');

  const first = (await preview('reset')).json;
  assert.equal(first.items[0].action, 'seed');
  assert.equal(first.configVersion, 1);
  assert.equal(f.read('data/gdrive-watchers.json'), before);
  assert.equal(deliveryCalls, 0);
  const missing = await reset(undefined);
  assert.equal(missing.status, 409);
  assert.equal(missing.json.code, 'CONFIRMATION_REQUIRED');
  assert.equal((await reset(first.confirmationToken, anotherSession)).json.code, 'PLAN_CHANGED');
  entries = [{ videoId: 'bbbbbbbbbbb', title: 'A different listing' }];
  assert.equal((await reset(first.confirmationToken)).json.code, 'PLAN_CHANGED');

  const timed = (await preview('reset')).json;
  clock.advanceBy(300_001);
  assert.equal((await reset(timed.confirmationToken)).json.code, 'PLAN_CHANGED');
  assert.equal(f.read('data/gdrive-watchers.json'), before);

  const ready = (await preview('reset')).json;
  assert.equal((await reset(ready.confirmationToken)).status, 200);
  assert.equal(watchers.getWatcher(watcher.id).sourceRevision, 2);
  assert.deepEqual(watchers.getWatcher(watcher.id).seenVideoIds, ['bbbbbbbbbbb']);
  assert.equal((await reset(ready.confirmationToken)).json.code, 'PLAN_CHANGED');
  assert.equal(deliveryCalls, 0);

  const lower = (await preview('edit', { keepFiles: 2 })).json;
  assert.deepEqual(lower.affectedFiles, []);
  assert.equal((await call('', 'PUT', { keepFiles: 2 })).json.code, 'CONFIRMATION_REQUIRED');
  assert.equal((await call('', 'PUT', { keepFiles: 1, confirmationToken: lower.confirmationToken })).json.code, 'PLAN_CHANGED');
  retention = [{ id: 'fixture-managed-file', name: 'old file' }];
  assert.equal((await call('', 'PUT', { keepFiles: 2, confirmationToken: lower.confirmationToken })).json.code, 'PLAN_CHANGED');
  assert.equal(watchers.getWatcher(watcher.id).keepFiles, 3);
  const latest = (await preview('edit', { keepFiles: 2 })).json;
  assert.equal((await call('', 'PUT', { keepFiles: 2, confirmationToken: latest.confirmationToken })).status, 200);
  assert.equal(watchers.getWatcher(watcher.id).keepFiles, 2);
  assert.equal(watchers.getWatcher(watcher.id).enabled, true);
  assert.equal(deliveryCalls, 0);

  const check = (await preview('check', { decision: 'reseed' })).json;
  const approved = { confirmationToken: check.confirmationToken, decision: 'reseed' };
  assert.equal((await call('/check', 'POST', approved)).status, 200);
  assert.equal(deliveryCalls, 1);
  assert.deepEqual(deliveredPlan.entries, entries);
  assert.equal((await call('/check', 'POST', approved)).json.code, 'PLAN_CHANGED');
  assert.equal(deliveryCalls, 1);
});
