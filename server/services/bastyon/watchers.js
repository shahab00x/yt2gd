import { validateProfileOrder } from '../cookie-selection.js';
import { DATA_DIR } from '../runtime-paths.js';
/**
 * Bastyon Auto-Upload watcher store — persisted in data/bastyon-watchers.json.
 *
 * A watcher tracks EITHER a YouTube channel (new posted videos + finished
 * livestream VODs, never live/upcoming) OR a public YouTube playlist (newly
 * added videos) and uploads discoveries to a Bastyon account automatically.
 *
 * Dedup: `seenVideoIds` persists every evaluated video id, so a video is
 * never uploaded twice (playlists that only grow are safe).
 * Quota events account for successful uploads independently of display history.
 * First check after creation only SEEDS `seenVideoIds` (existing videos are
 * skipped — only future uploads are picked up).
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  addSeenIds, createWatcherRepository, findWatcherJob, initialWatcherState, recordWatcherSuccess, resetBaseline,
} from '../watchers/repository.js';
import { normalizeSourceUrl, CHANNEL_VIDEO_TABS, sourceIdentity } from '../watchers/listing.js';
export { normalizeSourceUrl, CHANNEL_VIDEO_TABS };
import { quotaStatus } from '../watchers/ordering.js';
export { quotaWindowMs } from '../watchers/ordering.js';
import { watcherStateSummary } from '../watchers/summary.js';
import { AUDIO_LANGUAGES } from '../downloader.js';
import { POST_DEFAULTS, postOptions, validatePostOptions } from './composition.js';
import { isUnlocked } from './vault.js';
import { MAX_TAGS } from './constants.js';

const WATCHERS_PATH = join(DATA_DIR, 'bastyon-watchers.json');

export const WATCHER_DEFAULTS = {
  format: 'video',
  quality: 'best',
  audioLanguage: 'original',
  checkIntervalMinutes: 15,
  dailyLimit: 5,
  limitWindowHours: 24,
  playlistAddAt: 'end',
  enabled: true,
};

export const WATCHER_LIMITS = {
  intervalMin: 5, // minutes
  intervalMax: 1440, // 24h
  dailyMin: 1,
  dailyMax: 50,
  windowMin: 1, // hours
  windowMax: 168, // hours (7 days)
  nameMax: 120,
};

export const FORMATS = ['video', 'audio'];
export const QUALITIES = ['best', '1080', '720', '480', '360', 'worst'];
export const WATCHER_TYPES = ['channel', 'playlist'];

/** Thin-poll guard: abort checks returning less than this ratio of the historical max (with a floor). */
export const POLL_GUARD = { minHistory: 20, minRatio: 0.5 };

const LEGACY_SEEN_CAP = 2000;
const MAX_RECENT_ERRORS = 20;
export const MAX_TAG_LENGTH = 60;

export class WatcherValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WatcherValidationError';
    this.statusCode = 400;
  }
}

const repository = createWatcherRepository({
  path: WATCHERS_PATH, playlistAddAt: 'end', legacyCap: LEGACY_SEEN_CAP,
});

export const storedWatchers = () => repository.read().watchers;
export const prepareWatchers = repository.prepare;
export const mutateWatcher = repository.mutateWatcher;
export const deleteWatcher = repository.remove;

export function getDeliveryJob(watcherId, id) {
  return repository.read().watchers.find(watcher => watcher.id === watcherId)?.jobs[id] || null;
}

export function findJob(id, videoId, revision) {
  return findWatcherJob(getWatcher(id), videoId, revision);
}

function isYouTubeHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'youtube.com' || h.endsWith('.youtube.com') || h === 'youtu.be';
}

