import { work } from '../deployment/drain.js';
/**
 * Google Drive Auto scheduler — periodically checks channel/playlist watchers
 * for new YouTube videos and uploads them to their dedicated Drive folder.
 *
 * Guarantees:
 * - Serial per watcher (in-flight guard) and serial within a scheduler tick.
 * - Stable sources (bare channels self-heal to the /videos tab).
 * - No duplicates: seen ids + deterministic `<videoId> - title.ext` Drive names.
 * - Newest-N backlog rule: only the newest `keepFiles` unseen videos are worth
 *   uploading; older ones would be pruned immediately and are marked seen.
 * - Retention: after each upload the folder is pruned to `keepFiles` files.
 * - Live/upcoming streams are skipped; finished VODs upload normally.
 * - Drive credentials/folder failures are recorded on the watcher and retried
 *   on the next check; no upload is attempted until the folder is ready.
 */

import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { loadSettings } from '../settings.js';
import { filterCookies, downloadWithMetadata, TMP_DIR } from '../downloader.js';
import { fetchSourceListing, fetchUploadDate, diffNewEntries } from '../bastyon/monitor.js';
import * as watchers from './watchers.js';
import {
  buildRemoteFileName,
  countFolderFiles,
  folderFiles,
  selectCandidateEntries,
  sortNewestFirst,
  videoIdFromDriveFileName,
} from './helpers.js';
import {
  getDriveClient,
  ensureAutoUploadFolder,
  listDriveFolderFiles,
  uploadFileToDriveFolder,
  pruneDriveFolder,
} from '../gdrive.js';

const TICK_MS = 60 * 1000;

let ticker = null;
let tickRunning = false;
const activeRuns = new Set();

function resolveCookiesPath() {
  const settings = loadSettings();
  let cookiesPath = settings.cookiesPath && existsSync(settings.cookiesPath) ? settings.cookiesPath : null;
  if (cookiesPath) cookiesPath = filterCookies(cookiesPath);
  return cookiesPath;
}

/** Local YYYYMMDD for a timestamp (used for the creation-date cutoff). */
function yyyymmdd(ts) {
  const d = new Date(ts || Date.now());
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}${m}${day}`;
}

function safePathSegment(value) {
  return String(value || '').replace(/[^A-Za-z0-9_-]/g, '_');
}

/**
 * Canonical single-video URL. Playlist listings sometimes carry a `list=`
 * query on each entry, which the downloader deliberately rejects. The video id
 * is authoritative, so drop playlist parameters for both metadata lookup and
 * download.
 */
function canonicalVideoUrl(entry) {
  const id = String(entry?.videoId || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (id) return `https://www.youtube.com/watch?v=${id}`;
  return entry?.url || '';
}

/** Start the 60s Google Drive Auto scheduler (idempotent; runs one immediate tick). */
export function startGdriveWatcherScheduler({ intervalMs = TICK_MS } = {}) {
  if (ticker) return ticker;
  console.log(`[GDrive Auto] Scheduler started (tick every ${Math.round(intervalMs / 1000)}s).`);

  const tick = async () => {
    if (tickRunning) return;
    const leave = work.enter();
    if (!leave) return;
    tickRunning = true;
    try {
      const due = watchers.listWatchers({ summaries: false }).filter((w) => watchers.isDue(w));
      for (const w of due) {
        if (work.paused) break;
        try {
          await runWatcherCheck(w.id, { reason: 'schedule' });
        } catch (e) {
          console.error(`[GDrive Auto] Scheduled check failed for watcher ${w.id}:`, e.message);
        }
      }
    } catch (e) {
      console.error('[GDrive Auto] Scheduler tick failed:', e.message);
    } finally {
      leave();
      tickRunning = false;
    }
  };

  tick();
  ticker = setInterval(tick, intervalMs);
  return ticker;
}

/** Stop the scheduler (used by tests). */
export function stopGdriveWatcherScheduler() {
  if (ticker) clearInterval(ticker);
  ticker = null;
  tickRunning = false;
  activeRuns.clear();
}

/**
 * Run one watcher check. Pipeline functions are injectable for tests.
 */
