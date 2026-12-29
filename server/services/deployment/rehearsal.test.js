import assert from 'node:assert/strict';
import { cpSync, existsSync, lstatSync, readFileSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { test } from 'node:test';
import { createFixture, loginApp, requestApp } from '../../test/helpers.js';

test('offline release drains an admitted transfer and restores the final runtime snapshot', async t => {
  const f = createFixture(t);
  const { default: bcrypt } = await import('bcryptjs');
  const passwordHash = await bcrypt.hash('fake', 4);
  const cookie = '#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t2000000000\tSID\tfake-secret';
  const oldCookiePath = f.write('legacy-input.txt', cookie);
  f.write('data/fixture', 'keep');
  symlinkSync(oldCookiePath, f.path('data/fixture-link'));
  f.writeJSON('settings.json', { users: [{ username: 'fixture', passwordHash }], cookiesPath: oldCookiePath });
  f.writeJSON('data/bastyon-accounts.json', { salt: 'fake', accounts: [{ id: 'fixture', name: 'Example',
    encryptedWif: { iv: '', tag: '', ciphertext: 'synthetic-ciphertext' } }] });
  f.writeJSON('data/bastyon-drafts.json', { drafts: [{ id: 'legacy', status: 'publishing', title: 'Claim to reconcile' }] });
  const migratedWatcher = {
    id: 'legacy-watch', type: 'playlist', name: 'Legacy', accountId: 'fixture',
    sourceUrl: 'https://youtube.com/playlist?list=fixture', checkIntervalMinutes: 15,
    seenVideoIds: ['aaaaaaaaaaa'], seeded: true, dailyLimit: 4, lastCheckAt: 500,
    uploadLog: [{ videoId: 'aaaaaaaaaaa', txid: 'fake-receipt', fileId: 'fake-drive-file', at: Date.now() }],
  };
  f.writeJSON('data/bastyon-watchers.json', { watchers: [migratedWatcher] });
  f.writeJSON('data/gdrive-watchers.json', { watchers: [migratedWatcher] });
  f.write('bin/yt-dlp', '#!/bin/sh\necho 2026.01.01\n');
  f.write('release/client/dist/index.html', '<script src="/assets/app.js"></script>');
  f.write('release/client/dist/assets/app.js', '/* synthetic bundle */');
  const { contract, releaseEligible } = await import('./journal.js');
  f.writeJSON('release/server/services/deployment/contract.json', contract);
  assert.equal(releaseEligible(contract), true);
  assert.equal(releaseEligible({ launcher: contract.launcher, storage: contract.storage }), false);
  const { validateStartup } = await import('./readiness.js');
  const { snapshotRuntime } = await import('./runtime-backup.js');
  const { work } = await import('./drain.js');
  const { createActivation } = await import('./activation.js');
  const { createApp } = await import('../../create-app.js');
  const { migrateLegacySettings } = await import('../settings.js');
  const cookies = await import('../cookie-profiles.js');
  const temp = await import('../temp-jobs.js');
  const transfers = await import('../store.js');
  const accounts = await import('../bastyon/accounts.js');
  const drafts = await import('../bastyon/drafts.js');
  const bastyon = await import('../bastyon/watchers.js');
  const drive = await import('../gdrive-auto/watchers.js');
  const { repairDelivery } = await import('../watchers/repair.js');

  validateStartup({ codeRoot: f.path('release') });
  await snapshotRuntime(f.path('deployment'), 'before-migration');
  assert.equal(existsSync(f.path('deployment/backups/before-migration/complete')), true);
  for (let pass = 0; pass < 2; pass++) {
    migrateLegacySettings();
    cookies.prepareCookieProfiles();
    transfers.prepareTransfers();
    accounts.prepareAccounts();
    drafts.prepareDrafts();
    bastyon.prepareWatchers();
    drive.prepareWatchers();
    temp.tempJobs.recover();
    await repairDelivery({ connect: () => assert.fail('Migration attempted to contact Drive') });
    assert.equal(bastyon.getWatcher('legacy-watch').quotaEvents.length, 1);
    assert.equal(drive.getWatcher('legacy-watch').quotaEvents.length, 1);
    assert.equal(drafts.getDraft('legacy').delivery.phase, 'review');
    assert.equal(accounts.getAccountById('fixture').encryptedWif.ciphertext, 'synthetic-ciphertext');
    assert.equal(cookies.listProfiles().length, 1);
  }
  validateStartup({ codeRoot: f.path('release') });

  const app = createApp({ serveClient: false, log: { info() {}, error() {} } });
  const login = await loginApp(app, 'fixture', 'fake');
  const headers = { cookie: login.headers['set-cookie'][0].split(';')[0], 'x-csrf-token': login.json.csrfToken };
  const dispatch = (url, method, json, opts = {}) => requestApp(app, url, { method, headers: { ...headers, ...opts }, json });
  let entered;
  let resume;
  const start = new Promise(resolve => { entered = resolve; });
  const download = new Promise(resolve => { resume = resolve; });
  app.locals.transferAdapters = {
    download: async (...args) => {
      entered();
      await download;
      return f.write(args.at(-1).outputDir + '/fixture.mp4', 'recoverable-media');
    },
  };
  const live = dispatch('/api/transfer', 'POST', { url: 'https://example.invalid/example.mp4', uploadToDrive: false });
  await start;
  const stages = [];
  const backupHome = f.path('deployment');
  const activate = createActivation({
    work, snapshot: () => snapshotRuntime(backupHome, 'rehearsal'),
    restart: async () => { stages.push('fake restart'); },
  });
  const activation = activate({ directory: 'fixture', hash: 'b'.repeat(40) }, state => stages.push(state.state));
  try {
    assert.deepEqual(stages, ['draining']);
    assert.equal((await dispatch('/api/system/clear-tmp', 'POST')).status, 503);
    assert.equal((await dispatch('/api/system/update-app', 'POST', {}, { origin: 'https://wrong.invalid' })).status, 403);
    assert.equal(existsSync(f.path('deployment/backups/rehearsal/complete')), false);
  } finally {
    resume();
  }
  const result = await live;
  assert.equal(result.status, 200);
  await activation;
  assert.deepEqual(stages, ['draining', 'restarting', 'fake restart']);
  const backup = f.path('deployment/backups/rehearsal');
  assert.equal(statSync(backup).mode & 0o777, 0o700);
  assert.equal(existsSync(backup + '/complete'), true);
  assert.equal(existsSync(backup + '/bin/.yt-dlp-update.lock'), false);
  assert.equal(lstatSync(backup + '/data/fixture-link').isSymbolicLink(), true);
  const copied = f.path('recovered');
  cpSync(backup, copied, { recursive: true });
  const files = JSON.parse(readFileSync(copied + '/data/temp-jobs.json', 'utf8'));
  const job = Object.values(files.jobs).find(item => item.state === 'ready');
  assert.equal(readFileSync(copied + '/tmp-jobs/' + job.id + '/fixture.mp4', 'utf8'), 'recoverable-media');
  const profile = (await import('../settings.js')).loadSettings().cookieProfiles[0];
  assert.equal(existsSync(copied + '/data/cookie-profiles/' + profile.id + '.' + profile.version + '.txt'), true);
  unlinkSync(cookies.versionPath(profile));
  assert.equal(cookies.listProfiles()[0].status, 'unavailable');
  validateStartup({ codeRoot: f.path('release') });
  assert.match(readFileSync(copied + '/bin/yt-dlp', 'utf8'), /2026\.01\.01/);
  assert.equal(JSON.parse(readFileSync(copied + '/data/bastyon-watchers.json', 'utf8')).watchers[0].quotaEvents.length, 1);
  work.resume();
  assert.equal((await dispatch(result.json.downloadUrl, 'GET')).body, 'recoverable-media');
  process.env.ASTRA_WORKERS_PAUSED = '1';
  try {
    const response = await dispatch('/api/bastyon/drafts/legacy/publish', 'POST');
    assert.equal(response.status, 503);
    assert.equal(response.json.code, 'WORKERS_PAUSED');
  } finally {
    delete process.env.ASTRA_WORKERS_PAUSED;
  }
});
