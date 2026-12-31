import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFixture, loginApp, requestApp } from './helpers.js';

test('the app factory runs authenticated HTTP against disposable state without starting workers or cleaning files', async t => {
  const fixture = createFixture(t);
  const { default: bcrypt } = await import('bcryptjs');
  fixture.writeJSON('data/settings.json', { users: [{ username: 'fixture', passwordHash: await bcrypt.hash('fake-password', 4) }] });
  const marker = fixture.write('tmp/paused.bin', 'fixture scratch data');
  const { createApp } = await import('../create-app.js');
  const app = createApp({ serveClient: false, log: { info: () => {}, error: () => {} } });

  const denied = await requestApp(app, '/api/auth/me');
  assert.equal(denied.status, 401);
  const login = await loginApp(app, 'fixture', 'fake-password');
  assert.equal(login.status, 200);
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  const settings = await requestApp(app, '/api/auth/settings', { headers: { cookie } });
  assert.equal(settings.status, 200);
  assert.equal(settings.json.hasRefreshToken, false);
  for (const url of ['/api/system/status', '/api/bastyon/storage']) {
    const response = await requestApp(app, url, { headers: { cookie } });
    assert.equal(response.status, 200);
    const { total, free, used } = response.json.disk;
    assert.ok(total > 0 && free >= 0 && free <= total);
    assert.equal(used, total - free);
  }
  assert.equal(fixture.read(marker), 'fixture scratch data');
  assert.equal(fixture.exists('data/gdrive-watchers.json'), false);
  assert.equal(fixture.exists('data/bastyon-watchers.json'), false);
});
