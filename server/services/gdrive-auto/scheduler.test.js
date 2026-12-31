/**
 * Integration-ish scheduler tests with an isolated watcher store and mocked
 * YouTube/Drive pipeline. No network or real Drive access is used.
 *
 * Run: node --test server/services/gdrive-auto/scheduler.test.js
 */

import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const DATA_DIR = mkdtempSync(join(tmpdir(), 'yt2gd-gdrive-auto-'));
process.env.GDRIVE_AUTO_DATA_DIR = DATA_DIR;
process.env.YT2GD_RUNTIME_ROOT = DATA_DIR;

const watchers = await import('./watchers.js');
const { runWatcherCheck } = await import('./scheduler.js');
const { driveJobProperties } = await import('./identity.js');

const WATCHERS_FILE = join(DATA_DIR, 'gdrive-watchers.json');
let seq = 0;

beforeEach(() => {
  writeFileSync(WATCHERS_FILE, '{"schemaVersion":2,"watchers":[]}');
});

after(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
});

function makeWatcher(overrides = {}) {
  return watchers.createWatcher({
    type: 'channel',
    name: `test-watcher-${++seq}`,
    sourceUrl: 'https://www.youtube.com/@testchannel/videos',
    format: 'video',
    quality: 'best',
    audioLanguage: 'original',
    checkIntervalMinutes: 15,
    keepFiles: 2,
    initialMode: 'latest',
    ...overrides,
  });
}

function entry(id, timestamp, title = id) {
  return {
    videoId: id,
    url: `https://www.youtube.com/watch?v=${id}&list=PLexample`,
    title,
    timestamp,
    liveStatus: null,
  };
}

const A = 'aaaaaaaaaaa';
const B = 'bbbbbbbbbbb';
const C = 'ccccccccccc';
const D = 'ddddddddddd';
const E = 'eeeeeeeeeee';

function makeDeps({
  entries,
  reason = 'schedule',
  now = Date.now,
  filteredLiveIds = [],
  existingFiles = [],
  uploadImpl = null,
  downloadImpl = null,
  fetchDateImpl = null,
  pruneImpl = null,
  ensureFolderImpl = null,
  listFolderFilesImpl = null,
} = {}) {
  const calls = { downloads: [], uploads: [], dates: [], prunes: [], lists: 0 };
  let fileCounter = 0;

  const deps = {
    reason, now,
    fetchListing: async () => ({ entries, filteredLiveIds }),
    fetchDate: async (url, options) => {
      calls.dates.push({ url, options });
      return fetchDateImpl ? fetchDateImpl(url) : '29990101';
    },
    downloadVideo: async (url, options) => {
      calls.downloads.push({ url, options });
      if (downloadImpl) return downloadImpl(url, options);
      const filePath = join(options.outputDir, 'Downloaded video.mp4');
      writeFileSync(filePath, 'fake-media');
      return { filePath, title: 'Downloaded video' };
    },
    getDrive: () => ({ mockDrive: true }),
    ensureFolder: async (drive, folderName) => {
      if (ensureFolderImpl) return ensureFolderImpl(drive, folderName);
      return { id: 'folder-1', name: folderName, webViewLink: 'https://drive.example/folder-1' };
    },
    readFolder: async (_, id, parentId) => ({ id, parentId: parentId || 'fixture-parent' }),
    listFolderFiles: async () => {
      calls.lists += 1;
      return listFolderFilesImpl ? listFolderFilesImpl() : existingFiles;
    },
    uploadFile: async (drive, filePath, folderId, remoteName, _progress, _signal, options) => {
      calls.uploads.push({ drive, filePath, folderId, remoteName, options });
      if (uploadImpl) return uploadImpl({ drive, filePath, folderId, remoteName, options });
      fileCounter += 1;
      return { id: `uploaded-file-${fileCounter}`, name: remoteName, webViewLink: 'https://drive.example/file' };
    },
    pruneFolder: async (drive, folderId, keepFiles, options = {}) => {
      calls.prunes.push({ drive, folderId, keepFiles, options });
      if (pruneImpl) return pruneImpl({ drive, folderId, keepFiles, options });
      return { deleted: 0, kept: existingFiles.length, errors: [] };
    },
  };

  return { deps, calls };
}

