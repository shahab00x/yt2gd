import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFixture, requestApp } from './helpers.js';

const origin = 'https://yt2gd.example.invalid';
const proxyHeaders = { origin, 'x-forwarded-proto': 'https' };
const cookieFrom = response => response.headers['set-cookie']?.[0]?.split(';')[0];

test('production API protects sessions, request bodies and streams in the normal app', async t => {
  const f = createFixture(t);
  const { default: bcrypt } = await import('bcryptjs');
  f.writeJSON('data/settings.json', { users: [{ username: 'operator', passwordHash: await bcrypt.hash('fixture', 4) }] });
  const { createApp } = await import('../create-app.js');
  const env = { NODE_ENV: 'production', APP_ORIGINS: origin, APP_TRUST_PROXY: 'loopback' };
  assert.throws(() => createApp({ env }), /SESSION_SECRET/);
  const logged = [];
  const app = createApp({
    env: { ...env, SESSION_SECRET: 'temporary test secret for this process only' },
    serveClient: false, log: { info: message => logged.push(message), error: message => logged.push(message) },
  });

  const disallowed = await requestApp(app, '/api/auth/csrf', { headers: { ...proxyHeaders, origin: 'https://elsewhere.example.invalid' } });
  assert.equal(disallowed.status, 403);
  assert.equal(disallowed.headers['access-control-allow-origin'], undefined);
  const fresh = await requestApp(app, '/api/auth/csrf?token=private-query-sentinel', { headers: proxyHeaders });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.headers['access-control-allow-origin'], origin);
  assert.match(fresh.headers['cache-control'], /no-store/);
  assert.match(fresh.headers['set-cookie'][0], /Secure.*HttpOnly|HttpOnly.*Secure/);
  assert.match(fresh.headers['set-cookie'][0], /SameSite=Lax/);
  const anonymous = cookieFrom(fresh);
  assert.ok(anonymous);
  const credentials = { username: 'operator', password: 'fixture' };
  const login = headers => requestApp(app, '/api/auth/login', { method: 'POST', json: credentials, headers });
  const denied = await login({ ...proxyHeaders, cookie: anonymous });
  assert.equal(denied.json.code, 'CSRF_INVALID');
  const accepted = await login({ ...proxyHeaders, cookie: anonymous, 'x-csrf-token': fresh.json.csrfToken });
  assert.equal(accepted.status, 200);
  const authenticated = cookieFrom(accepted);
  assert.notEqual(authenticated, anonymous);
  assert.notEqual(accepted.json.csrfToken, fresh.json.csrfToken);
  assert.equal((await requestApp(app, '/api/auth/me', { headers: { ...proxyHeaders, cookie: anonymous } })).status, 401);

  const boundary = 'fixture-boundary';
  const raw = `--${boundary}\r\nContent-Disposition: form-data; name="cookies"; filename="cookies.txt"\r\nContent-Type: text/plain\r\n\r\n.youtube.com\tTRUE\t/\tTRUE\t2000000000\tSID\tfixture-cookie\r\n--${boundary}--\r\n`;
  const upload = token => requestApp(app, '/api/auth/cookies', {
    method: 'POST', raw,
    headers: { ...proxyHeaders, cookie: authenticated, 'content-type': `multipart/form-data; boundary=${boundary}`, 'x-csrf-token': token },
  });
  assert.equal((await upload(fresh.json.csrfToken)).status, 403);
  assert.equal(f.exists('data/cookies.txt'), false);
  assert.equal((await upload(accepted.json.csrfToken)).status, 200);
  const status = await requestApp(app, '/api/auth/cookies/status', { headers: { ...proxyHeaders, cookie: authenticated } });
  assert.equal(status.json.hasCookies, true);
  assert.doesNotMatch(status.body, /fixture-cookie|cookies.txt/);
  assert.equal((await requestApp(app, '/api/transfer/progress', { headers: proxyHeaders })).status, 401);
  const stream = await requestApp(app, '/api/transfer/progress', { headers: { ...proxyHeaders, cookie: authenticated }, headersOnly: true });
  assert.equal(stream.status, 200);
  assert.match(stream.headers['content-type'], /text\/event-stream/);
  assert.doesNotMatch(logged.join('\n'), /private-query-sentinel/);

  const insecure = createApp({ env: { ...env, APP_TRUST_PROXY: '', SESSION_SECRET: 'fixture secret' }, serveClient: false, log: { info() {}, error() {} } });
  const untrustedProxy = await requestApp(insecure, '/api/auth/csrf', { headers: proxyHeaders });
  assert.equal(cookieFrom(untrustedProxy), undefined);

  const local = createApp({ env: { NODE_ENV: 'development' }, serveClient: false, log: { info() {}, error() {} } });
  const vite = await requestApp(local, '/api/auth/csrf', { headers: { origin: 'http://localhost:5173' } });
  assert.equal(vite.status, 200);
  assert.equal(vite.headers['access-control-allow-origin'], 'http://localhost:5173');
});
