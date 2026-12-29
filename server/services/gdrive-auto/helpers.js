/**
 * Pure helpers for the Google Drive Auto section.
 *
 * Kept dependency-free so the retention/selection rules can be unit-tested
 * without touching the Drive API or the watcher store.
 */

import { basename, extname } from 'node:path';

export const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';

/** Escape a value used inside a Drive `q` query string. */
export function escapeDriveQueryValue(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Make a user-supplied watcher name safe to use as a single Drive folder name.
 * Keeps Unicode and normal spaces; removes path separators/control chars and
 * trims leading/trailing dots/spaces (which Drive treats specially).
 */
export function sanitizeDriveFolderName(name) {
  let s = String(name ?? '').replace(/[\\/]+/g, '-');
  s = s.replace(/[\u0000-\u001f\u007f]/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/^[. ]+|[. ]+$/g, '');
  if (!s || s === '.' || s === '..') return '';
  return s.slice(0, 120).trim();
}

/** Make a yt-dlp output filename safe as a Drive file name. */
export function sanitizeDriveFileName(name) {
  let s = String(name ?? '').replace(/[\\/]+/g, '-');
  s = s.replace(/[\u0000-\u001f\u007f]/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  return s || 'video';
}

/**
 * Build the deterministic remote file name used for dedup across restarts:
 *   <videoId> - <title>.<ext>
 * The video id prefix lets a later check recognize an upload that completed
 * just before a crash, even if the watcher's seen state was never saved.
 */
export function buildRemoteFileName(videoId, filePath) {
  const id = String(videoId || '').replace(/[^A-Za-z0-9_-]/g, '');
  const base = sanitizeDriveFileName(basename(String(filePath || '')));
  const ext = extname(base);
  let stem = ext ? base.slice(0, -ext.length) : base;
  if (!stem.trim()) stem = 'video';
  const prefix = id ? `${id} - ` : '';
  const maxStemLength = Math.max(20, 220 - prefix.length - ext.length);
  if (stem.length > maxStemLength) stem = stem.slice(0, maxStemLength).trim();
  return `${prefix}${stem}${ext}`;
}

/** Extract the 11-character YouTube id from a file named by buildRemoteFileName. */
export function videoIdFromDriveFileName(name) {
  const match = String(name ?? '').match(/^([A-Za-z0-9_-]{11})\s+-\s+/);
  return match ? match[1] : null;
}

/** Newest-first ordering. Flat YouTube listings are already newest-first. */
export function sortNewestFirst(entries) {
  const list = [...(entries || [])];
  if (list.length < 2) return list;
  // Mixed/unknown timestamps are common in flat listings. In that case the
  // listing order is more trustworthy than treating missing dates as "oldest".
  if (!list.every((e) => e && e.timestamp)) return list;
  return list.sort((a, b) => (Number(b?.timestamp) || 0) - (Number(a?.timestamp) || 0));
}

/**
 * Split fresh entries into the ones worth uploading now and the backlog that
 * would be pruned immediately anyway. With keepFiles=3, uploading more than
 * the newest 3 new videos can never affect the final folder state.
 */
export function selectCandidateEntries(entries, keepFiles) {
  const ordered = sortNewestFirst(entries);
  const keep = Math.max(0, Number.parseInt(keepFiles, 10) || 0);
  return {
    candidates: ordered.slice(0, keep),
    backlog: ordered.slice(keep),
  };
}

/** Files that count toward retention: real files, not subfolders/trash. */
export function folderFiles(files) {
  return (files || []).filter(
    (f) => f && f.id && f.mimeType !== DRIVE_FOLDER_MIME && f.trashed !== true,
  );
}

export function countFolderFiles(files) {
  return folderFiles(files).length;
}

function fileTimestamp(file) {
  return (
    Date.parse(file?.createdTime || '') ||
    Date.parse(file?.modifiedTime || '') ||
    0
  );
}

/**
 * Return the files that should be deleted to leave at most `keepFiles`.
 * `protectedFileIds` (the just-uploaded file) are never selected for deletion,
 * even if its createdTime is unexpectedly old.
 */
export function selectFilesToDelete(files, keepFiles, { protectedFileIds = [] } = {}) {
  const keep = Math.max(0, Number.parseInt(keepFiles, 10) || 0);
  const protectedSet = new Set(protectedFileIds || []);
  const sorted = [...folderFiles(files)].sort((a, b) => {
    const diff = fileTimestamp(b) - fileTimestamp(a);
    if (diff !== 0) return diff;
    return String(a.id).localeCompare(String(b.id));
  });
  return sorted.slice(keep).filter((f) => !protectedSet.has(f.id));
}

/** Compare eligible work with verified, ranked managed files. */
export function planDriveSelection(jobs, managedFiles, keepFiles, { protectedFileIds = [] } = {}) {
  const keep = Math.max(0, Number.parseInt(keepFiles, 10) || 0);
  const files = [...managedFiles].sort((a, b) => b.rank - a.rank || String(a.id).localeCompare(String(b.id)));
  const boundary = files[keep - 1]?.rank;
  const jobOrder = [...jobs].sort((a, b) => b.rank - a.rank || String(a.id).localeCompare(String(b.id)));
  const contenders = [
    ...files.map(file => ({ rank: file.rank })),
    ...jobOrder.map(job => ({ rank: job.rank, job })),
  ].sort((a, b) => b.rank - a.rank);
  const candidates = contenders.slice(0, keep).flatMap(entry => entry.job ? [entry.job] : []);
  const selected = new Set(candidates.map(job => job.id));
  const superseded = [];
  const waiting = [];
  for (const job of jobOrder) {
    if (selected.has(job.id)) continue;
    if (keep === 0 || (boundary !== undefined && job.rank <= boundary)) superseded.push(job);
    else waiting.push(job);
  }
  const protectedIds = new Set(protectedFileIds);
  return {
    candidates, superseded, waiting,
    excessFiles: files.slice(keep).filter(file => !protectedIds.has(file.id)),
  };
}
