import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planOwnedRetention } from './ownership.js';
import { driveJobProperties } from './identity.js';
import { createFixture, loginApp, requestApp } from '../../test/helpers.js';

const watcher = { id: 'fixture', driveFolderId: 'folder', keepFiles: 2, jobs: {} };
function job(id, fileId, rank) {
  return {
    id: `fixture:1:${id}`, watcherId: watcher.id, videoId: id, rank,
    destinationId: 'folder', fileId, phase: 'succeeded',
  };
}
function file(id, fields = {}) {
  return { id, mimeType: 'video/mp4', trashed: false, parents: ['folder'], name: id, ...fields };
}

test('only corroborated managed files count, and legacy files need exact identity and approval', () => {
  const first = job('aaaaaaaaaaa', 'first', 1);
  const latest = job('bbbbbbbbbbb', 'latest', 2);
  const legacy = job('ccccccccccc', 'legacy', 3);
  const w = { ...watcher, jobs: Object.fromEntries([first, latest, legacy].map(item => [item.id, item])) };
  const pages = [
    [
      file('foreign', { mimeType: 'application/pdf' }), file('lookalike', { name: 'ccccccccccc - legacy.mp4' }),
      file('dir', { mimeType: 'application/vnd.google-apps.folder' }), file('trash', { trashed: true }),
      file('shortcut', { mimeType: 'application/vnd.google-apps.shortcut' }),
      file('first', { appProperties: driveJobProperties(first) }),
    ],
    [
      file('other', { appProperties: { watcherId: 'different' } }),
      file('legacy', { name: 'ccccccccccc - legacy.mp4' }),
      file('latest', { appProperties: driveJobProperties(latest) }),
    ],
  ];
  const planned = planOwnedRetention(w, pages.flat(), 1);
  assert.deepEqual(planned.classification.managed.map(entry => entry.id).sort(), ['first', 'latest']);
  assert.deepEqual(planned.classification.adoptable.map(entry => entry.id), ['legacy']);
  assert.equal(planned.classification.unmanagedCount, 4);
  assert.deepEqual(planned.affectedFiles.map(entry => entry.id), ['first']);
  const conflict = file('extra', { appProperties: driveJobProperties(first) });
  const conflicted = planOwnedRetention(w, [...pages.flat(), conflict], 1);
  assert.equal(conflicted.classification.conflictCount, 2);
  assert.deepEqual(conflicted.affectedFiles, []);
});

test('Drive adoption rechecks exact legacy identity and persists an intent before touching properties', async t => {
  const f = createFixture(t);
  const { default: bcrypt } = await import('bcryptjs');
  f.writeJSON('data/settings.json', { users: [{ username: 'fixture', passwordHash: await bcrypt.hash('fake', 4) }] });
  const store = await import('./watchers.js');
  const { createApp } = await import('../../create-app.js');
  const current = store.createWatcher({ type: 'playlist', name: 'legacy', sourceUrl: 'https://youtube.com/playlist?list=PLfixture' });
  store.setDriveFolder(current.id, { id: 'folder', name: 'legacy' });
  store.logUpload(current.id, { videoId: 'ccccccccccc', fileId: 'legacy', fileName: 'ccccccccccc - legacy.mp4' });
  const candidate = file('legacy', { name: 'ccccccccccc - legacy.mp4' });
  let detail = candidate;
  const tags = [];
  const app = createApp({ serveClient: false, log: { info() {}, error() {} } });
  app.locals.driveDestination = {
    connect: () => ({}), read: async () => ({ id: 'folder' }),
    listFiles: async () => [candidate],
    getFile: async () => detail,
    tagFile: async (_, id, properties) => {
      const saved = store.findJob(current.id, 'ccccccccccc');
      assert.equal(saved.adoptionState, 'tagging');
      tags.push({ id, properties });
      detail = { ...detail, appProperties: properties };
    },
  };
  const login = await loginApp(app, 'fixture', 'fake');
  const headers = { cookie: login.headers['set-cookie'][0].split(';')[0], 'x-csrf-token': login.json.csrfToken };
  const path = `/api/gdrive/watchers/${current.id}`;
  const preview = await requestApp(app, path + '/retention', { headers });
  assert.deepEqual(preview.json.adoptable.map(entry => entry.id), ['legacy']);
  assert.deepEqual(tags, []);
  const adopt = (fileIds, configVersion = 1) => requestApp(app, path + '/adopt', {
    method: 'POST', headers, json: { fileIds, configVersion },
  });
  assert.equal((await adopt(['foreign'])).status, 409);
  assert.equal((await adopt(['legacy'], 2)).status, 409);
  detail = { ...candidate, parents: ['other'] };
  assert.equal((await adopt(['legacy'])).status, 409);
  assert.deepEqual(tags, []);
  detail = candidate;
  assert.equal((await adopt(['legacy'])).status, 200);
  assert.equal(tags.length, 1);
  assert.equal(store.findJob(current.id, 'ccccccccccc').adoptionState, 'applied');
});