/**
 * Validate + normalize watcher input. `partial=true` allows a subset of
 * fields (PUT). Throws WatcherValidationError. Returns the normalized patch.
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
    out.name = name;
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

  if (need('accountId')) {
    const accountId = String(input.accountId || '').trim();
    if (!accountId) throw new WatcherValidationError('A Bastyon account is required.');
    out.accountId = accountId;
  }

  if (input.format !== undefined) {
    if (!FORMATS.includes(input.format)) {
      throw new WatcherValidationError(`Format must be one of: ${FORMATS.join(', ')}.`);
    }
    out.format = input.format;
  }

  if (input.quality !== undefined) {
    if (!QUALITIES.includes(String(input.quality))) {
      throw new WatcherValidationError(`Quality must be one of: ${QUALITIES.join(', ')}.`);
    }
    out.quality = String(input.quality);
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

  if (input.dailyLimit !== undefined) {
    const n = Number(input.dailyLimit);
    if (!Number.isInteger(n) || n < WATCHER_LIMITS.dailyMin || n > WATCHER_LIMITS.dailyMax) {
      throw new WatcherValidationError(
        `Daily limit must be an integer between ${WATCHER_LIMITS.dailyMin} and ${WATCHER_LIMITS.dailyMax}.`,
      );
    }
    out.dailyLimit = n;
  }

  if (input.limitWindowHours !== undefined) {
    const n = Number(input.limitWindowHours);
    if (!Number.isInteger(n) || n < WATCHER_LIMITS.windowMin || n > WATCHER_LIMITS.windowMax) {
      throw new WatcherValidationError(
        `Upload window must be an integer between ${WATCHER_LIMITS.windowMin} and ${WATCHER_LIMITS.windowMax} hours.`,
      );
    }
    out.limitWindowHours = n;
  }

  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') throw new WatcherValidationError('enabled must be a boolean.');
    out.enabled = input.enabled;
  }

  if (input.defaultTags !== undefined) out.defaultTags = normalizeTags(input.defaultTags);

  if (input.playlistAddAt !== undefined) {
    if (!['start', 'end'].includes(input.playlistAddAt)) {
      throw new WatcherValidationError('playlistAddAt must be start or end.');
    }
    out.playlistAddAt = input.playlistAddAt;
  }

  const postFields = Object.keys(POST_DEFAULTS).filter(key => input[key] !== undefined);
  if (partial) {
    for (const key of postFields) out[key] = input[key];
  } else {
    Object.assign(out, validatePostOptions(input));
  }
  if (input.cookieProfileIds !== undefined) out.cookieProfileIds = validateProfileOrder(input.cookieProfileIds);

  return out;
}

/**
 * Normalize a tags input (array or comma-separated string, mirroring the
 * drafts PUT convention) into a clean string array. Throws
 * WatcherValidationError on non-string entries, over-long tags, or more
 * than MAX_TAGS entries.
 */
export function normalizeTags(input) {
  const raw = Array.isArray(input) ? input : String(input ?? '').split(',');
  const tags = [];
  for (const t of raw) {
    if (typeof t !== 'string') {
      throw new WatcherValidationError('Tags must be strings (or a comma-separated string).');
    }
    const clean = t.trim();
    if (!clean) continue;
    if (clean.length > MAX_TAG_LENGTH) {
      throw new WatcherValidationError(`Tag "${clean.slice(0, 30)}…" exceeds ${MAX_TAG_LENGTH} characters.`);
    }
    tags.push(clean);
  }
  if (tags.length > MAX_TAGS) {
    throw new WatcherValidationError(`At most ${MAX_TAGS} default tags are allowed (platform post limit).`);
  }
  return tags;
}

/** Public summary for list views (omits the potentially large seenVideoIds). */
export function toSummary(w) {
  const quota = quotaStatus(w);
  return {
    ...watcherStateSummary(w),
    id: w.id,
    type: w.type,
    name: w.name,
    sourceUrl: w.requestedSourceUrl || w.sourceUrl,
    accountId: w.accountId,
    accountName: w.accountName || '',
    format: w.format,
    quality: w.quality,
    audioLanguage: w.audioLanguage,
    checkIntervalMinutes: w.checkIntervalMinutes,
    dailyLimit: w.dailyLimit,
    limitWindowHours: w.limitWindowHours ?? WATCHER_DEFAULTS.limitWindowHours,
    enabled: w.enabled,
    defaultTags: w.defaultTags || [],
    ...postOptions(w),
    seeded: w.seeded,
    configVersion: w.configVersion ?? 1,
    sourceRevision: w.sourceRevision ?? 1,
    playlistAddAt: w.playlistAddAt ?? WATCHER_DEFAULTS.playlistAddAt,
    seenCount: (w.seenVideoIds || []).length,
    uploadsInWindow: quota.successful,
    nextQuotaAt: quota.nextQuotaAt,
    availableQuota: quota.remaining,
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
  const watcher = repository.read().watchers.find((w) => w.id === id && !w.deletedAt);
  return watcher ? { ...watcher, ...postOptions(watcher) } : null;
}

export function createWatcher(data) {
  const clean = validateWatcherInput(data, { partial: false });
  const now = Date.now();
  const watcher = {
    ...initialWatcherState(clean.playlistAddAt || WATCHER_DEFAULTS.playlistAddAt),
    cookieProfileIds: clean.cookieProfileIds ?? null,
    id: `watch_${now}_${randomUUID().slice(0, 8)}`,
    type: clean.type,
    name: clean.name,
    sourceUrl: clean.sourceUrl,
    requestedSourceUrl: String(data.sourceUrl).trim(),
    sourceIdentity: sourceIdentity(clean.type, clean.sourceUrl),
    revisionStartedAt: now,
    accountId: clean.accountId,
    accountName: data.accountName || '',
    format: clean.format || WATCHER_DEFAULTS.format,
    quality: clean.quality || WATCHER_DEFAULTS.quality,
    audioLanguage: clean.audioLanguage || WATCHER_DEFAULTS.audioLanguage,
    checkIntervalMinutes: clean.checkIntervalMinutes ?? WATCHER_DEFAULTS.checkIntervalMinutes,
    dailyLimit: clean.dailyLimit ?? WATCHER_DEFAULTS.dailyLimit,
    limitWindowHours: clean.limitWindowHours ?? WATCHER_DEFAULTS.limitWindowHours,
    enabled: clean.enabled ?? WATCHER_DEFAULTS.enabled,
    defaultTags: clean.defaultTags || [],
    ...postOptions(clean),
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
    validatePostOptions({ ...watcher, ...clean });
    const identity = clean.sourceUrl === undefined ? watcher.sourceIdentity : sourceIdentity(clean.type, clean.sourceUrl);
    if (identity !== watcher.sourceIdentity) {
      resetBaseline(watcher, { futureOnly: false });
      watcher.sourceIdentity = identity;
    } else if (operator) {
      watcher.configVersion++;
    }
    if (clean.accountId !== undefined && patch.accountName !== undefined) {
      watcher.accountName = String(patch.accountName || '');
    }
    if (operator && patch.sourceUrl !== undefined) watcher.requestedSourceUrl = String(patch.sourceUrl).trim();
    Object.assign(watcher, clean);
    apply?.(watcher);
  });
}

