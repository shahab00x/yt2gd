import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFixture, loginApp, requestApp } from '../../test/helpers.js';
import { driveJobProperties } from './identity.js';

test('a keep reduction trashes only the exact previewed and freshly verified file', async t => {
  const f = createFixture(t);
  const { default: bcrypt } = await import('bcryptjs');
  f.writeJSON('data/settings.json', { users: [{ username: 'fixture', passwordHash: await bcrypt.hash('fake', 4) }] });
  const store = await import('./watchers.js');
  const { createApp } = await import('../../create-app.js');
  const w = store.createWatcher({ type: 'playlist', name: 'fixture', keepFiles: 2, sourceUrl: 'https://youtube.com/playlist?list=PLfixture' });
  store.setDriveFolder(w.id, { id: 'folder', name: 'fixture', parentId: 'parent' });
  const files = new Map();
  for (const [videoId, fileId] of [['aaaaaaaaaaa', 'file-first'], ['bbbbbbbbbbb', 'file-latest']]) {
    store.logUpload(w.id, { videoId, fileId });
    files.set(fileId, {
      id: fileId, name: videoId, mimeType: 'video/mp4', trashed: false, parents: ['folder'],
      appProperties: driveJobProperties(store.findJob(w.id, videoId)),
    });
  }
  files.set('foreign', { id: 'foreign', name: 'Not managed', mimeType: 'application/pdf', trashed: false, parents: ['folder'] });
  const changes = [];
  const app = createApp({ serveClient: false, log: { info() {}, error() {} } });
  app.locals.driveDestination = {
    connect: () => ({}), read: async () => ({ id: 'folder' }),
    listFiles: async () => [...files.values()].filter(file => !file.trashed),
    getFile: async (_, id) => files.get(id),
    trashFile: async (_, id) => { changes.push(id); files.get(id).trashed = true; },
  };
  const login = await loginApp(app, 'fixture', 'fake');
  const headers = { cookie: login.headers['set-cookie'][0].split(';')[0], 'x-csrf-token': login.json.csrfToken };
  const path = `/api/gdrive/watchers/${w.id}`;
  const request = (suffix, method, json) => requestApp(app, path + suffix, { method, headers, json });
  const preview = await request('/preview', 'POST', { action: 'edit', patch: { keepFiles: 1 } });
  assert.deepEqual(preview.json.affectedFiles.map(item => item.id), ['file-first']);
  assert.deepEqual(changes, []);
  assert.equal((await request('', 'PUT', { keepFiles: 1 })).status, 409);
  const apply = await request('', 'PUT', { keepFiles: 1, confirmationToken: preview.json.confirmationToken });
  assert.equal(apply.status, 200);
  assert.deepEqual(changes, ['file-first']);
  assert.equal(files.get('foreign').trashed, false);
  assert.equal(files.get('file-latest').trashed, false);
  assert.equal(store.getWatcher(w.id).retentionApproval, null);
  assert.equal((await request('', 'PUT', { keepFiles: 1, confirmationToken: preview.json.confirmationToken })).status, 409);
});
