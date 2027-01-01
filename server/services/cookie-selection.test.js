import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, existsSync } from 'node:fs';
import { createFixture } from '../test/helpers.js';

test('Only an expired session rotates, keeps the preferred profile, and limits credentials to YouTube', async t => {
  createFixture(t);
  const { saveProfile, listProfiles } = await import('./cookie-profiles.js');
  const { withYoutubeCookies, classifyYtdlpFailure } = await import('./cookie-selection.js');
  const { planDiscovery } = await import('./watchers/discovery.js');
  const cookie = suffix => '.youtube.com\tTRUE\t/\tTRUE\t2000000000\tSID\tfixture-' + suffix;
  const a = saveProfile({ name: 'A', text: cookie('A') });
  const b = saveProfile({ name: 'B', text: cookie('B') });
  const c = saveProfile({ name: 'C', text: cookie('C') });
  const profileCalls = [];
  const youtube = 'https://www.youtube.com/watch?v=aaaaaaaaaaa';
  const expired = Object.assign(new Error(), { stderr: 'ERROR: The provided YouTube account cookies are no longer valid.' });
  const syntheticOperation = async ({ cookiesPath, profileId }) => {
    if (cookiesPath) {
      profileCalls.push({ id: profileId, path: cookiesPath });
      assert.match(readFileSync(cookiesPath, 'utf8'), /fixture-[ABC]/);
    }
    if (profileId === a.id) throw expired;
    return 'fixture result';
  };
  const first = await withYoutubeCookies(youtube, {}, syntheticOperation);
  assert.equal(first.profileId, b.id);
  assert.deepEqual(profileCalls.map(call => call.id), [a.id, b.id]);
  for (const { path } of profileCalls) assert.equal(existsSync(path), false);
  assert.equal(listProfiles().find(profile => profile.id === a.id).status, 'expired');
  await withYoutubeCookies(youtube, { preferred: b.id }, syntheticOperation);
  assert.deepEqual(profileCalls.map(call => call.id), [a.id, b.id, b.id]);

  for (const stderr of ['HTTP Error 429', 'Sign in to confirm you’re not a bot', 'HTTP Error 403',
    'SSL: CERTIFICATE_VERIFY_FAILED', 'Connection reset', 'No space left on device', 'Requested format is not available']) {
    assert.notEqual(classifyYtdlpFailure({ stderr }), 'COOKIE_EXPIRED');
    let invokes = 0;
    await assert.rejects(withYoutubeCookies(youtube, { ids: [b.id, c.id] }, () => {
      invokes++;
      throw Object.assign(new Error(), { stderr });
    }));
    assert.equal(invokes, 1);
  }
  const beforeAnon = profileCalls.length;
  for (const url of ['https://youtube.com.evil.test/watch?v=fixture', 'https://youtube.com@evil.test/',
    'https://example.test/video', 'magnet:?xt=urn:btih:fixture']) {
    assert.equal((await withYoutubeCookies(url, {}, syntheticOperation)).profileId, null);
  }
  assert.equal((await withYoutubeCookies(youtube, { ids: [] }, syntheticOperation)).profileId, null);
  assert.equal(profileCalls.length, beforeAnon);
  const aborter = new AbortController();
  let invoked = 0;
  await assert.rejects(withYoutubeCookies(youtube, { ids: [b.id, c.id], signal: aborter.signal }, () => {
    invoked++;
    aborter.abort();
    throw expired;
  }));
  assert.equal(invoked, 1);
  assert.equal(listProfiles().find(profile => profile.id === b.id).status, 'available');

  const completed = [];
  await assert.rejects(withYoutubeCookies(youtube, { ids: [b.id, c.id], readOnly: true }, ({ profileId }) => {
    completed.push(profileId);
    throw expired;
  }), { code: 'COOKIES_WAIT' });
  assert.deepEqual(completed, [b.id, c.id]);
  assert.equal(listProfiles().find(profile => profile.id === b.id).status, 'available');

  const start = Date.now();
  const policy = { ids: [b.id, c.id], now: () => start };
  let attempts = 0;
  const throttled = () => {
    attempts++;
    throw new Error('The current session has been rate-limited by YouTube for up to an hour.');
  };
  await assert.rejects(withYoutubeCookies(youtube, { ...policy, readOnly: true }, throttled), { code: 'YTDLP_THROTTLED' });
  assert.equal(listProfiles().find(p => p.id === b.id).cooldownUntil, null);
  await assert.rejects(withYoutubeCookies(youtube, policy, throttled), { code: 'YTDLP_THROTTLED', retryAfterMs: 3600000 });
  await assert.rejects(withYoutubeCookies(youtube, policy, throttled), { code: 'YTDLP_THROTTLED' });
  assert.equal(attempts, 2);
  assert.equal((await withYoutubeCookies(youtube, { ...policy, now: () => start + 3600000 }, syntheticOperation)).profileId, b.id);

  const discovery = planDiscovery({ seeded: true, baselineStatus: 'ready', acceptedListingIds: ['aaaaaaaaaaa'],
    acceptedProfileId: a.id, seenVideoIds: ['aaaaaaaaaaa'] }, { entries: [{ videoId: 'bbbbbbbbbbb' }] }, { profileId: b.id });
  assert.equal(discovery.review.reason, 'changed_profile_catalog');
  assert.deepEqual(discovery.candidates, []);

  const previousWarn = console.warn;
  console.warn = () => {};
  try {
    const driveFailure = await withYoutubeCookies(youtube, {
      ids: [b.id], syncDrive: async () => { throw new Error('Drive unavailable'); },
    }, syntheticOperation);
    assert.equal(driveFailure.profileId, b.id);
    const startedAt = Date.now();
    const timedOut = await withYoutubeCookies(youtube, {
      ids: [b.id], syncDrive: () => new Promise(() => {}), syncTimeoutMs: 10,
    }, syntheticOperation);
    assert.equal(timedOut.profileId, b.id);
    assert.ok(Date.now() - startedAt < 500);
  } finally {
    console.warn = previousWarn;
  }
});
