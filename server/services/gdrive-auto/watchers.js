/**
 * Google Drive Auto watcher store — persisted in data/gdrive-watchers.json.
 *
 * A watcher tracks a YouTube channel tab (videos/streams/shorts/live) or a
 * public playlist. New videos are downloaded with yt-dlp and uploaded to
 * yt2gd/auto-uploaded/<folderName> on Google Drive.
 *
 * Dedup: `seenVideoIds` persists every evaluated video id. Uploaded file names
 * also carry the video-id prefix, so a crash between upload and mark-seen
 * cannot cause a duplicate.
 *
 * Retention: each watcher keeps only the newest `keepFiles` files in its
 * dedicated Drive folder. Pruning is performed by the scheduler/route.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { AUDIO_LANGUAGES } from '../downloader.js';
import { normalizeSourceUrl } from '../bastyon/watchers.js';
import { sanitizeDriveFolderName } from './helpers.js';

export { normalizeSourceUrl };

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
// GDRIVE_AUTO_DATA_DIR is a test/integration override; production uses ./data.
const DATA_DIR = process.env.GDRIVE_AUTO_DATA_DIR || join(__dirname, '../../../data');
const WATCHERS_PATH = join(DATA_DIR, 'gdrive-watchers.json');

export const WATCHER_DEFAULTS = {
  format: 'video',
  quality: 'best',
  audioLanguage: 'original',
  checkIntervalMinutes: 15,
  keepFiles: 3,
  initialMode: 'latest',
  enabled: true,
};

export const WATCHER_LIMITS = {
  intervalMin: 5,
  intervalMax: 1440,
  keepMin: 1,
  keepMax: 50,
  nameMax: 120,
};

export const FORMATS = ['video', 'audio'];
export const QUALITIES = ['best', '1080', '720', '480', '360', 'worst'];
export const WATCHER_TYPES = ['channel', 'playlist'];
export const INITIAL_MODES = ['latest', 'future'];

/** Stable per-tab video listings (a bare channel URL reads the unstable home tab). */
export const CHANNEL_VIDEO_TABS = ['videos', 'shorts', 'streams', 'live'];
export const POLL_GUARD = { minHistory: 20, minRatio: 0.5 };

// YouTube playlists cap at 5k items. The scheduler only considers the newest
// TRACKED_ENTRIES_CAP listing entries, while the persisted seen list has extra
// headroom for live/upcoming ids and future uploads.
export const TRACKED_ENTRIES_CAP = 10000;
export const SEEN_IDS_CAP = 12000;
const MAX_LOG_ENTRIES = 200;
const MAX_RECENT_ERRORS = 20;

export class WatcherValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WatcherValidationError';
    this.statusCode = 400;
  }
}

function ensureDataDir() {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
}

function loadWatchers() {
  ensureDataDir();
  if (!existsSync(WATCHERS_PATH)) return { watchers: [] };
  try {
    const parsed = JSON.parse(readFileSync(WATCHERS_PATH, 'utf-8'));
    if (!parsed || !Array.isArray(parsed.watchers)) return { watchers: [] };
    return parsed;
  } catch (e) {
    console.error('Failed to parse gdrive-watchers.json', e.message);
    return { watchers: [] };
  }
}