export function setWatcherAccountName(id, accountName) {
  return mutateWatcher(id, watcher => { watcher.accountName = String(accountName || ''); });
}

export function uploadsInWindow(watcher, now = Date.now()) {
  return quotaStatus(watcher, now).successful;
}

export function remainingQuota(watcher) {
  return quotaStatus(watcher).remaining;
}

/** Whether a scheduled tick should run this watcher now. */
export function isDue(watcher, now = Date.now(), unlocked = isUnlocked()) {
  if (!watcher.enabled) return false;
  // Resume pending deliveries on unlock without polling every tick while locked.
  if (watcher.lastStatus === 'skipped_locked' && unlocked) return true;
  const intervalMs = (watcher.checkIntervalMinutes || WATCHER_DEFAULTS.checkIntervalMinutes) * 60 * 1000;
  return now - (watcher.lastCheckAt || 0) >= intervalMs;
}

/**
 * Record a check outcome. Always bumps lastCheckAt unless { bumpCheck: false }
 * (used for vault-locked skips so recovery checks stay due and flip to
 * healthy within ~a tick of unlocking). Skips the write entirely when
 * nothing changed, to avoid store churn on repeated identical skips.
 */
export function recordCheck(id, status, error = '', { bumpCheck = true } = {}) {
  return mutateWatcher(id, watcher => {
    const errText = String(error || '');
    if (!bumpCheck && watcher.lastStatus === status && watcher.lastError === errText) return false;
    if (bumpCheck) watcher.lastCheckAt = Date.now();
    watcher.lastStatus = status;
    watcher.lastError = errText;
  });
}

/**
 * Record a successful poll's entry count and track the historical maximum.
 * Deliberately kept across history resets (it describes the source, not the
 * seen state) so a post-reset partial poll can't poison a fresh seed.
 */
export function updatePollStats(id, entryCount) {
  return mutateWatcher(id, watcher => {
    const n = Number(entryCount) || 0;
    watcher.lastEntryCount = n;
    watcher.maxEntriesSeen = Math.max(watcher.maxEntriesSeen || 0, n);
  });
}

/**
 * True when a poll returned suspiciously few entries vs. history — a sign of
 * a throttled/truncated tab extraction. Guards small sources with a floor:
 * only applies once the historical max reaches POLL_GUARD.minHistory.
 */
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

/** Remember evaluated video ids (success or permanent failure — never retry silently). */
export function markSeen(id, videoIds) {
  return mutateWatcher(id, watcher => addSeenIds(watcher, videoIds));
}

/** Log a successful auto-upload (drives the rolling quota window; `at` override is for tests). */
export function logUpload(id, { videoId, draftId = '', txid = '', title = '', warning = '', at = Date.now() }) {
  return mutateWatcher(id, watcher => recordWatcherSuccess(watcher, {
    videoId, draftId, txid, title,
    warning: String(warning || ''), at: Number(at) || Date.now(),
  }));
}

/** Keep the last N failures visible for the UI (surfaced next to the watcher). */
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