test('first check (latest) uploads only the newest existing video and seeds the rest', async () => {
  const w = makeWatcher({ keepFiles: 3 });
  const entries = [entry(C, 100), entry(A, 300), entry(B, 200)];
  const { deps, calls } = makeDeps({ entries });

  const result = await runWatcherCheck(w.id, deps);

  assert.equal(result.uploaded.length, 1);
  assert.equal(result.uploaded[0].videoId, A);
  assert.equal(calls.downloads.length, 1);
  // A playlist parameter on the listing URL must not reach the downloader.
  assert.equal(calls.downloads[0].url, `https://www.youtube.com/watch?v=${A}`);
  assert.equal(calls.dates.length, 0, 'first check must not apply the creation-date cutoff');

  const afterW = watchers.getWatcher(w.id);
  assert.equal(afterW.seeded, true);
  for (const id of [A, B, C]) assert.ok(afterW.seenVideoIds.includes(id));
  assert.equal(afterW.uploadLog.length, 1);
  assert.equal(afterW.uploadLog[0].videoId, A);
});

test('first check (future) only seeds and never calls YouTube download or Drive', async () => {
  const w = makeWatcher({ initialMode: 'future' });
  const { deps, calls } = makeDeps({
    entries: [entry(A, 300), entry(B, 200)],
    filteredLiveIds: [C],
  });

  const result = await runWatcherCheck(w.id, deps);

  assert.equal(result.seeded, true);
  assert.equal(result.uploaded.length, 0);
  assert.equal(calls.downloads.length, 0);
  assert.equal(calls.lists, 0);

  const afterW = watchers.getWatcher(w.id);
  assert.equal(afterW.seeded, true);
  for (const id of [A, B, C]) assert.ok(afterW.seenVideoIds.includes(id));
});

test('normal check persists older candidates while uploading the highest-ranked available jobs', async () => {
  const w = makeWatcher({ keepFiles: 2 });
  watchers.markSeeded(w.id, []);
  const entries = [entry(C, 300), entry(E, 100), entry(A, 500), entry(D, 200), entry(B, 400)];
  const files = [];
  const { deps, calls } = makeDeps({
    entries, existingFiles: files,
    uploadImpl: async ({ folderId, remoteName, options }) => {
      const file = {
        id: 'file-' + options.appProperties.videoId, name: remoteName, parents: [folderId],
        mimeType: 'video/mp4', trashed: false, appProperties: options.appProperties,
      };
      files.push(file);
      return file;
    },
  });

  const result = await runWatcherCheck(w.id, deps);

  assert.deepEqual(calls.dates.map(d => d.url.slice(-11)), [A, B]);
  assert.equal(result.uploaded.length, 2);
  assert.equal(result.skippedBacklog, 0);
  for (const id of [C, D, E]) assert.equal(watchers.findJob(w.id, id).phase, 'pending');
  assert.deepEqual(
    calls.downloads.map((d) => d.url),
    [`https://www.youtube.com/watch?v=${A}`, `https://www.youtube.com/watch?v=${B}`],
  );
  const afterW = watchers.getWatcher(w.id);
  for (const id of [A, B, C, D, E]) assert.ok(afterW.seenVideoIds.includes(id));

  const next = await runWatcherCheck(w.id, deps);
  assert.equal(next.skippedBacklog, 3);
  assert.equal(calls.dates.length, 2);
  assert.equal(calls.downloads.length, 2);
  assert.equal(calls.uploads.length, 2);
});

