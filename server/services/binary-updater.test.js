import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createFixture } from '../test/helpers.js';

const installed = '#!/bin/sh\necho 2026.01.01\n';
const candidate = '#!/bin/sh\necho 2026.02.02\n';
const digest = content => createHash('sha256').update(content).digest('hex');
const manifest = { version: '2026.02.02', assets: { unix: { name: 'yt-dlp', sha256: digest(candidate) } } };

test('binary updates verify before executing, preserve the prior file and serialize operations', async t => {
  const f = createFixture(t);
  const { installYtdlp, inspectYtdlp, restoreYtdlp } = await import('./binary-updater.js');
  const bin = f.write('bin/yt-dlp', installed);
  chmodSync(bin, 0o751);
  const common = { directory: f.path('bin'), manifest, platform: 'linux', arch: 'x64' };
  const ok = (body = candidate) => ({ statusCode: 200, headers: {}, stream: Readable.from([body]) });
  let executed = 0;
  const unverified = async () => { executed++; return '2026.02.02'; };
  const failed = [
    { request: async () => ok('bad'), smoke: unverified },
    { request: async () => ok(), smoke: async () => '2026.03.03' },
    { request: async () => ({ statusCode: 301, headers: { location: 'http://github.com/file' }, stream: Readable.from([]) }), smoke: unverified },
    { request: async () => ({ statusCode: 302, headers: { location: 'https://github.com/loop' }, stream: Readable.from([]) }), smoke: unverified },
    { request: async () => ({ statusCode: 404, headers: {}, stream: Readable.from([]) }), smoke: unverified },
    { request: async () => ({ statusCode: 200, headers: {}, stream: Readable.from((async function* () { yield 'part'; throw new Error('lost'); })()) }), smoke: unverified },
    { request: async () => { throw new Error('timed out'); }, smoke: unverified },
    { request: async () => ok(), replace: async (from, to) => { if (to === bin) throw new Error('fixture failure'); await rename(from, to); } },
  ];
  for (const options of failed) {
    await assert.rejects(installYtdlp({ ...common, ...options }));
    assert.equal(readFileSync(bin, 'utf8'), installed);
    assert.equal(statSync(bin).mode & 0o777, 0o751);
    assert.deepEqual(readdirSync(common.directory), ['yt-dlp']);
  }
  assert.equal(executed, 0);

  let unlock;
  let entered;
  const inRequest = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { unlock = resolve; });
  const active = installYtdlp({ ...common, request: async url => {
    if (url.hostname === 'github.com') return {
      statusCode: 302, headers: { location: 'https://release-assets.githubusercontent.com/fixture' }, stream: Readable.from([]),
    };
    entered();
    await gate;
    return ok();
  } });
  await inRequest;
  try {
    await assert.rejects(installYtdlp({ ...common, request: async () => { assert.fail('second updater called transport'); } }),
      { code: 'BINARY_UPDATE_BUSY' });
  } finally {
    unlock();
  }
  assert.deepEqual(await active, { changed: true, version: manifest.version });
  assert.equal(readFileSync(bin, 'utf8'), candidate);
  assert.deepEqual(await inspectYtdlp({ directory: common.directory }), {
    success: true, version: '2026.02.02', previousVersion: '2026.01.01',
  });
  assert.deepEqual(await installYtdlp({ ...common, request: async () => { assert.fail('already pinned'); } }),
    { changed: false, version: manifest.version });
  await restoreYtdlp(common);
  assert.equal(readFileSync(bin, 'utf8'), installed);
  assert.equal(statSync(bin).mode & 0o777, 0o751);
  assert.equal(existsSync(f.path('bin/.yt-dlp-update.lock')), false);

  const fresh = f.path('new-bin');
  assert.deepEqual(await installYtdlp({ ...common, directory: fresh, request: async () => ok() }),
    { changed: true, version: manifest.version });
  assert.equal((await inspectYtdlp({ directory: fresh })).previousVersion, null);
  assert.equal(readFileSync(f.path('new-bin/yt-dlp'), 'utf8'), candidate);
});