function saveWatchers(data) {
  ensureDataDir();
  // Atomic write: a crash mid-save must not corrupt the watcher store.
  const tmpPath = `${WATCHERS_PATH}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
  renameSync(tmpPath, WATCHERS_PATH);
}

function isYouTubeHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'youtube.com' || h.endsWith('.youtube.com') || h === 'youtu.be';
}

/**
 * Validate + normalize watcher input. `partial=true` allows a subset of fields
 * (PUT). Throws WatcherValidationError. Returns the normalized patch.
 */
export function validateWatcherInput(data, { partial = false } = {}) {
  const input = data && typeof data === 'object' ? data : {};
  const out = {};
  const need = (field) => !partial || input[field] !== undefined;

  if (need('type')) {
    const type = String(input.type || '').trim().toLowerCase();
    if (!WATCHER_TYPES.includes(type)) {
      throw new WatcherValidationError(`Type must be one of: ${WATCHER_TYPES.join(', ')}.`);
    }
    out.type = type;
  }

  if (need('name')) {
    const name = String(input.name || '').trim();
    if (!name) throw new WatcherValidationError('Watcher name is required.');
    if (name.length > WATCHER_LIMITS.nameMax) {
      throw new WatcherValidationError(`Watcher name must be ≤ ${WATCHER_LIMITS.nameMax} characters.`);
    }
    const folderName = sanitizeDriveFolderName(name);
    if (!folderName) {
      throw new WatcherValidationError('Watcher name cannot be used as a Drive folder name.');
    }
    out.name = name;
    out.folderName = folderName;
  }

  if (need('sourceUrl')) {
    const sourceUrl = String(input.sourceUrl || '').trim();
    if (!sourceUrl) throw new WatcherValidationError('Source URL is required.');
    let parsed;
    try {
      parsed = new URL(sourceUrl);
    } catch {
      throw new WatcherValidationError('Source URL is not a valid URL.');
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || !isYouTubeHost(parsed.hostname)) {
      throw new WatcherValidationError('Source URL must be a YouTube channel or playlist URL.');
    }
    const type = input.type !== undefined ? out.type : undefined;
    const hasList = !!parsed.searchParams.get('list');
    const isPlaylistPath = parsed.pathname.includes('/playlist');
    if (type === 'playlist' && !hasList && !isPlaylistPath) {
      throw new WatcherValidationError('Playlist watchers need a playlist URL (containing "list=" or "/playlist").');
    }
    if (type === 'channel' && parsed.pathname.startsWith('/playlist')) {
      throw new WatcherValidationError('Channel watchers need a channel URL (@handle, /channel/…, /c/…, /user/…), not a /playlist URL.');
    }
    out.sourceUrl = normalizeSourceUrl(type, sourceUrl);
  }

  if (input.format !== undefined) {
    if (!FORMATS.includes(input.format)) {
      throw new WatcherValidationError(`Format must be one of: ${FORMATS.join(', ')}.`);
    }
    out.format = input.format;
  }

  if (input.quality !== undefined) {
    const quality = String(input.quality);
    if (!QUALITIES.includes(quality)) {
      throw new WatcherValidationError(`Quality must be one of: ${QUALITIES.join(', ')}.`);
    }
    out.quality = quality;
  }

  if (input.audioLanguage !== undefined) {
    if (!AUDIO_LANGUAGES[String(input.audioLanguage)]) {
      throw new WatcherValidationError(`Unknown audio track: ${input.audioLanguage}.`);
    }
    out.audioLanguage = String(input.audioLanguage);
  }

  if (input.checkIntervalMinutes !== undefined) {
    const n = Number(input.checkIntervalMinutes);
    if (!Number.isInteger(n) || n < WATCHER_LIMITS.intervalMin || n > WATCHER_LIMITS.intervalMax) {
      throw new WatcherValidationError(
        `Check interval must be an integer between ${WATCHER_LIMITS.intervalMin} and ${WATCHER_LIMITS.intervalMax} minutes.`,
      );
    }
    out.checkIntervalMinutes = n;
  }

  if (input.keepFiles !== undefined) {
    const n = Number(input.keepFiles);
    if (!Number.isInteger(n) || n < WATCHER_LIMITS.keepMin || n > WATCHER_LIMITS.keepMax) {
      throw new WatcherValidationError(
        `Keep files must be an integer between ${WATCHER_LIMITS.keepMin} and ${WATCHER_LIMITS.keepMax}.`,
      );
    }
    out.keepFiles = n;
  }

  if (input.initialMode !== undefined) {
    const mode = String(input.initialMode || '').trim().toLowerCase();
    if (!INITIAL_MODES.includes(mode)) {
      throw new WatcherValidationError(`First check mode must be one of: ${INITIAL_MODES.join(', ')}.`);
    }
    out.initialMode = mode;
  }

  if (input.enabled !== undefined) out.enabled = Boolean(input.enabled);

  return out;
}

/** Case-insensitive folder-name uniqueness check (two watchers must never share a folder). */
export function isFolderNameTaken(folderName, excludeId = null) {
  const target = sanitizeDriveFolderName(folderName).toLowerCase();
  if (!target) return false;
  return loadWatchers().watchers.some((w) => {
    if (excludeId && w.id === excludeId) return false;
    const existing = sanitizeDriveFolderName(w.folderName || w.name).toLowerCase();
    return existing === target;
  });
}

/** Public summary for list views (omits the potentially large seenVideoIds). */
export function toSummary(w) {
  const log = w.uploadLog || [];
  const last = log.length ? log[log.length - 1] : null;
  return {
    id: w.id,
    type: w.type,
    name: w.name,
    folderName: w.folderName || sanitizeDriveFolderName(w.name),
    sourceUrl: w.sourceUrl,
    format: w.format,
    quality: w.quality,
    audioLanguage: w.audioLanguage,
    checkIntervalMinutes: w.checkIntervalMinutes,
    keepFiles: w.keepFiles,
    initialMode: w.initialMode || WATCHER_DEFAULTS.initialMode,
    enabled: w.enabled,
    seeded: w.seeded,
    seenCount: (w.seenVideoIds || []).length,
    uploadsCount: log.length,
    lastUploadAt: last?.at || 0,
    lastUploadTitle: last?.title || '',
    driveFolderId: w.driveFolderId || '',
    driveFolderName: w.driveFolderName || '',
    driveFolderUrl: w.driveFolderUrl || '',
    driveFileCount: Number(w.driveFileCount) || 0,
    lastEntryCount: w.lastEntryCount || 0,
    maxEntriesSeen: w.maxEntriesSeen || 0,
    recentErrors: w.recentErrors || [],
    lastCheckAt: w.lastCheckAt || 0,
    lastStatus: w.lastStatus || 'never',
    lastError: w.lastError || '',
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
  };
}

/** Full list (summaries) or raw records. */
export function listWatchers({ summaries = true } = {}) {
  const { watchers } = loadWatchers();
  return summaries ? watchers.map(toSummary) : watchers;
}

export function getWatcher(id) {
  return loadWatchers().watchers.find((w) => w.id === id) || null;
}

export function createWatcher(data) {
  const clean = validateWatcherInput(data, { partial: false });
  if (isFolderNameTaken(clean.folderName)) {
    throw new WatcherValidationError(`A watcher already uses the folder "${clean.folderName}". Pick a unique name.`);
  }
  const store = loadWatchers();
  const now = Date.now();
  const watcher = {
    id: `gdwatch_${now}_${randomUUID().slice(0, 8)}`,
    type: clean.type,
    name: clean.name,
    folderName: clean.folderName,
    sourceUrl: clean.sourceUrl,
    format: clean.format || WATCHER_DEFAULTS.format,
    quality: clean.quality || WATCHER_DEFAULTS.quality,
    audioLanguage: clean.audioLanguage || WATCHER_DEFAULTS.audioLanguage,
    checkIntervalMinutes: clean.checkIntervalMinutes ?? WATCHER_DEFAULTS.checkIntervalMinutes,
    keepFiles: clean.keepFiles ?? WATCHER_DEFAULTS.keepFiles,
    initialMode: clean.initialMode || WATCHER_DEFAULTS.initialMode,
    enabled: clean.enabled ?? WATCHER_DEFAULTS.enabled,
    driveFolderId: '',
    driveFolderName: '',
    driveFolderUrl: '',
    driveFileCount: 0,
    seeded: false,
    seenVideoIds: [],
    uploadLog: [],
    recentErrors: [],
    lastEntryCount: 0,
    maxEntriesSeen: 0,
    lastCheckAt: 0,
    lastStatus: 'never',
    lastError: '',
    createdAt: now,
    updatedAt: now,
  };
  store.watchers.unshift(watcher);
  saveWatchers(store);
  return watcher;
}

export function updateWatcher(id, patch) {
  const clean = validateWatcherInput(patch, { partial: true });
  const store = loadWatchers();
  const watcher = store.watchers.find((w) => w.id === id);
  if (!watcher) return null;
  if (clean.folderName && isFolderNameTaken(clean.folderName, id)) {
    throw new WatcherValidationError(`A watcher already uses the folder "${clean.folderName}". Pick a unique name.`);
  }
  Object.assign(watcher, clean, { updatedAt: Date.now() });
  saveWatchers(store);
  return watcher;
}

export function deleteWatcher(id) {
  const store = loadWatchers();
  const before = store.watchers.length;
  store.watchers = store.watchers.filter((w) => w.id !== id);
  if (store.watchers.length !== before) {
    saveWatchers(store);
    return true;
  }
  return false;
}

/** Whether a scheduled tick should run this watcher now. */
export function isDue(watcher, now = Date.now()) {
  if (!watcher.enabled) return false;
  const intervalMs = (watcher.checkIntervalMinutes || WATCHER_DEFAULTS.checkIntervalMinutes) * 60 * 1000;
  return now - (watcher.lastCheckAt || 0) >= intervalMs;
}

/** Record a check outcome and bump lastCheckAt. */
export function recordCheck(id, status, error = '') {
  const store = loadWatchers();
  const watcher = store.watchers.find((w) => w.id === id);
  if (!watcher) return null;
  watcher.lastCheckAt = Date.now();
  watcher.lastStatus = status;
  watcher.lastError = String(error || '');
  watcher.updatedAt = Date.now();
  saveWatchers(store);
  return watcher;
}

/** Record a successful poll's entry count and track the historical maximum. */
export function updatePollStats(id, entryCount) {
  const store = loadWatchers();
  const watcher = store.watchers.find((w) => w.id === id);
  if (!watcher) return null;
  const n = Number(entryCount) || 0;
  watcher.lastEntryCount = n;
  watcher.maxEntriesSeen = Math.max(watcher.maxEntriesSeen || 0, n);
  watcher.updatedAt = Date.now();
  saveWatchers(store);
  return watcher;
}

/** True when a poll looks throttled/truncated compared with history. */
export function isSuspiciouslySmall(watcher, entryCount) {
  const max = watcher?.maxEntriesSeen || 0;
  return max >= POLL_GUARD.minHistory && (Number(entryCount) || 0) < max * POLL_GUARD.minRatio;
}

/** First-run seeding: remember current ids WITHOUT uploading. */
export function markSeeded(id, videoIds) {
  const store = loadWatchers();
  const watcher = store.watchers.find((w) => w.id === id);
  if (!watcher) return null;
  watcher.seenVideoIds = uniqueCapped([...(watcher.seenVideoIds || []), ...videoIds]);
  watcher.seeded = true;
  watcher.updatedAt = Date.now();
  saveWatchers(store);
  return watcher;
}

/** Remember evaluated video ids (success or deliberate skip — never retry silently). */
export function markSeen(id, videoIds) {
  const store = loadWatchers();
  const watcher = store.watchers.find((w) => w.id === id);
  if (!watcher) return null;
  watcher.seenVideoIds = uniqueCapped([...(watcher.seenVideoIds || []), ...videoIds]);
  watcher.updatedAt = Date.now();
  saveWatchers(store);
  return watcher;
}

/** Store the resolved Drive folder (id/name/link) for this watcher. */
export function setDriveFolder(id, folder) {
  const store = loadWatchers();
  const watcher = store.watchers.find((w) => w.id === id);
  if (!watcher) return null;
  watcher.driveFolderId = folder.id || '';
  watcher.driveFolderName = folder.name || '';
  watcher.driveFolderUrl = folder.webViewLink || (folder.id ? `https://drive.google.com/drive/folders/${folder.id}` : '');
  watcher.updatedAt = Date.now();
  saveWatchers(store);
  return watcher;
}