test('a pinned Drive watcher stops after the newest batch even when date checks fail', async () => {
  const w = makeWatcher({ keepFiles: 2 });
  watchers.markSeeded(w.id, [E]);
  watchers.setDriveFolder(w.id, { id: 'folder-1', name: 'test' });
  const { deps, calls } = makeDeps({
    entries: [entry(A, 500), entry(B, 400), entry(C, 300), entry(D, 200), entry(E, 100)],
    fetchDateImpl: url => {
      if (url.endsWith(A)) throw new Error('metadata unavailable');
      return '20000101';
    },
  });
  await runWatcherCheck(w.id, deps);
  assert.deepEqual(calls.dates.map(d => d.url.slice(-11)), [A, B]);
  assert.equal(calls.downloads.length, 0);
  assert.equal(calls.uploads.length, 0);
  assert.equal(watchers.findJob(w.id, A).phase, 'retry_wait');
  assert.equal(watchers.findJob(w.id, B).phase, 'excluded');
  for (const id of [C, D]) assert.equal(watchers.findJob(w.id, id).phase, 'pending');
});

test('legacy channel reports a blocked date lookup and resumes without losing the new video', async () => {
  // Shape written by the pre-Astra scheduler, including a pinned folder without a parent ID.
  const legacy = {
    id: 'legacy', name: 'legacy', enabled: true, type: 'channel',
    sourceUrl: 'https://www.youtube.com/@fixture/videos', seeded: true,
    seenVideoIds: [A], maxEntriesSeen: 1, createdAt: Date.now() - 60_000,
    uploadLog: [{ videoId: A, fileId: 'old-file', at: Date.now() }],
    driveFolderId: 'folder-1', keepFiles: 1, checkIntervalMinutes: 15,
  };
  writeFileSync(WATCHERS_FILE, JSON.stringify({ watchers: [legacy] }));
  watchers.prepareWatchers();
  const entries = [entry(B, 200), entry(A, 100)];
  const first = makeDeps({ entries, fetchDateImpl: () => {
    throw Object.assign(new Error('private diagnostic'), { code: 'YTDLP_ACCESS' });
  } });
  const result = await runWatcherCheck(legacy.id, first.deps);
  assert.equal(first.calls.downloads.length, 0);
  const blocked = watchers.getWatcher(legacy.id);
  assert.equal(blocked.lastStatus, 'error');
  assert.match(blocked.lastError, /YTDLP_ACCESS/);
  assert.doesNotMatch(blocked.lastError, /private diagnostic/);
  assert.equal(result.warnings[0], blocked.lastError);
  const retryAt = watchers.findJob(legacy.id, B).nextAttemptAt;
  const second = makeDeps({ entries, now: () => retryAt });
  await runWatcherCheck(legacy.id, second.deps);
  assert.equal(second.calls.uploads.length, 1);
  assert.equal(second.calls.uploads[0].options.appProperties.videoId, B);
  assert.equal(watchers.getWatcher(legacy.id).lastStatus, 'ok');
});

test('YouTube rate limiting interrupts the batch and leaves remaining videos untouched', async () => {
  const w = makeWatcher({ keepFiles: 3 });
  watchers.markSeeded(w.id, [D]);
  const start = Date.now();
  const { deps, calls } = makeDeps({
    entries: [entry(A, 400), entry(B, 300), entry(C, 200), entry(D, 100)],
    now: () => start,
    fetchDateImpl: () => {
      throw Object.assign(new Error('limited'), { code: 'YTDLP_THROTTLED', retryAfterMs: 3600000 });
    },
  });
  await runWatcherCheck(w.id, deps);
  assert.equal(calls.dates.length, 1);
  assert.equal(calls.downloads.length, 0);
  assert.equal(watchers.findJob(w.id, A).nextAttemptAt, start + 3600000);
  assert.equal(watchers.findJob(w.id, B).phase, 'pending');
});

