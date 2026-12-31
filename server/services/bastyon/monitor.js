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

import { DEFAULT_UA, cleanUrl, runYtdlpExec } from '../downloader.js';
import { parseCollection } from '../watchers/listing.js';
export { diffNewEntries } from '../watchers/listing.js';

/**
 * Fetch the current listing of a channel or playlist URL.
 * Returns { entries, filteredLiveIds }: normalized video entries plus the
 * ids dropped SOLELY by the live/upcoming filter (used to seed them at
 * watcher-creation time so long-scheduled streams don't re-upload later).
 */
export async function fetchSourceListing(sourceUrl, { abortSignal = null, readOnly = false, cookiePolicy } = {}) {
  const clean = cleanUrl(sourceUrl);
  if (!clean) throw new Error('Source URL is empty.');
  const options = {
    dumpSingleJson: true, flatPlaylist: true, skipDownload: true, geoBypass: true,
    socketTimeout: 120, userAgent: DEFAULT_UA, noWarnings: true,
  };
  let profileId;
  let profileVersion;
  const stdout = await runYtdlpExec(clean, options, {
    abortSignal, cookiePolicy: { ...cookiePolicy, readOnly },
    onProfile: (id, version) => { profileId = id; profileVersion = version; },
  });
  return { ...parseCollection(stdout), profileId, profileVersion };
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
export async function fetchUploadDate(videoUrl, { abortSignal = null, cookiePolicy, onProfile } = {}) {
  const clean = cleanUrl(videoUrl);
  if (!clean) return null;
  const stdout = await runYtdlpExec(clean, {
    skipDownload: true, noPlaylist: true, print: 'upload_date',
    // Metadata can be available even when yt-dlp cannot select a media format.
    ignoreNoFormatsError: true, noJsRuntimes: true, jsRuntimes: 'node', remoteComponents: 'ejs:github',
    socketTimeout: 60, userAgent: DEFAULT_UA, noWarnings: true,
  }, { abortSignal, cookiePolicy, onProfile });
  return String(stdout || '').match(/(\d{8})/)?.[1] ?? null;
}

/** Oldest-first by publish timestamp (unknown timestamps sort first — they are older-or-unknown, retried deterministically). */
export function sortOldestFirst(entries) {
  return [...(entries || [])].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
}
