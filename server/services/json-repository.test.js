import assert from 'node:assert/strict';
import { rmSync, statSync } from 'node:fs';
import { test } from 'node:test';
import { createFixture, requestApp } from '../test/helpers.js';
import { createJsonRepository, isRecord } from './json-repository.js';

test('new stores, existing data and interrupted atomic writes retain a complete version', t => {
  const f = createFixture(t);
  const path = f.path('data/example.json');
  let failure;
  const open = () => createJsonRepository({
    path, defaults: () => ({ entries: [] }),
    validate: value => isRecord(value) && Array.isArray(value.entries),
    fault(stage, target) {
      if (target === path && failure === stage) throw new Error('private text');
    },
  });
  const store = open();
  assert.deepEqual(store.read(), { entries: [] });
  assert.equal(f.exists('data/example.json'), false);
  store.mutate(value => { value.entries.push('old'); });
  assert.equal(statSync(path).mode & 0o777, 0o600);

  failure = 'beforeRename';
  assert.throws(() => store.mutate(value => { value.entries.push('new'); }), {
    code: 'STORE_UNAVAILABLE', details: { store: 'example.json' },
  });
  assert.deepEqual(open().read().entries, ['old']);
  failure = 'afterRename';
  assert.throws(() => store.mutate(value => { value.entries.push('new'); }), { code: 'STORE_UNAVAILABLE' });
  assert.deepEqual(open().read().entries, ['old', 'new']);

  failure = undefined;
  const writerA = open();
  const writerB = open();
  writerA.mutate(value => { value.entries.push('A'); });
  writerB.mutate(value => { value.entries.push('B'); });
  assert.deepEqual(open().read().entries, ['old', 'new', 'A', 'B']);
  rmSync(path);
  assert.throws(() => open().read(), { code: 'STORE_UNAVAILABLE' });
});

test('malformed, wrong-shape and future stores cannot be overwritten', t => {
  const f = createFixture(t);
  const file = 'data/keep.json';
  const store = createJsonRepository({
    path: f.path(file), defaults: () => ({ items: [] }),
    validate: value => isRecord(value) && Array.isArray(value.items),
  });
  for (const raw of ['{"private-sentinel', '[]', '{"schemaVersion":999,"items":[]}']) {
    f.write(file, raw);
    assert.throws(() => store.replace({ items: [] }), err => {
      assert.equal(err.code, 'STORE_UNAVAILABLE');
      assert.doesNotMatch(err.message, /private-sentinel/);
      return true;
    });
    assert.equal(f.read(file), raw);
  }
});

test('persistence migration is repeatable and bad stores stop HTTP writes and dependent work', async t => {
  const f = createFixture(t);
  const { default: bcrypt } = await import('bcryptjs');
  f.writeJSON('settings.json', { users: [{ username: 'fixture', passwordHash: await bcrypt.hash('fake', 4) }], preserved: 'legacy field' });
  f.writeJSON('data/transfers.json', { tr_fixture: { id: 'tr_fixture', status: 'paused_user', batchIndex: 4 } });
  f.writeJSON('data/bastyon-accounts.json', { salt: 'fixture', accounts: [{ id: 'account', name: 'fixture', encryptedWif: { iv: 'fake-iv', tag: 'fake-tag', ciphertext: 'fake-ciphertext' } }] });
  f.writeJSON('data/bastyon-drafts.json', { drafts: [{ id: 'draft', status: 'publishing', title: 'legacy post' }] });

  const { migrateLegacySettings, loadSettings } = await import('./settings.js');
  const { getTransfers, prepareTransfers } = await import('./store.js');
  const { loadStore, prepareAccounts } = await import('./bastyon/accounts.js');
  const { listDrafts, prepareDrafts } = await import('./bastyon/drafts.js');
  for (let i = 0; i < 2; i++) {
    migrateLegacySettings();
    prepareTransfers();
    prepareAccounts();
    prepareDrafts();
    assert.equal(loadSettings().preserved, 'legacy field');
    assert.equal(getTransfers().tr_fixture.batchIndex, 4);
    assert.equal(loadStore().accounts[0].encryptedWif.ciphertext, 'fake-ciphertext');
    assert.equal(listDrafts()[0].status, 'publishing');
  }
  const { createApp } = await import('../create-app.js');
  const app = createApp({ serveClient: false, log: { info() {}, error() {} } });
  const login = await requestApp(app, '/api/auth/login', { method: 'POST', json: { username: 'fixture', password: 'fake' } });
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  f.write('data/transfers.json', '{"fixture-sensitive');
  const transfer = await requestApp(app, '/api/transfer', { method: 'POST', headers: { cookie }, json: { url: 'https://example.invalid/fixture' } });
  assert.equal(transfer.status, 503);
  assert.equal(transfer.json.code, 'STORE_UNAVAILABLE');
  assert.doesNotMatch(transfer.body, /fixture-sensitive/);
  assert.equal(f.exists('tmp'), false);
  f.write('data/settings.json', '{"bad');
  const auth = await requestApp(app, '/api/auth/login', { method: 'POST', json: { username: 'fixture', password: 'fake' } });
  assert.equal(auth.status, 503);
  assert.equal(auth.json.code, 'STORE_UNAVAILABLE');
});