export async function runWatcherCheck(watcherId, {
  reason = 'manual',
  fetchListing = fetchSourceListing,
  fetchDate = fetchUploadDate,
  downloadVideo = downloadWithMetadata,
  getDrive = getDriveClient,
  ensureFolder = ensureAutoUploadFolder,
  listFolderFiles = listDriveFolderFiles,
  uploadFile = uploadFileToDriveFolder,
  pruneFolder = pruneDriveFolder,
} = {}) {
  if (activeRuns.has(watcherId)) {
    const err = new Error('A check for this watcher is already running. Try again in a moment.');
    err.statusCode = 409;
    throw err;
  }

  let watcher = watchers.getWatcher(watcherId);
  if (!watcher) {
    const err = new Error('Watcher not found.');
    err.statusCode = 404;
    throw err;
  }
  if (!watcher.enabled && reason === 'schedule') return { skipped: true, reason: 'disabled' };

  activeRuns.add(watcherId);
  const abortController = new AbortController();
  const deps = { getDrive, ensureFolder, listFolderFiles, uploadFile, pruneFolder, downloadVideo, fetchDate };

  try {
    // 1. Self-heal bare channel URLs to the stable /videos tab.
    const normalizedUrl = watchers.normalizeSourceUrl(watcher.type, watcher.sourceUrl);
    if (normalizedUrl && normalizedUrl !== watcher.sourceUrl) {
      watchers.updateWatcher(watcherId, { sourceUrl: normalizedUrl });
      watcher = watchers.getWatcher(watcherId);
      if (!watcher) throw Object.assign(new Error('Watcher was deleted during the check.'), { statusCode: 404 });
      console.log(`[GDrive Auto] Normalized source URL for "${watcher.name}" → ${normalizedUrl}`);
    }

    // 2. Poll the source (metadata only).
    let entries;
    let filteredLiveIds = [];
    try {
      const listing = await fetchListing(watcher.sourceUrl, { abortSignal: abortController.signal });
      entries = listing.entries;
      filteredLiveIds = listing.filteredLiveIds || [];
    } catch (e) {
      watchers.recordCheck(watcherId, 'error', e.message);
      return {
        checked: 0, new: 0, uploaded: [], failed: [{ error: e.message }],
        skippedExisting: 0, skippedByDate: 0, skippedBacklog: 0, pruned: 0, warnings: [],
      };
    }
    watchers.updatePollStats(watcherId, entries.length);

    // 3. Stability guard: refuse a throttled/truncated listing.
    watcher = watchers.getWatcher(watcherId);
    if (!watcher) throw Object.assign(new Error('Watcher was deleted during the check.'), { statusCode: 404 });
    if (watcher.type === 'channel' && watchers.isSuspiciouslySmall(watcher, entries.length)) {
      const msg = `Suspiciously small listing (${entries.length} videos vs usual ~${watcher.maxEntriesSeen}) — possible throttled/truncated poll. Skipping check; nothing uploaded or marked.`;
      watchers.recordCheck(watcherId, 'error', msg);
      console.warn(`[GDrive Auto] Watcher "${watcher.name}": ${msg}`);
      return {
        checked: entries.length, new: 0, uploaded: [], failed: [],
        skippedExisting: 0, skippedByDate: 0, skippedBacklog: 0, pruned: 0,
        warnings: [msg], abortedUnstable: true,
      };
    }

    const result = {
      checked: entries.length,
      new: 0,
      uploaded: [],
      failed: [],
      skippedExisting: 0,
      skippedByDate: 0,
      skippedBacklog: 0,
      pruned: 0,
      warnings: [],
    };

    // Only the newest tracked window matters. Channel tabs are newest-first;
    // playlists (max 5k items) fit entirely in this cap. This also prevents an
    // old channel back-catalogue beyond the cap from resurfacing as "new".
    const trackedEntries = entries.slice(0, watchers.TRACKED_ENTRIES_CAP);

    // 4. First check: seed future-only, or upload the newest existing video.
    if (!watcher.seeded) {
      return await runFirstCheck(watcherId, watcher, trackedEntries, filteredLiveIds, deps, result, abortController.signal);
    }

    // 5. Diff + newest-first. Only the newest `keepFiles` videos can survive
    //    retention, so older unseen videos are marked seen without downloading.
    const fresh = diffNewEntries(trackedEntries, new Set(watcher.seenVideoIds || []));
    result.new = fresh.length;
    if (!fresh.length) {
      const house = await processEntries(watcherId, watcher, [], deps, result, abortController.signal);
      finishCheck(watcherId, result, house.setupError);
      return result;
    }

    const { candidates, backlog } = selectCandidateEntries(fresh, watcher.keepFiles);
    if (backlog.length) {
      watchers.markSeen(watcherId, backlog.map((e) => e.videoId));
      result.skippedBacklog = backlog.length;
      console.log(`[GDrive Auto] Watcher "${watcher.name}": skipping ${backlog.length} older unseen video(s) — only the newest ${watcher.keepFiles} can be retained.`);
    }

    // 6. Creation-date cutoff for channels only (playlists are curator-defined).
    let eligible = candidates;
    if (watcher.type === 'channel' && candidates.length) {
      const cutoffDay = yyyymmdd(watcher.createdAt);
      eligible = [];
      for (const entry of candidates) {
        let uploadDate = null;
        try {
          uploadDate = await deps.fetchDate(canonicalVideoUrl(entry), { abortSignal: abortController.signal });
        } catch {
          uploadDate = null;
        }
        if (uploadDate && uploadDate < cutoffDay) {
          watchers.markSeen(watcherId, [entry.videoId]);
          result.skippedByDate += 1;
          console.log(`[GDrive Auto] Skipping "${entry.title}" (${entry.videoId}): published ${uploadDate}, before watcher creation.`);
          continue;
        }
        eligible.push(entry);
      }
    }

    // 7. Download + upload + prune.
    if (eligible.length) {
      const proc = await processEntries(watcherId, watcher, eligible, deps, result, abortController.signal);
      finishCheck(watcherId, result, proc.setupError);
    } else {
      const house = await processEntries(watcherId, watcher, [], deps, result, abortController.signal);
      finishCheck(watcherId, result, house.setupError);
    }
    return result;
  } finally {
    activeRuns.delete(watcherId);
  }
}