test('a manual replacement uploads without pruning a mixed folder', async () => {
  const w = makeWatcher({ keepFiles: 2 });
  watchers.markSeeded(w.id, []);
  watchers.setDriveFolder(w.id, { id: 'folder-1', name: 'test' });
  watchers.logUpload(w.id, { videoId: A, fileId: 'old-file', title: 'known earlier upload' });
  const existingFiles = [
    {
      id: 'old-file',
      name: `${A} - previous upload.mp4`,
      mimeType: 'video/mp4',
      createdTime: '2026-01-01T00:00:00Z',
    },
    { id: 'foreign-pdf', name: 'Notes.pdf', mimeType: 'application/pdf' },
    { id: 'unrelated-video', name: 'Family.mp4', mimeType: 'video/mp4' },
  ];
  const { deps, calls } = makeDeps({
    entries: [entry(A, 300), entry(B, 200)],
    existingFiles,
    reason: 'manual',
  });

  const result = await runWatcherCheck(w.id, deps);

  assert.equal(result.skippedExisting, 0);
  assert.equal(result.uploaded.length, 1);
  assert.equal(calls.downloads.length, 1);
  assert.equal(calls.downloads[0].url, `https://www.youtube.com/watch?v=${B}`);
  assert.equal(result.pruned, 0);
  assert.equal(calls.prunes.length, 0);
  assert.equal(watchers.getWatcher(w.id).driveFileCount, existingFiles.length + 1);
  assert.equal(calls.uploads.length, 1);
});

test('a failed latest baseline delivery retries the same persisted job after further discovery', async () => {
  const w = makeWatcher({ keepFiles: 2 });
  const entries = [entry(A, 300), entry(B, 200), entry(C, 100)];
  const start = Date.now();
  const first = makeDeps({
    entries, now: () => start,
    uploadImpl: async () => { throw new Error('GOOGLE_DRIVE_QUOTA_EXCEEDED'); },
  });
  const result1 = await runWatcherCheck(w.id, first.deps);
  assert.equal(result1.failed.length, 1);
  let afterW = watchers.getWatcher(w.id);
  assert.equal(afterW.seeded, true);
  assert.ok(afterW.seenVideoIds.includes(A));
  const baselineId = watchers.findJob(w.id, A).id;
  assert.equal(watchers.findJob(w.id, A).phase, 'retry_wait');
  assert.ok(afterW.seenVideoIds.includes(B));
  assert.ok(afterW.seenVideoIds.includes(C));

  const retryAt = watchers.findJob(w.id, A).nextAttemptAt;
  assert.ok(retryAt >= start + 60_000 && retryAt <= start + 66_000);
  const second = makeDeps({ entries: [entry(D, 400), ...entries], now: () => retryAt });
  const result2 = await runWatcherCheck(w.id, second.deps);
  assert.equal(result2.uploaded.length, 1);
  assert.equal(result2.uploaded[0].videoId, A);
  assert.equal(second.calls.dates.length, 0, 'retry of the first-check path must bypass the date cutoff');
  afterW = watchers.getWatcher(w.id);
  assert.equal(afterW.seeded, true);
  assert.equal(watchers.findJob(w.id, A).id, baselineId);
  assert.equal(watchers.findJob(w.id, D).phase, 'pending');
});

test('a listing beyond the old cap retains all seen IDs through an identical poll', async () => {
  const ids = Array.from({ length: 12001 }, (_, i) => String(i).padStart(11, '0'));
  const entries = ids.map((id, i) => entry(id, 1_000_000 - i));
  const w = makeWatcher({ keepFiles: 2 });

  const first = makeDeps({ entries });
  const result1 = await runWatcherCheck(w.id, first.deps);
  assert.equal(result1.uploaded.length, 1);
  assert.equal(result1.uploaded[0].videoId, ids[0]);

  const afterFirst = watchers.getWatcher(w.id);
  assert.equal(afterFirst.seenVideoIds.length, ids.length);
  assert.ok(afterFirst.seenVideoIds.includes(ids.at(-1)));

  const second = makeDeps({ entries });
  const result2 = await runWatcherCheck(w.id, second.deps);
  assert.equal(result2.new, 0);
  assert.equal(result2.uploaded.length, 0);
  assert.equal(second.calls.downloads.length, 0);
});

