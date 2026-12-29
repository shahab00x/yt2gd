import { DRIVE_FOLDER_MIME } from './helpers.js';

export const DRIVE_SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';

export function driveJobProperties(job) {
  return {
    jobId: String(job.id), watcherId: String(job.watcherId), videoId: String(job.videoId), rank: String(job.rank),
  };
}

export function isRegularFolderFile(file, folderId) {
  return Boolean(file?.id && file.mimeType && ![DRIVE_FOLDER_MIME, DRIVE_SHORTCUT_MIME].includes(file.mimeType) &&
    file.trashed === false && Array.isArray(file.parents) &&
    file.parents.length === 1 && file.parents[0] === folderId);
}

export function reconcileDriveJob(files, job) {
  const related = files.filter(file => file?.appProperties?.jobId === job.id);
  if (related.length === 0) return { status: 'missing' };
  if (related.length > 1) return { status: 'conflict' };
  const [file] = related;
  const expected = driveJobProperties(job);
  if (!isRegularFolderFile(file, job.destinationId) ||
      !Object.entries(expected).every(([key, value]) => file.appProperties[key] === value)) {
    return { status: 'conflict' };
  }
  return { status: 'matched', file };
}