/** Persist the number of files currently retained in the Drive folder. */
export function updateDriveFileCount(id, count) {
  const store = loadWatchers();
  const watcher = store.watchers.find((w) => w.id === id);
  if (!watcher) return null;
  watcher.driveFileCount = Math.max(0, Number(count) || 0);
  watcher.updatedAt = Date.now();
  saveWatchers(store);
  return watcher;
}

/** Log a successful auto-upload (newest last). */
export function logUpload(id, {
  videoId,
  fileId = '',
  fileName = '',
  title = '',
  size = 0,
  warning = '',
  at = Date.now(),
}) {
  const store = loadWatchers();
  const watcher = store.watchers.find((w) => w.id === id);
  if (!watcher) return null;
  watcher.uploadLog = [
    ...(watcher.uploadLog || []),
    {
      videoId,
      fileId,
      fileName,
      title,
      size: Number(size) || 0,
      warning: String(warning || ''),
      at: Number(at) || Date.now(),
    },
  ].slice(-MAX_LOG_ENTRIES);
  watcher.updatedAt = Date.now();
  saveWatchers(store);
  return watcher;
}

/** Keep the last N failures visible for the UI. */
export function recordFailure(id, { videoId = '', error = '' }) {
  const store = loadWatchers();
  const watcher = store.watchers.find((w) => w.id === id);
  if (!watcher) return null;
  watcher.recentErrors = [
    { videoId, error: String(error || ''), at: Date.now() },
    ...(watcher.recentErrors || []),
  ].slice(0, MAX_RECENT_ERRORS);
  watcher.updatedAt = Date.now();
  saveWatchers(store);
  return watcher;
}

/** Recent upload history for the detail view (newest first). */
export function getUploadLog(id, limit = 50) {
  const watcher = getWatcher(id);
  if (!watcher) return null;
  return [...(watcher.uploadLog || [])].reverse().slice(0, limit);
}

/**
 * Reset a watcher's history (seen ids, seed flag, upload log, recent errors)
 * while keeping its configuration and Drive folder. The next check re-learns
 * existing videos; deterministic Drive file names prevent re-uploading files
 * that are still present.
 */
export function resetHistory(id) {
  const store = loadWatchers();
  const watcher = store.watchers.find((w) => w.id === id);
  if (!watcher) return null;
  watcher.seenVideoIds = [];
  watcher.seeded = false;
  watcher.uploadLog = [];
  watcher.recentErrors = [];
  watcher.lastStatus = 'never';
  watcher.lastError = '';
  watcher.lastCheckAt = 0;
  watcher.lastEntryCount = 0;
  watcher.maxEntriesSeen = 0;
  watcher.updatedAt = Date.now();
  saveWatchers(store);
  return watcher;
}

function uniqueCapped(ids) {
  const seen = new Set();
  const out = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.slice(-SEEN_IDS_CAP);
}
