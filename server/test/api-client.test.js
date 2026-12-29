import assert from 'node:assert/strict';
import { test } from 'node:test';

test('client refreshes a stale CSRF token on the next action without replaying the failed upload', async t => {
  const { api } = await import('../../client/src/api.js');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    calls.push({ path, options });
    if (path === '/api/auth/csrf') return Response.json({ csrfToken: calls.length === 1 ? 'anonymous' : 'refreshed' });
    if (path === '/api/auth/login') return Response.json({ csrfToken: 'authenticated' });
    if (calls.length === 3) return Response.json({ error: 'Retry the action.', code: 'CSRF_INVALID' }, { status: 403 });
    return Response.json({ success: true });
  });

  await api.login('fixture', 'fake');
  const file = new File(['synthetic cookie fixture'], 'cookies.txt');
  await assert.rejects(api.uploadCookies(file), { code: 'CSRF_INVALID' });
  assert.deepEqual(calls.map(call => call.path), ['/api/auth/csrf', '/api/auth/login', '/api/auth/cookies']);
  await api.uploadCookies(file);
  assert.deepEqual(calls.map(call => call.path), [
    '/api/auth/csrf', '/api/auth/login', '/api/auth/cookies', '/api/auth/csrf', '/api/auth/cookies',
  ]);
  assert.equal(calls[2].options.headers['X-CSRF-Token'], 'authenticated');
  assert.equal(calls[4].options.headers['X-CSRF-Token'], 'refreshed');
  assert.equal(calls[4].options.headers['Content-Type'], undefined);
  assert.equal(calls[4].options.credentials, 'include');
});
