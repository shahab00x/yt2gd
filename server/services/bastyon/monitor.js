/**
 * Bastyon Auto-Upload source monitor — cheap polling of YouTube channels and
 * playlists via yt-dlp `--flat-playlist --dump-single-json` (metadata only,
 * no media is downloaded during a check).
 *
 * Live filtering: entries explicitly flagged as currently-live or upcoming
 * (`live_status === 'is_live' / 'is_upcoming'`, `is_live === true`) are
 * dropped. Everything else — regular uploads AND finished livestream VODs
 * (`was_live` / `not_live` / unknown) — is kept.
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSettings } from '../settings.js';
import {
  DEFAULT_UA,
  cleanUrl,
  cleanYtdlpError,
  runYtdlpExec,
  filterCookies,
} from '../downloader.js';
import { parseCollection } from '../watchers/listing.js';
export { diffNewEntries } from '../watchers/listing.js';

/**
 * Fetch the current listing of a channel or playlist URL.
 * Returns { entries, filteredLiveIds }: normalized video entries plus the
 * ids dropped SOLELY by the live/upcoming filter (used to seed them at
 * watcher-creation time so long-scheduled streams don't re-upload later).
 */
export async function fetchSourceListing(sourceUrl, { abortSignal = null, readOnly = false } = {}) {
  const clean = cleanUrl(sourceUrl);
  if (!clean) throw new Error('Source URL is empty.');

  const settings = loadSettings();
  let scratch;
  try {
    let cookiesPath = settings.cookiesPath && existsSync(settings.cookiesPath) ? settings.cookiesPath : null;
    if (cookiesPath) {
      const original = cookiesPath;
      if (readOnly) scratch = mkdtempSync(join(tmpdir(), 'yt2gd-preview-'));
      cookiesPath = filterCookies(cookiesPath, { outputDirectory: scratch });
      if (readOnly && cookiesPath === original) throw new Error('Could not prepare an isolated cookie file for this preview.');
    }
    const options = {
      dumpSingleJson: true, flatPlaylist: true, skipDownload: true, geoBypass: true,
      socketTimeout: 120, userAgent: DEFAULT_UA, noWarnings: true,
      ...(cookiesPath ? { cookies: cookiesPath } : {}),
    };
    let stdout;
    try {
      stdout = await runYtdlpExec(clean, options, { abortSignal, onProgress: null });
    } catch (err) {
      if (abortSignal?.aborted) throw new Error('Source check was cancelled.');
      throw new Error(cleanYtdlpError(err, 'Source check failed.'));
    }
    return parseCollection(stdout);
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Fetch the current entries of a channel or playlist URL.
 * Returns normalized [{ videoId, url, title, liveStatus, timestamp }].
 */
export async function fetchSourceEntries(sourceUrl, { abortSignal = null } = {}) {
  const { entries } = await fetchSourceListing(sourceUrl, { abortSignal });
  return entries;
}

/**
 * Fetch a single video's publish date (YYYYMMDD) via a cheap metadata-only
 * lookup. Returns the date string, or null when unavailable. Used to enforce
 * the "only videos posted after watcher creation upload" rule for candidates
 * that flat listings can't date (timestamps are null in flat mode).
 */
export async function fetchUploadDate(videoUrl, { abortSignal = null } = {}) {
  const clean = cleanUrl(videoUrl);
  if (!clean) return null;

  const settings = loadSettings();
  let cookiesPath = settings.cookiesPath && existsSync(settings.cookiesPath) ? settings.cookiesPath : null;
  if (cookiesPath) cookiesPath = filterCookies(cookiesPath);

  const options = {
    skipDownload: true,
    noPlaylist: true,
    print: 'upload_date',
    socketTimeout: 60,
    userAgent: DEFAULT_UA,
    noWarnings: true,
    ...(cookiesPath && existsSync(cookiesPath) ? { cookies: cookiesPath } : {}),
  };

  try {
    const stdoutText = await runYtdlpExec(clean, options, { abortSignal, onProgress: null });
    const match = String(stdoutText || '').match(/(\d{8})/);
    return match ? match[1] : null;
  } catch {
    return null; // best-effort: callers fail open to today's behavior
  }
}

/** Oldest-first by publish timestamp (unknown timestamps sort first — they are older-or-unknown, retried deterministically). */
export function sortOldestFirst(entries) {
  return [...(entries || [])].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
}