test('channel creation-date cutoff skips older candidates; playlist watchers do not apply it', async () => {
  const channel = makeWatcher({ type: 'channel', keepFiles: 2 });
  watchers.markSeeded(channel.id, []);
  const channelDeps = makeDeps({
    entries: [entry(A, 300), entry(B, 200)],
    fetchDateImpl: (url) => (url.includes(A) ? '20000101' : '29990101'),
  });
  const channelResult = await runWatcherCheck(channel.id, channelDeps.deps);
  assert.equal(channelResult.skippedByDate, 1);
  assert.equal(channelResult.uploaded.length, 1);
  assert.equal(channelDeps.calls.downloads[0].url, `https://www.youtube.com/watch?v=${B}`);

  const playlist = makeWatcher({
    type: 'playlist',
    sourceUrl: 'https://www.youtube.com/playlist?list=PL123',
    keepFiles: 2,
  });
  watchers.markSeeded(playlist.id, []);
  const playlistDeps = makeDeps({
    entries: [entry(A, 300), entry(B, 200)],
    fetchDateImpl: () => '20000101',
  });
  const playlistResult = await runWatcherCheck(playlist.id, playlistDeps.deps);
  assert.equal(playlistResult.skippedByDate, 0);
  assert.equal(playlistDeps.calls.dates.length, 0);
  assert.equal(playlistResult.uploaded.length, 2);
});

test('an over-full folder is not pruned when the new upload fails (quota safety)', async () => {
  const w = makeWatcher({ keepFiles: 2 });
  watchers.markSeeded(w.id, [A]);
  watchers.setDriveFolder(w.id, { id: 'folder-1', name: 'test', webViewLink: 'https://drive.example/folder-1' });
  const existingFiles = [
    { id: 'f1', name: 'one.mp4', mimeType: 'video/mp4', createdTime: '2026-01-01T00:00:00Z' },
    { id: 'f2', name: 'two.mp4', mimeType: 'video/mp4', createdTime: '2026-01-02T00:00:00Z' },
    { id: 'f3', name: 'three.mp4', mimeType: 'video/mp4', createdTime: '2026-01-03T00:00:00Z' },
    { id: 'f4', name: 'four.mp4', mimeType: 'video/mp4', createdTime: '2026-01-04T00:00:00Z' },
  ];
  const { deps, calls } = makeDeps({
    entries: [entry(B, 200)],
    existingFiles,
    uploadImpl: async () => { throw new Error('GOOGLE_DRIVE_QUOTA_EXCEEDED'); },
  });

  const result = await runWatcherCheck(w.id, deps);

  assert.equal(result.failed.length, 1);
  assert.equal(result.uploaded.length, 0);
  assert.equal(result.pruned, 0);
  assert.equal(calls.prunes.length, 0, 'old files must survive a failed upload');
});

test('an idle check leaves an over-full watcher Drive folder intact', async () => {
  const w = makeWatcher({ keepFiles: 2 });
  watchers.markSeeded(w.id, [A]);
  watchers.setDriveFolder(w.id, { id: 'folder-1', name: 'test', webViewLink: 'https://drive.example/folder-1' });
  const existingFiles = [
    { id: 'f1', name: 'one.mp4', mimeType: 'video/mp4', createdTime: '2026-01-01T00:00:00Z' },
    { id: 'f2', name: 'two.mp4', mimeType: 'video/mp4', createdTime: '2026-01-02T00:00:00Z' },
    { id: 'f3', name: 'three.mp4', mimeType: 'video/mp4', createdTime: '2026-01-03T00:00:00Z' },
    { id: 'f4', name: 'four.mp4', mimeType: 'video/mp4', createdTime: '2026-01-04T00:00:00Z' },
  ];
  const { deps, calls } = makeDeps({
    entries: [entry(A, 100)],
    existingFiles,
    pruneImpl: () => ({ deleted: 2, kept: 2, errors: [] }),
  });

  const result = await runWatcherCheck(w.id, deps);

  assert.equal(result.uploaded.length, 0);
  assert.equal(result.pruned, 0);
  assert.equal(calls.downloads.length, 0);
  assert.equal(calls.prunes.length, 0);
  assert.equal(watchers.getWatcher(w.id).driveFileCount, 4);
});

