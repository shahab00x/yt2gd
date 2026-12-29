import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFixture, loginApp, requestApp } from '../../test/helpers.js';

test('previews literal text without delivery, then creates, edits and retries with the same editable post', async t => {
  const f = createFixture(t);
  const { default: bcrypt } = await import('bcryptjs');
  f.writeJSON('data/settings.json', { users: [{ username: 'fixture', passwordHash: await bcrypt.hash('fake', 4) }] });
  f.writeJSON('data/bastyon-accounts.json', { salt: '', accounts: [{
    id: 'fixture', name: 'Fixture', encryptedWif: { iv: '', tag: '', ciphertext: '' },
  }] });
  const { createApp } = await import('../../create-app.js');
  const watchers = await import('./watchers.js');
  const drafts = await import('./drafts.js');
  const { runWatcherCheck } = await import('./scheduler.js');
  const app = createApp({ serveClient: false, log: { info() {}, error() {} } });
  const login = await loginApp(app, 'fixture', 'fake');
  const headers = { cookie: login.headers['set-cookie'][0].split(';')[0], 'x-csrf-token': login.json.csrfToken };
  const root = '/api/bastyon/watchers';
  const call = (path, method, json) => requestApp(app, path, { method, headers, json });
  const postOptions = { includeDescription: false, includeOrigin: true, includeVideoTags: false,
    originPosition: 'before', originTemplate: '<img src=x> {title} & {url}', defaultTags: 'First, first' };
  const metadata = { title: '"فارسی 😺"', description: 'Copied', videoId: 'bbbbbbbbbbb', tags: ['source'] };

  const preview = await call(root + '/preview-text', 'POST', { settings: postOptions, metadata });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.message, '<img src=x> "فارسی 😺" & https://www.youtube.com/watch?v=bbbbbbbbbbb');
  assert.deepEqual(preview.json.tags, ['First']);
  assert.ok(preview.json.bytes > 0);
  assert.equal(preview.json.limit, 60_000);
  assert.equal(watchers.listWatchers().length, 0);
  assert.equal(drafts.listDrafts().length, 0);
  assert.equal((await call(root + '/preview-text', 'POST', { settings: { originTemplate: '{bad}' }, metadata })).status, 400);
  assert.equal((await requestApp(app, root + '/preview-text', { method: 'POST', headers: { cookie: headers.cookie } })).status, 403);

  const created = await call(root, 'POST', {
    type: 'playlist', name: 'fixture', accountId: 'fixture', sourceUrl: 'https://youtube.com/playlist?list=fixture', ...postOptions,
  });
  assert.equal(created.status, 201);
  const id = created.json.watcher.id;
  const edited = await call(root + '/' + id, 'PUT', { includeOrigin: false, includeDescription: true });
  assert.equal(edited.status, 200);
  assert.equal(edited.json.watcher.includeOrigin, false);
  assert.equal(edited.json.watcher.originTemplate, postOptions.originTemplate);

  const baseline = { videoId: 'aaaaaaaaaaa' };
  let entries = [baseline];
  let downloads = 0;
  let deliveries = 0;
  const options = {
    fetchListing: async () => ({ entries }),
    isUnlocked: () => true,
    getAccount: () => ({ id: 'fixture' }),
    downloadVideo: async (_, { outputDir }) => {
      downloads++;
      return { ...metadata, filePath: f.write(outputDir + '/fake.mp4', 'synthetic') };
    },
    publishVideo: async draftId => {
      deliveries++;
      const draft = drafts.getDraft(draftId);
      if (deliveries === 1) {
        assert.equal(draft.description, 'Copied');
        const { VaultLockedError } = await import('./vault.js');
        throw new VaultLockedError();
      }
      assert.equal(draft.description, 'Saved edit');
      assert.deepEqual(draft.tags, ['edited']);
      return { txid: 'fixture-receipt' };
    },
  };
  await runWatcherCheck(id, options);
  entries = [baseline, metadata];
  await runWatcherCheck(id, options);
  const job = watchers.findJob(id, metadata.videoId);
  assert.equal(job.phase, 'staged');
  const draftPath = '/api/bastyon/drafts/' + job.draftId;
  const draft = await call(draftPath, 'GET');
  const savedOptionsPreview = await call(root + '/preview-text', 'POST', { settings: edited.json.watcher, metadata });
  assert.equal(draft.json.draft.description, savedOptionsPreview.json.message);
  const saved = await call(draftPath, 'PUT', { description: 'Saved edit', tags: ['edited'] });
  assert.equal(saved.status, 200);
  await runWatcherCheck(id, options);
  assert.equal(watchers.findJob(id, metadata.videoId).txid, 'fixture-receipt');
  assert.equal(deliveries, 2);
  assert.equal(downloads, 1);
});