/** Handle the first check after watcher creation. */
async function runFirstCheck(watcherId, watcher, entries, filteredLiveIds, deps, result, abortSignal) {
  const ordered = sortNewestFirst(entries);

  if (watcher.initialMode === 'future' || ordered.length === 0) {
    watchers.markSeeded(watcherId, [...ordered.map((e) => e.videoId), ...filteredLiveIds]);
    watchers.recordCheck(watcherId, 'ok', '');
    console.log(`[GDrive Auto] Watcher "${watcher.name}" seeded with ${ordered.length} existing video(s). Future videos will upload.`);
    return { ...result, seeded: true, discovered: ordered.length, new: 0 };
  }

  const latest = ordered[0];
  // Mark the rest seen, but keep `seeded=false` until the latest video is
  // terminal. If Drive is temporarily unavailable, the next check must retry
  // the first-check path (which bypasses the creation-date cutoff) instead of
  // treating the old "latest" as a normal candidate and skipping it by date.
  watchers.markSeen(watcherId, [...ordered.slice(1).map((e) => e.videoId), ...filteredLiveIds]);
  result.new = 1;
  console.log(`[GDrive Auto] Watcher "${watcher.name}" first check: uploading newest existing video "${latest.title}" (${latest.videoId}).`);

  const proc = await processEntries(watcherId, watcher, [latest], deps, result, abortSignal);
  if (!proc.setupError && (result.uploaded.length > 0 || result.skippedExisting > 0)) {
    watchers.markSeeded(watcherId, []);
  }
  finishCheck(watcherId, result, proc.setupError);
  return { ...result, discovered: ordered.length };
}

/**
 * Ensure the Drive folder, enforce retention, then download/upload each entry.
 * Returns { setupError } when Drive itself is not ready (no downloads happen).
 */
