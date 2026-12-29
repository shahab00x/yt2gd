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
 * Build a readable remote file name with a video ID prefix.
 * Ownership and deduplication use confirmed Drive receipts and properties.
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

/** Files shown in the folder's general file count. */
export function folderFiles(files) {
  return (files || []).filter(
    (f) => f && f.id && f.mimeType !== DRIVE_FOLDER_MIME && f.trashed !== true,
  );
}

export function countFolderFiles(files) {
  return folderFiles(files).length;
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
