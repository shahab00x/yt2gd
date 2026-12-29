import { validateProfileOrder } from '../cookie-selection.js';
import { DRIVE_DATA_DIR as DATA_DIR } from '../runtime-paths.js';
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
 * Retention uses the rank and confirmed receipt of each managed Drive file.
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  addSeenIds, createWatcherRepository, findWatcherJob, initialWatcherState, recordWatcherSuccess, resetBaseline,
} from '../watchers/repository.js';
import { watcherStateSummary } from '../watchers/summary.js';
import { AUDIO_LANGUAGES } from '../downloader.js';
import { normalizeSourceUrl, CHANNEL_VIDEO_TABS, sourceIdentity } from '../watchers/listing.js';
import { sanitizeDriveFolderName } from './helpers.js';

export { normalizeSourceUrl, CHANNEL_VIDEO_TABS };

const WATCHERS_PATH = join(DATA_DIR, 'gdrive-watchers.json');

export const WATCHER_DEFAULTS = {
  format: 'video',
  quality: 'best',
  audioLanguage: 'original',
  checkIntervalMinutes: 15,
  keepFiles: 3,
  initialMode: 'latest',
  playlistAddAt: 'start',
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

export const POLL_GUARD = { minHistory: 20, minRatio: 0.5 };

const LEGACY_SEEN_CAP = 12000;
const MAX_RECENT_ERRORS = 20;

export class WatcherValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WatcherValidationError';
    this.statusCode = 400;
  }
}

const repository = createWatcherRepository({
  path: WATCHERS_PATH, playlistAddAt: 'start', legacyCap: LEGACY_SEEN_CAP,
});

export const storedWatchers = () => repository.read().watchers;
export const prepareWatchers = repository.prepare;
export const mutateWatcher = repository.mutateWatcher;
export const deleteWatcher = repository.remove;

export function findJob(id, videoId, revision) {
  return findWatcherJob(getWatcher(id), videoId, revision);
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

  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') throw new WatcherValidationError('enabled must be a boolean.');
    out.enabled = input.enabled;
  }

  if (input.playlistAddAt !== undefined) {
    if (!['start', 'end'].includes(input.playlistAddAt)) {
      throw new WatcherValidationError('playlistAddAt must be start or end.');
    }
    out.playlistAddAt = input.playlistAddAt;
  }

  if (input.cookieProfileIds !== undefined) out.cookieProfileIds = validateProfileOrder(input.cookieProfileIds);

  return out;
}

/** Case-insensitive folder-name uniqueness check (two watchers must never share a folder). */
export function isFolderNameTaken(folderName, excludeId = null) {
  const target = sanitizeDriveFolderName(folderName).toLowerCase();
  if (!target) return false;
  return repository.read().watchers.some((w) => {
    if (w.deletedAt || w.id === excludeId) return false;
    const existing = sanitizeDriveFolderName(w.folderName || w.name).toLowerCase();
    return existing === target;
  });
}

/** Public summary for list views (omits the potentially large seenVideoIds). */
export function toSummary(w) {
  const log = w.uploadLog || [];
  const last = log.length ? log[log.length - 1] : null;
  return {
    ...watcherStateSummary(w),
    id: w.id,
    type: w.type,
    name: w.name,
    folderName: w.folderName || sanitizeDriveFolderName(w.name),
    sourceUrl: w.requestedSourceUrl || w.sourceUrl,
    format: w.format,
    quality: w.quality,
    audioLanguage: w.audioLanguage,
    checkIntervalMinutes: w.checkIntervalMinutes,
    keepFiles: w.keepFiles,
    initialMode: w.initialMode || WATCHER_DEFAULTS.initialMode,
    enabled: w.enabled,
    seeded: w.seeded,
    configVersion: w.configVersion ?? 1,
    sourceRevision: w.sourceRevision ?? 1,
    playlistAddAt: w.playlistAddAt ?? WATCHER_DEFAULTS.playlistAddAt,
    seenCount: (w.seenVideoIds || []).length,
    uploadsCount: log.length,
    lastUploadAt: last?.at || 0,
    lastUploadTitle: last?.title || '',
    driveFolderId: w.driveFolderId || '',
    driveFolderName: w.driveFolderName || '',
    driveFolderParentId: w.driveFolderParentId || '',
    destinationNeedsReview: Boolean(w.destinationIntent),
    driveFolderUrl: w.driveFolderUrl || '',
    driveFileCount: Number(w.driveFileCount) || 0,
    ownedFileCount: w.ownedFileCount ?? null,
    unmanagedFileCount: w.unmanagedFileCount ?? null,
    ownershipConflictCount: w.ownershipConflictCount ?? null,
    retentionWarning: w.retentionWarning || '',
    lastEntryCount: w.lastEntryCount || 0,
    maxEntriesSeen: w.maxEntriesSeen || 0,
    recentErrors: (w.recentErrors || []).slice(0, MAX_RECENT_ERRORS),
    lastCheckAt: w.lastCheckAt || 0,
    lastStatus: w.lastStatus || 'never',
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
  };
}