test('an already-present candidate does not trigger Drive retention', async () => {
  const w = makeWatcher({ keepFiles: 1 });
  watchers.markSeeded(w.id, []);
  watchers.setDriveFolder(w.id, { id: 'folder-1', name: 'test' });
  watchers.logUpload(w.id, { videoId: A, fileId: 'media', title: 'confirmed prior upload' });
  watchers.mutateWatcher(w.id, watcher => {
    watcher.sourceRevision++;
    watcher.seenVideoIds = [];
  });
  const { deps, calls } = makeDeps({
    entries: [entry(A, 100)],
    existingFiles: [
      { id: 'media', name: `${A} - original.mp4`, mimeType: 'video/mp4', trashed: false,
        parents: ['folder-1'], appProperties: driveJobProperties(watchers.findJob(w.id, A, 1)) },
      { id: 'outside', name: 'Budget.pdf', mimeType: 'application/pdf' },
    ],
  });
  const result = await runWatcherCheck(w.id, deps);
  assert.equal(result.skippedExisting, 1);
  assert.equal(result.pruned, 0);
  assert.equal(calls.prunes.length, 0);
  assert.equal(calls.uploads.length, 0);
});

test('an unconfirmed keep-count reduction never contacts Drive', async () => {
  const { default: router } = await import('../../routes/gdrive-watchers.js');
  const w = makeWatcher({ keepFiles: 5 });
  watchers.setDriveFolder(w.id, { id: 'fixture-bound-folder', name: w.folderName });
  watchers.updateDriveFileCount(w.id, 6);

  const response = await new Promise((resolve, reject) => {
    const req = {
      method: 'PUT',
      url: `/${w.id}`,
      headers: {},
      body: { keepFiles: 1 },
      session: { user: { username: 'fixture' } },
    };
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ status: this.statusCode, body }); },
    };
    router.handle(req, res, err => reject(err || new Error('Route did not respond')));
  });

  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'CONFIRMATION_REQUIRED');
  assert.equal(watchers.getWatcher(w.id).keepFiles, 5);
  assert.equal(watchers.getWatcher(w.id).driveFileCount, 6);
});

test('editing a Drive watcher while a download waits prevents an upload', async () => {
  const w = makeWatcher({ keepFiles: 1 });
  watchers.markSeeded(w.id, [A]);
  let release;
  let starting;
  const held = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { starting = resolve; });
  const { deps, calls } = makeDeps({
    entries: [entry(A, 200), entry(B, 300)],
    downloadImpl: async (_, { outputDir }) => {
      starting();
      await held;
      const filePath = join(outputDir, 'fixture.mp4');
      writeFileSync(filePath, 'synthetic');
      return { filePath };
    },
  });
  const running = runWatcherCheck(w.id, deps);
  await entered;
  watchers.updateWatcher(w.id, { enabled: false });
  release();
  const result = await running;
  assert.equal(result.reason, 'stale');
  assert.equal(calls.uploads.length, 0);
  assert.equal(watchers.findJob(w.id, B).phase, 'pending');
});

