import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, statSync, readFileSync } from 'node:fs';
import { createFixture, loginApp, requestApp } from '../test/helpers.js';

const first = '#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t2000000000\tSID\tfixture-secret-A';
const second = 'accounts.google.com\tFALSE\t/\tTRUE\t2000000000\tSID\tfixture-secret-B';
const foreign = 'youtube.com.example.test\tFALSE\t/\tFALSE\t0\tSID\tforeign-secret';

test('migrates once and isolates replacement leases while exposing only safe profile data', async t => {
  const f = createFixture(t);
  const { default: bcrypt } = await import('bcryptjs');
  const external = f.write('external.txt', '# Netscape HTTP Cookie File\n' + first + '\n' + foreign + '\n');
  f.writeJSON('data/settings.json', { cookiesPath: external, users: [{ username: 'fixture', passwordHash: await bcrypt.hash('fake', 4) }] });
  const profiles = await import('./cookie-profiles.js');
  const { loadSettings } = await import('./settings.js');
  profiles.prepareCookieProfiles();
  profiles.prepareCookieProfiles();
  assert.equal(profiles.listProfiles().length, 1);
  assert.equal(profiles.listProfiles()[0].name, 'Default');
  assert.equal(existsSync(external), true);
  const old = loadSettings().cookieProfiles[0];
  const original = profiles.versionPath(old);
  assert.equal(statSync(original).mode & 0o777, 0o600);
  assert.equal(statSync(f.path('data/cookie-profiles')).mode & 0o777, 0o700);
  assert.match(readFileSync(original, 'utf8'), /#HttpOnly_/);
  assert.doesNotMatch(readFileSync(original, 'utf8'), /foreign-secret/);
  assert.throws(() => profiles.parseCookieFile(foreign), { code: 'COOKIES_EMPTY' });
  assert.throws(() => profiles.parseCookieFile('broken secret row'), { code: 'COOKIES_INVALID' });

  const firstLease = profiles.leaseProfile(old.id);
  const anotherLease = profiles.leaseProfile(old.id);
  assert.notEqual(firstLease.path, anotherLease.path);
  assert.equal(statSync(firstLease.path).mode & 0o777, 0o600);
  assert.throws(() => profiles.saveProfile({ id: old.id, text: 'bad' }), { code: 'COOKIES_INVALID' });
  profiles.saveProfile({ id: old.id, text: second });
  assert.equal(existsSync(original), true);
  const newLease = profiles.leaseProfile(old.id);
  assert.match(readFileSync(newLease.path, 'utf8'), /fixture-secret-B/);
  assert.match(readFileSync(firstLease.path, 'utf8'), /fixture-secret-A/);
  firstLease.release();
  assert.equal(existsSync(original), true);
  anotherLease.release();
  assert.equal(existsSync(original), false);
  newLease.release();
  assert.equal(existsSync(newLease.path), false);

  const { createApp } = await import('../create-app.js');
  const app = createApp({ serveClient: false, log: { info() {}, error() {} } });
  const login = await loginApp(app, 'fixture', 'fake');
  const headers = { cookie: login.headers['set-cookie'][0].split(';')[0], 'x-csrf-token': login.json.csrfToken };
  const api = '/api/auth/cookie-profiles';
  const call = (path, method, json) => requestApp(app, api + path, { method, json, headers });
  const list = await call('', 'GET');
  assert.equal(list.status, 200);
  assert.doesNotMatch(list.body, /fixture-secret|\.txt|version/);
  const oversized = Buffer.alloc(profiles.MAX_COOKIE_BYTES + 1, 65);
  assert.throws(() => profiles.parseCookieFile(oversized), { code: 'COOKIES_TOO_LARGE' });
  const boundary = 'fixture-cookie-boundary';
  const multipart = content => Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="cookies"; filename="cookies.txt"\r\nContent-Type: text/plain\r\n\r\n`),
    Buffer.from(content), Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const replace = content => requestApp(app, api + '/' + old.id, {
    method: 'PUT', headers: { ...headers, 'content-type': 'multipart/form-data; boundary=' + boundary },
    raw: multipart(content),
  });
  assert.equal((await replace(oversized)).status, 413);
  assert.equal((await replace('invalid fixture')).status, 400);
  assert.match(readFileSync(profiles.versionPath(loadSettings().cookieProfiles[0]), 'utf8'), /fixture-secret-B/);
  const spare = profiles.saveProfile({ name: 'Spare', text: first });
  assert.equal((await call('/order', 'PUT', { ids: [spare.id, old.id] })).status, 200);
  app.locals.testCookieProfile = async ({ cookiesPath }) => {
    assert.match(readFileSync(cookiesPath, 'utf8'), /fixture-secret-A/);
    return 'unverified';
  };
  assert.equal((await call('/' + spare.id + '/test', 'POST')).json.profile.status, 'unverified');
  const watchers = await import('./bastyon/watchers.js');
  const w = watchers.createWatcher({ type: 'playlist', name: 'Profile fixture', accountId: 'fixture',
    sourceUrl: 'https://youtube.com/playlist?list=fixture' });
  watchers.mutateWatcher(w.id, record => { record.cookieProfileIds = [spare.id]; });
  const blocked = await call('/' + spare.id, 'DELETE');
  assert.equal(blocked.status, 409);
  assert.match(blocked.body, /Profile fixture/);
  assert.equal((await requestApp(app, '/api/auth/cookies', { method: 'DELETE', headers })).status, 200);
  assert.deepEqual(profiles.listProfiles().map(profile => profile.id), [spare.id]);
});