async function processEntries(watcherId, watcher, entries, deps, result, abortSignal) {
  // Idle watcher that has never uploaded: don't create an empty Drive folder.
  if (!entries.length && !watcher.driveFolderId) return { setupError: null };

  let drive;
  let folder;
  try {
    drive = deps.getDrive();
    folder = await deps.ensureFolder(drive, watcher.folderName);
    watchers.setDriveFolder(watcherId, folder);
  } catch (e) {
    return { setupError: `Google Drive setup failed: ${e.message}` };
  }

  let existingFiles;
  try {
    existingFiles = await deps.listFolderFiles(drive, folder.id);
    watchers.updateDriveFileCount(watcherId, countFolderFiles(existingFiles));

    // Idle housekeeping only: when there is nothing new to upload, enforce the
    // retention count. When candidates exist, pruning happens AFTER a successful
    // upload so a quota/upload failure never deletes old files first.
    if (!entries.length && countFolderFiles(existingFiles) > watcher.keepFiles) {
      const pruned = await deps.pruneFolder(drive, folder.id, watcher.keepFiles);
      result.pruned += pruned.deleted;
      if (pruned.errors?.length) {
        result.warnings.push(`${pruned.errors.length} old file(s) could not be deleted from Drive.`);
      }
      watchers.updateDriveFileCount(watcherId, pruned.kept);
    }
  } catch (e) {
    return { setupError: `Google Drive folder check failed: ${e.message}` };
  }

  const existingVideoIds = new Set(
    folderFiles(existingFiles).map((f) => videoIdFromDriveFileName(f.name)).filter(Boolean),
  );
  const cookiesPath = resolveCookiesPath();

  for (const entry of entries) {
    const current = watchers.getWatcher(watcherId);
    if (!current) break; // deleted mid-run

    if (existingVideoIds.has(entry.videoId)) {
      watchers.markSeen(watcherId, [entry.videoId]);
      result.skippedExisting += 1;
      console.log(`[GDrive Auto] Already on Drive, skipping "${entry.title}" (${entry.videoId}).`);
      continue;
    }

    const tempDir = join(TMP_DIR, 'gdrive-auto', safePathSegment(watcherId), safePathSegment(entry.videoId));
    try {
      rmSync(tempDir, { recursive: true, force: true });
      mkdirSync(tempDir, { recursive: true });

      console.log(`[GDrive Auto] Watcher "${current.name}" downloading "${entry.title}" (${entry.videoId})…`);
      const meta = await deps.downloadVideo(canonicalVideoUrl(entry), {
        format: current.format,
        quality: current.quality,
        audioLanguage: current.audioLanguage,
        cookiesPath,
        onProgress: null,
        abortSignal,
        outputDir: tempDir,
      });

      const remoteName = buildRemoteFileName(entry.videoId, meta.filePath);
      const file = await deps.uploadFile(drive, meta.filePath, folder.id, remoteName, null, abortSignal);
      existingVideoIds.add(entry.videoId);

      let warning = '';
      try {
        const pruned = await deps.pruneFolder(drive, folder.id, current.keepFiles, {
          protectedFileIds: [file.id],
        });
        result.pruned += pruned.deleted;
        watchers.updateDriveFileCount(watcherId, pruned.kept);
        if (pruned.errors?.length) {
          warning = `${pruned.errors.length} old file(s) could not be deleted from Drive.`;
          result.warnings.push(warning);
        }
      } catch (pruneErr) {
        warning = `Uploaded, but folder pruning failed: ${pruneErr.message}`;
        result.warnings.push(warning);
      }

      const fileSize = existsSync(meta.filePath) ? statSync(meta.filePath).size : 0;
      watchers.logUpload(watcherId, {
        videoId: entry.videoId,
        fileId: file.id,
        fileName: remoteName,
        title: meta.title,
        size: fileSize,
        warning,
      });
      watchers.markSeen(watcherId, [entry.videoId]);
      result.uploaded.push({
        videoId: entry.videoId,
        title: meta.title,
        fileId: file.id,
        fileName: remoteName,
        warning,
      });
      console.log(`[GDrive Auto] ✅ Uploaded "${meta.title}" → ${remoteName}`);
    } catch (e) {
      console.error(`[GDrive Auto] ❌ Failed "${entry.title}" (${entry.videoId}):`, e.message);
      watchers.recordFailure(watcherId, { videoId: entry.videoId, error: e.message });
      result.failed.push({ videoId: entry.videoId, title: entry.title, error: e.message });
    } finally {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch { /* best effort */ }
    }
  }

  // If every candidate was already on Drive, no upload-triggered prune ran.
  // Enforce retention now (but still never prune when downloads/uploads failed).
  if (entries.length && result.uploaded.length === 0 && result.failed.length === 0
      && countFolderFiles(existingFiles) > watcher.keepFiles) {
    try {
      const pruned = await deps.pruneFolder(drive, folder.id, watcher.keepFiles);
      result.pruned += pruned.deleted;
      watchers.updateDriveFileCount(watcherId, pruned.kept);
      if (pruned.errors?.length) {
        result.warnings.push(`${pruned.errors.length} old file(s) could not be deleted from Drive.`);
      }
    } catch (pruneErr) {
      result.warnings.push(`Folder pruning failed: ${pruneErr.message}`);
    }
  }

  return { setupError: null };
}

/** Record the final watcher status for a completed check. */
function finishCheck(watcherId, result, setupError = null) {
  if (setupError) result.setupError = setupError;
  const failed = result.failed.length;
  const parts = [];
  if (setupError) parts.push(setupError);
  if (failed) parts.push(`${failed} video(s) failed — see recent errors.`);
  if (result.warnings.length) parts.push(...result.warnings.slice(0, 3));
  const errorText = parts.join(' ');

  const status = setupError || (failed && !result.uploaded.length) ? 'error' : 'ok';
  watchers.recordCheck(watcherId, status, errorText);
}