test('a late Drive receipt after reset is recorded against the original job only', async () => {
  const w = makeWatcher({ keepFiles: 1 });
  watchers.markSeeded(w.id, [A]);
  let release;
  let dispatched;
  const held = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { dispatched = resolve; });
  const { deps, calls } = makeDeps({
    entries: [entry(A, 200), entry(B, 300)],
    uploadImpl: async () => {
      dispatched();
      await held;
      return { id: 'late-fixture-file' };
    },
  });
  const running = runWatcherCheck(w.id, deps);
  await started;
  watchers.resetHistory(w.id);
  release();
  await running;
  assert.equal(calls.uploads.length, 1);
  assert.equal(watchers.findJob(w.id, B, 1).fileId, 'late-fixture-file');
  assert.deepEqual(watchers.getWatcher(w.id).seenVideoIds, []);
  assert.equal(watchers.findJob(w.id, B), null);
});

test('a lost Drive upload response reconciles a property-bound receipt without another create', async () => {
  const w = makeWatcher({ initialMode: 'future' });
  watchers.markSeeded(w.id, [A]);
  const files = [];
  const { deps, calls } = makeDeps({
    entries: [entry(A, 200), entry(B, 300)],
    listFolderFilesImpl: () => files,
    uploadImpl: async ({ folderId, remoteName, options }) => {
      files.push({
        id: 'committed-before-disconnect', name: remoteName, parents: [folderId],
        mimeType: 'video/mp4', trashed: false, appProperties: options.appProperties,
      });
      throw new Error('connection interrupted');
    },
  });
  const result = await runWatcherCheck(w.id, deps);
  assert.equal(result.uploaded[0].fileId, 'committed-before-disconnect');
  assert.equal(watchers.findJob(w.id, B).phase, 'succeeded');
  await runWatcherCheck(w.id, deps);
  assert.equal(calls.uploads.length, 1);
});

test('an ambiguous response with no matching property stays held and cannot resend', async () => {
  const w = makeWatcher();
  watchers.markSeeded(w.id, [A]);
  const { deps, calls } = makeDeps({
    entries: [entry(A, 200), entry(B, 300)],
    existingFiles: [{ id: 'foreign', name: `${B} - lookalike.mp4` }],
    uploadImpl: async () => { throw new Error('connection interrupted'); },
  });
  const result = await runWatcherCheck(w.id, deps);
  assert.equal(result.failed.length, 1);
  assert.equal(watchers.findJob(w.id, B).phase, 'review');
  await runWatcherCheck(w.id, deps);
  assert.equal(calls.uploads.length, 1);
});

test('explicit replacement binds a distinct folder and retains the old destination and job audit', async () => {
  const { default: router } = await import('../../routes/gdrive-watchers.js');
  const w = makeWatcher();
  watchers.setDriveFolder(w.id, { id: 'old-folder', parentId: 'auto-root', name: w.folderName });
  watchers.markSeeded(w.id, [A]);
  watchers.logUpload(w.id, { videoId: A, fileId: 'previous-media' });
  let created = 0;
  const driveDestination = {
    connect: () => ({}),
    create: async (_, name, { beforeWrite }) => {
      beforeWrite();
      created++;
      return { id: 'new-folder', name, parentId: 'auto-root' };
    },
  };
  const request = body => new Promise((resolve, reject) => {
    router.handle({
      method: 'POST', url: `/${w.id}/destination`, headers: {}, body,
      session: { user: { username: 'fixture' } }, app: { locals: { driveDestination } },
    }, {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(response) { resolve({ status: this.statusCode, response }); },
    }, err => reject(err || new Error('Route did not respond')));
  });
  assert.equal((await request({ action: 'create', configVersion: 2 })).status, 409);
  assert.equal(created, 0);
  assert.equal((await request({ action: 'create', configVersion: 1 })).status, 200);
  const updated = watchers.getWatcher(w.id);
  assert.equal(updated.driveFolderId, 'new-folder');
  assert.equal(updated.driveFolderParentId, 'auto-root');
  assert.equal(updated.destinationHistory[0].fileId, 'old-folder');
  assert.equal(watchers.findJob(w.id, A).destinationId, 'old-folder');
  assert.equal(created, 1);
});
