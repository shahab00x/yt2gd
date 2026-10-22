/**
 * Unit tests for the Google Drive Auto pure helpers and watcher validation.
 * Run: node --test server/services/gdrive-auto/gdrive-auto.test.js
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DRIVE_FOLDER_MIME,
  buildRemoteFileName,
  countFolderFiles,
  sanitizeDriveFileName,
  sanitizeDriveFolderName,
  selectCandidateEntries,
  selectFilesToDelete,
  sortNewestFirst,
  videoIdFromDriveFileName,
} from './helpers.js';
import {
  WATCHER_DEFAULTS,
  WATCHER_LIMITS,
  WatcherValidationError,
  validateWatcherInput,
} from './watchers.js';

// --- Folder / file names ---

test('sanitizeDriveFolderName keeps readable names and removes path separators', () => {
  assert.equal(sanitizeDriveFolderName('  mojtabavahedi43-streams  '), 'mojtabavahedi43-streams');
  assert.equal(sanitizeDriveFolderName('channel/streams'), 'channel-streams');
  assert.equal(sanitizeDriveFolderName('a\\b'), 'a-b');
  assert.equal(sanitizeDriveFolderName('نام کانال'), 'نام کانال');
  assert.equal(sanitizeDriveFolderName('...'), '');
  assert.equal(sanitizeDriveFolderName('   '), '');
});

test('sanitizeDriveFileName removes path separators and control chars', () => {
  assert.equal(sanitizeDriveFileName('a/b:c.mp4'), 'a-b:c.mp4');
  assert.equal(sanitizeDriveFileName('video\u0000title.mp4'), 'videotitle.mp4');
  assert.equal(sanitizeDriveFileName(''), 'video');
});

test('buildRemoteFileName uses a deterministic video-id prefix and preserves extension', () => {
  const name = buildRemoteFileName('dQw4w9WgXcQ', '/tmp/My Video.mp4');
  assert.equal(name, 'dQw4w9WgXcQ - My Video.mp4');
  assert.ok(name.length <= 220);
});

test('buildRemoteFileName truncates very long titles but keeps the extension', () => {
  const name = buildRemoteFileName('dQw4w9WgXcQ', `${'x'.repeat(500)}.webm`);
  assert.ok(name.startsWith('dQw4w9WgXcQ - '));
  assert.ok(name.endsWith('.webm'));
  assert.ok(name.length <= 220);
});

test('videoIdFromDriveFileName extracts the id used for crash-safe dedup', () => {
  assert.equal(videoIdFromDriveFileName('dQw4w9WgXcQ - title.mp4'), 'dQw4w9WgXcQ');
  assert.equal(videoIdFromDriveFileName('a_B-c_D-123 - title.mkv'), 'a_B-c_D-123');
  assert.equal(videoIdFromDriveFileName('manual file.mp4'), null);
});

// --- Newest-first selection ---

test('sortNewestFirst sorts by timestamp and preserves listing order when timestamps are missing', () => {
  const withTs = [
    { videoId: 'a', timestamp: 100 },
    { videoId: 'b', timestamp: 300 },
    { videoId: 'c', timestamp: 200 },
  ];
  assert.deepEqual(sortNewestFirst(withTs).map((e) => e.videoId), ['b', 'c', 'a']);

  const noTs = [
    { videoId: 'newest', timestamp: null },
    { videoId: 'older', timestamp: null },
  ];
  assert.deepEqual(sortNewestFirst(noTs).map((e) => e.videoId), ['newest', 'older']);

  const mixed = [
    { videoId: 'listing-first', timestamp: null },
    { videoId: 'listing-second', timestamp: 300 },
  ];
  assert.deepEqual(sortNewestFirst(mixed).map((e) => e.videoId), ['listing-first', 'listing-second']);
});

test('selectCandidateEntries keeps the newest N and reports the backlog', () => {
  const entries = [
    { videoId: 'old', timestamp: 100 },
    { videoId: 'new', timestamp: 500 },
    { videoId: 'mid', timestamp: 300 },
    { videoId: 'older', timestamp: 50 },
  ];
  const { candidates, backlog } = selectCandidateEntries(entries, 2);
  assert.deepEqual(candidates.map((e) => e.videoId), ['new', 'mid']);
  assert.deepEqual(backlog.map((e) => e.videoId), ['old', 'older']);
});

// --- Retention ---

const file = (id, createdTime, extra = {}) => ({
  id,
  name: `${id}.mp4`,
  mimeType: 'video/mp4',
  createdTime,
  ...extra,
});

test('selectFilesToDelete keeps the newest N files', () => {
  const files = [
    file('a', '2026-01-01T00:00:00Z'),
    file('b', '2026-01-02T00:00:00Z'),
    file('c', '2026-01-03T00:00:00Z'),
    file('d', '2026-01-04T00:00:00Z'),
  ];
  assert.deepEqual(selectFilesToDelete(files, 2).map((f) => f.id), ['b', 'a']);
});

test('selectFilesToDelete ignores folders and never deletes a protected upload', () => {
  const files = [
    file('a', '2026-01-01T00:00:00Z'),
    file('b', '2026-01-02T00:00:00Z'),
    file('c', '2026-01-03T00:00:00Z'),
    { id: 'sub', name: 'sub', mimeType: DRIVE_FOLDER_MIME, createdTime: '2026-01-04T00:00:00Z' },
  ];
  assert.equal(countFolderFiles(files), 3);
  assert.deepEqual(
    selectFilesToDelete(files, 1, { protectedFileIds: ['a'] }).map((f) => f.id),
    ['b'],
  );
});

// --- Validation ---

test('defaults match the feature contract', () => {
  assert.equal(WATCHER_DEFAULTS.keepFiles, 3);
  assert.equal(WATCHER_DEFAULTS.checkIntervalMinutes, 15);
  assert.equal(WATCHER_DEFAULTS.initialMode, 'latest');
  assert.equal(WATCHER_LIMITS.keepMin, 1);
  assert.equal(WATCHER_LIMITS.keepMax, 50);
});

test('full channel watcher validates and bare URLs normalize to /videos', () => {
  const clean = validateWatcherInput({
    type: 'channel',
    name: 'channel-videos',
    sourceUrl: 'https://www.youtube.com/@mojtabavahedi43',
    format: 'video',
    quality: '720',
    audioLanguage: 'fa',
    checkIntervalMinutes: 30,
    keepFiles: 5,
    initialMode: 'future',
  });
  assert.equal(clean.sourceUrl, 'https://www.youtube.com/@mojtabavahedi43/videos');
  assert.equal(clean.folderName, 'channel-videos');
  assert.equal(clean.keepFiles, 5);
  assert.equal(clean.initialMode, 'future');
});

test('channel /streams tab is preserved', () => {
  const clean = validateWatcherInput({
    type: 'channel',
    name: 'streams',
    sourceUrl: 'https://www.youtube.com/@mojtabavahedi43/streams',
  });
  assert.equal(clean.sourceUrl, 'https://www.youtube.com/@mojtabavahedi43/streams');
});

test('playlist watcher requires a playlist URL', () => {
  assert.throws(
    () => validateWatcherInput({
      type: 'playlist',
      name: 'playlist',
      sourceUrl: 'https://www.youtube.com/@somechannel/videos',
    }),
    WatcherValidationError,
  );

  const clean = validateWatcherInput({
    type: 'playlist',
    name: 'playlist',
    sourceUrl: 'https://www.youtube.com/playlist?list=PL123',
  });
  assert.equal(clean.sourceUrl, 'https://www.youtube.com/playlist?list=PL123');
});

test('rejects non-YouTube and malformed URLs', () => {
  for (const sourceUrl of ['https://vimeo.com/123', 'not a url', 'ftp://youtube.com/x']) {
    assert.throws(
      () => validateWatcherInput({ type: 'channel', name: 'x', sourceUrl }),
      WatcherValidationError,
      `expected rejection for ${sourceUrl}`,
    );
  }
});

test('accepts boundary values and rejects out-of-range keep/interval values', () => {
  for (const ok of [1, 5, 50]) {
    assert.equal(validateWatcherInput({ keepFiles: ok }, { partial: true }).keepFiles, ok);
  }
  for (const bad of [0, 51, 1.5, 'many']) {
    assert.throws(
      () => validateWatcherInput({ keepFiles: bad }, { partial: true }),
      WatcherValidationError,
      `keepFiles ${bad}`,
    );
  }
  for (const ok of [5, 15, 1440]) {
    assert.equal(validateWatcherInput({ checkIntervalMinutes: ok }, { partial: true }).checkIntervalMinutes, ok);
  }
  for (const bad of [4, 1441, 1.5, 'soon']) {
    assert.throws(
      () => validateWatcherInput({ checkIntervalMinutes: bad }, { partial: true }),
      WatcherValidationError,
      `interval ${bad}`,
    );
  }
});

test('rejects invalid format, quality, audio track and first-check mode', () => {
  for (const body of [
    { format: 'gif' },
    { quality: '4k' },
    { audioLanguage: 'xx' },
    { initialMode: 'everything' },
  ]) {
    assert.throws(
      () => validateWatcherInput(body, { partial: true }),
      WatcherValidationError,
      JSON.stringify(body),
    );
  }
});

test('partial name validation returns the sanitized folder name', () => {
  const clean = validateWatcherInput({ name: 'my/channel' }, { partial: true });
  assert.equal(clean.name, 'my/channel');
  assert.equal(clean.folderName, 'my-channel');
});
