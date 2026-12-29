import assert from 'node:assert/strict';
import { symlinkSync } from 'node:fs';
import { test } from 'node:test';
import { createFixture, loginApp, requestApp } from '../test/helpers.js';

test('temporary jobs are isolated and sweep only expired terminal data without leases', async t => {
  const f = createFixture(t);
  const { createTempJobs, RETAIN_DOWNLOAD_MS } = await import('./temp-jobs.js');
  let now = Date.now();
  let failRemove = false;
  const jobs = createTempJobs({ now: () => now, remove(path) {
    if (failRemove) throw new Error('busy');
    return import('node:fs/promises').then(fs => fs.rm(path, { recursive: true, force: true }));
  } });
  const first = jobs.create('first');
  const second = jobs.create('second');
  const a = f.write(first.directory + '/same.mp4', 'first');
  const b = f.write(second.directory + '/same.mp4', 'second');
  const download = jobs.retain(first.id, a);
  jobs.retain(second.id, b);
  assert.notEqual(first.directory, second.directory);
  assert.throws(() => jobs.openArtifact(download.id, 'second'), { code: 'TEMP_NOT_FOUND' });
  const lease = jobs.openArtifact(download.id, 'first');
  assert.equal(lease.path, a);
  const paused = jobs.create('first');
  jobs.mark(paused.id, 'paused');
  f.write(paused.directory + '/parts', 'torrent resume');
  const stranded = jobs.create('first');
  const foreign = f.write('tmp/foreign/never', 'other');
  const staging = f.write('data/bastyon-staging/fixture/file', 'draft');
  symlinkSync(foreign, stranded.directory + '/redirect');
  assert.throws(() => jobs.retain(stranded.id, stranded.directory + '/redirect'), { code: 'TEMP_UNSAFE' });
  jobs.recover();
  assert.equal(jobs.get(stranded.id).state, 'uncertain');
  now += RETAIN_DOWNLOAD_MS - 1;
  assert.equal((await jobs.sweep()).removed, 0);
  now += 2;
  failRemove = true;
  assert.equal((await jobs.sweep()).failed, 1);
  failRemove = false;
  const result = await jobs.sweep();
  assert.equal(result.removed, 1);
  assert.equal(f.exists(lease.path), true);
  lease.release();
  assert.equal((await jobs.sweep()).removed, 1);
  for (const path of [foreign, staging, paused.directory + '/parts']) assert.equal(f.exists(path), true);


await t.test('browser artifacts can be downloaded again after a partial response and cannot cross owners', async () => {
  const { default: bcrypt } = await import('bcryptjs');
  const passwordHash = await bcrypt.hash('fake', 4);
  f.writeJSON('data/settings.json', { users: [{ username: 'one', passwordHash }, { username: 'two', passwordHash }] });
  const { createApp } = await import('../create-app.js');
  const { tempJobs } = await import('./temp-jobs.js');
  const app = createApp({ serveClient: false, log: { info() {}, error() {} } });
  app.locals.transferAdapters = { download: async (_, __, ___, ____, _____, ______, _______, ________, _________, __________, ___________, { outputDir }) =>
    f.write(outputDir + '/fixture.mp4', 'download-fixture') };
  const headersFor = async user => {
    const login = await loginApp(app, user, 'fake');
    return { cookie: login.headers['set-cookie'][0].split(';')[0], 'x-csrf-token': login.json.csrfToken };
  };
  const one = await headersFor('one');
  const two = await headersFor('two');
  const create = headers => requestApp(app, '/api/transfer', { method: 'POST', headers,
    json: { url: 'https://example.invalid/file.mp4', uploadToDrive: false } });
  const otherResult = await create(two);
  const result = await create(one);
  assert.equal(result.status, 200);
  assert.notEqual(result.json.downloadUrl, otherResult.json.downloadUrl);
  assert.doesNotMatch(result.json.downloadUrl, /fixture/);
  const url = result.json.downloadUrl;
  assert.equal((await requestApp(app, url, { headers: two })).status, 404);
  const part = await requestApp(app, url, { headers: { ...one, range: 'bytes=0-3' } });
  assert.equal(part.status, 206);
  assert.equal(part.body, 'down');
  assert.equal((await requestApp(app, url, { headers: one })).body, 'download-fixture');
  assert.equal((await requestApp(app, url, { headers: one })).body, 'download-fixture');
  assert.equal((await requestApp(app, url, { headers: one, headersOnly: true })).status, 200);
  assert.equal((await requestApp(app, url, { headers: one })).body, 'download-fixture');
  app.locals.transferAdapters.upload = async () => ({ id: 'fixture', name: 'fixture' });
  const artifactId = url.split('/').at(-1);
  assert.equal((await requestApp(app, '/api/system/upload-files', { method: 'POST', headers: two, json: { artifactId } })).status, 404);
  assert.equal((await requestApp(app, '/api/system/upload-files', { method: 'POST', headers: one, json: { targetName: '../foreign' } })).status, 404);
  assert.equal((await requestApp(app, '/api/system/upload-files', { method: 'POST', headers: one, json: { artifactId } })).status, 200);

  let seenBatch;
  let directory;
  app.locals.transferAdapters = {
    download: async (_, __, ___, ____, _____, ______, _______, ________, complete, index, ___________, options) => {
      if (!directory) directory = options.outputDir;
      assert.equal(options.outputDir, directory);
      assert.equal(index, seenBatch === undefined ? 0 : 1);
      seenBatch = index;
      const file = f.write(options.outputDir + '/batch.mp4', 'batch fixture');
      if (index === 0) {
        await complete({ dir: options.outputDir, files: [file], totalBatches: 2, batchIndex: 0, name: 'fixture' });
        return { batchPaused: true, torrentName: 'fixture' };
      }
      return { completed: true, torrentName: 'fixture' };
    },
    uploadFolder: async () => ({ id: 'mock', name: 'mock' }),
  };
  const magnet = 'magnet:?xt=urn:btih:' + 'a'.repeat(40);
  const transfer = await requestApp(app, '/api/transfer', { method: 'POST', headers: one,
    json: { url: magnet, torrentMode: 'folder' } });
  assert.equal(transfer.status, 200);
  const transfers = await import('./store.js');
  const [interruptedId] = Object.keys(transfers.getTransfers());
  transfers.updateTransferStatus(interruptedId, 'uploading', { nextBatchIndex: 0, batchState: 'uploading' });
  tempJobs.recover();
  transfers.recoverTransfers(tempJobs);
  const list = await requestApp(app, '/api/transfer/list', { headers: one });
  const [[resumeId, resumed]] = Object.entries(list.json);
  assert.equal(resumed.nextBatchIndex, 1);
  assert.equal((await requestApp(app, '/api/transfer', { method: 'POST', headers: two, json: { url: magnet, resumeId } })).status, 404);
  assert.equal((await requestApp(app, '/api/transfer', { method: 'POST', headers: one, json: { url: magnet, resumeId } })).status, 200);
  assert.equal(seenBatch, 1);
});

});