/** Full list (summaries) or raw records. */
export function listWatchers({ summaries = true } = {}) {
  const { watchers } = repository.read();
  const current = watchers.filter(watcher => !watcher.deletedAt);
  return summaries ? current.map(toSummary) : current;
}

export function getWatcher(id) {
  return repository.read().watchers.find((w) => w.id === id && !w.deletedAt) || null;
}

export function createWatcher(data) {
  const clean = validateWatcherInput(data, { partial: false });
  if (isFolderNameTaken(clean.folderName)) {
    throw new WatcherValidationError(`A watcher already uses the folder "${clean.folderName}". Pick a unique name.`);
  }
  const now = Date.now();
  const watcher = {
    ...initialWatcherState(clean.playlistAddAt || WATCHER_DEFAULTS.playlistAddAt),
    cookieProfileIds: clean.cookieProfileIds ?? null,
    id: `gdwatch_${now}_${randomUUID().slice(0, 8)}`,
    type: clean.type,
    name: clean.name,
    folderName: clean.folderName,
    sourceUrl: clean.sourceUrl,
    requestedSourceUrl: String(data.sourceUrl).trim(),
    sourceIdentity: sourceIdentity(clean.type, clean.sourceUrl),
    revisionStartedAt: now,
    format: clean.format || WATCHER_DEFAULTS.format,
    quality: clean.quality || WATCHER_DEFAULTS.quality,
    audioLanguage: clean.audioLanguage || WATCHER_DEFAULTS.audioLanguage,
    checkIntervalMinutes: clean.checkIntervalMinutes ?? WATCHER_DEFAULTS.checkIntervalMinutes,
    keepFiles: clean.keepFiles ?? WATCHER_DEFAULTS.keepFiles,
    initialMode: clean.initialMode || WATCHER_DEFAULTS.initialMode,
    enabled: clean.enabled ?? WATCHER_DEFAULTS.enabled,
    driveFolderId: '',
    driveFolderName: '',
    driveFolderParentId: '',
    destinationIntent: null,
    destinationHistory: [],
    driveFolderUrl: '',
    driveFileCount: 0,
    seeded: false,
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
  repository.mutate(store => { store.watchers.unshift(watcher); });
  return watcher;
}

export function updateWatcher(id, patch, { operator = true, version, apply } = {}) {
  return mutateWatcher(id, watcher => {
    if (version !== undefined && version !== watcher.configVersion) {
      throw Object.assign(new Error('The watcher has changed. Request another preview.'), { statusCode: 409, code: 'PLAN_CHANGED' });
    }
    const data = { ...patch };
    if (data.sourceUrl !== undefined || data.type !== undefined) {
      data.type ??= watcher.type;
      data.sourceUrl ??= watcher.sourceUrl;
    }
    const clean = validateWatcherInput(data, { partial: true });
    const identity = clean.sourceUrl === undefined ? watcher.sourceIdentity : sourceIdentity(clean.type, clean.sourceUrl);
    if (identity !== watcher.sourceIdentity) {
      resetBaseline(watcher, { futureOnly: false });
      watcher.sourceIdentity = identity;
    } else if (operator) {
      watcher.configVersion++;
    }
    if (clean.folderName && isFolderNameTaken(clean.folderName, id)) {
      throw new WatcherValidationError(`A watcher already uses the folder "${clean.folderName}". Pick a unique name.`);
    }
    if (operator && patch.sourceUrl !== undefined) watcher.requestedSourceUrl = String(patch.sourceUrl).trim();
    Object.assign(watcher, clean);
    apply?.(watcher);
  });
}

/** Whether a scheduled tick should run this watcher now. */
export function isDue(watcher, now = Date.now()) {
  if (!watcher.enabled) return false;
  const intervalMs = (watcher.checkIntervalMinutes || WATCHER_DEFAULTS.checkIntervalMinutes) * 60 * 1000;
  return now - (watcher.lastCheckAt || 0) >= intervalMs;
}

/** Record a check outcome and bump lastCheckAt. */
export function recordCheck(id, status, error = '') {
  return mutateWatcher(id, watcher => {
    const errText = String(error || '');
    watcher.lastCheckAt = Date.now();
    watcher.lastStatus = status;
    watcher.lastError = errText;
  });
}

/** Record a successful poll's entry count and track the historical maximum. */
export function updatePollStats(id, entryCount) {
  return mutateWatcher(id, watcher => {
    const n = Number(entryCount) || 0;
    watcher.lastEntryCount = n;
    watcher.maxEntriesSeen = Math.max(watcher.maxEntriesSeen || 0, n);
  });
}

/** True when a poll looks throttled/truncated compared with history. */
export function isSuspiciouslySmall(watcher, entryCount) {
  const max = watcher?.maxEntriesSeen || 0;
  return max >= POLL_GUARD.minHistory && (Number(entryCount) || 0) < max * POLL_GUARD.minRatio;
}

/** First-run seeding: remember current ids WITHOUT uploading. */
export function markSeeded(id, videoIds) {
  return mutateWatcher(id, watcher => {
    if (watcher.baselineStatus === 'review') return false;
    addSeenIds(watcher, videoIds);
    watcher.seeded = true;
    watcher.baselineStatus = 'ready';
    watcher.baselineAt ??= Date.now();
  });
}

/** Remember evaluated video ids (success or deliberate skip — never retry silently). */
export function markSeen(id, videoIds) {
  return mutateWatcher(id, watcher => addSeenIds(watcher, videoIds));
}

/** Store the resolved Drive folder (id/name/link) for this watcher. */
export function setDriveFolder(id, folder) {
  return mutateWatcher(id, watcher => {
    watcher.driveFolderId = folder.id || '';
    watcher.driveFolderName = folder.name || '';
    watcher.driveFolderParentId = folder.parentId || watcher.driveFolderParentId || '';
    watcher.driveFolderUrl = folder.webViewLink || (folder.id ? `https://drive.google.com/drive/folders/${folder.id}` : '');
  });
}

/** Persist the number of files observed in the Drive folder. */
export function updateDriveFileCount(id, count) {
  return mutateWatcher(id, watcher => {
    watcher.driveFileCount = Math.max(0, Number(count) || 0);
  });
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
  return mutateWatcher(id, watcher => recordWatcherSuccess(watcher, {
    videoId, fileId, fileName, title, size: Number(size) || 0,
    warning: String(warning || ''), at: Number(at) || Date.now(),
  }));
}

/** Keep the last N failures visible for the UI. */
export function recordFailure(id, { videoId = '', error = '' }) {
  return mutateWatcher(id, watcher => {
    watcher.recentErrors.unshift({ videoId, error: String(error || ''), at: Date.now() });
  });
}

/** Recent upload history for the detail view (newest first). */
export function getUploadLog(id, limit = 50) {
  const watcher = getWatcher(id);
  if (!watcher) return null;
  return [...(watcher.uploadLog || [])].reverse().slice(0, limit);
}

/** Start a new source revision while retaining previous outcomes and quota. */
export function resetHistory(id, { version, apply } = {}) {
  return mutateWatcher(id, watcher => {
    if (version !== undefined && version !== watcher.configVersion) {
      throw Object.assign(new Error('The watcher has changed. Request another preview.'), { statusCode: 409, code: 'PLAN_CHANGED' });
    }
    resetBaseline(watcher);
    apply?.(watcher);
  });
}
