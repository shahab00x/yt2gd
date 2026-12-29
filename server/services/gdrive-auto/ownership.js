import { driveJobProperties, isRegularFolderFile, reconcileDriveJob } from './identity.js';
import { planDriveSelection, videoIdFromDriveFileName } from './helpers.js';

const ownershipKeys = ['jobId', 'watcherId', 'videoId', 'rank'];

function indexBy(items, key) {
  const index = new Map();
  for (const item of items) {
    const value = key(item);
    if (!value) continue;
    if (!index.has(value)) index.set(value, []);
    index.get(value).push(item);
  }
  return index;
}

export function isLegacyMatch(file, job, folderId) {
  return isRegularFolderFile(file, folderId) &&
    job.phase === 'succeeded' && job.destinationId === folderId && job.fileId === file.id &&
    !ownershipKeys.some(key => Object.hasOwn(file.appProperties || {}, key)) &&
    videoIdFromDriveFileName(file.name) === job.videoId;
}

export function classifyDriveFolder(watcher, files) {
  const jobs = Object.values(watcher.jobs || {});
  const byFile = indexBy(jobs, job => job.fileId);
  const filesById = indexBy(files, file => file?.id);
  const byRemoteJob = indexBy(files, file => file?.appProperties?.jobId);
  const managed = [];
  const adoptable = [];
  let unmanagedCount = 0;
  let conflictCount = 0;
  const folderId = watcher.driveFolderId;

  for (const file of files) {
    const properties = file?.appProperties || {};
    const job = watcher.jobs?.[properties.jobId];
    const claimsLocalOwner = properties.watcherId === watcher.id || job?.watcherId === watcher.id;
    let conflict = filesById.get(file?.id)?.length > 1;

    if (claimsLocalOwner) {
      if (!conflict && job?.phase === 'succeeded' && job.fileId === file.id &&
          job.destinationId === folderId && reconcileDriveJob(byRemoteJob.get(job.id) || [], job).status === 'matched') {
        managed.push({ id: file.id, name: file.name, rank: job.rank, jobId: job.id, videoId: job.videoId });
        continue;
      }
      conflict = true;
    }
    if (conflict) conflictCount++;
    if (!isRegularFolderFile(file, folderId)) continue;
    unmanagedCount++;
    const candidates = byFile.get(file.id) || [];
    if (!conflict && candidates.length === 1 && isLegacyMatch(file, candidates[0], folderId)) {
      const legacy = candidates[0];
      adoptable.push({ id: file.id, name: file.name, rank: legacy.rank, jobId: legacy.id, videoId: legacy.videoId });
    }
  }
  return { managed, adoptable, unmanagedCount, conflictCount };
}

export function planOwnedRetention(watcher, files, keepFiles = watcher.keepFiles, protectedFileIds = []) {
  const classification = classifyDriveFolder(watcher, files);
  const { excessFiles } = planDriveSelection([], classification.managed, keepFiles, { protectedFileIds });
  return { classification, affectedFiles: excessFiles };
}

export function matchesTaggedFile(file, job) {
  return file?.id === job.fileId && reconcileDriveJob([file], job).status === 'matched';
}

export function propertiesAfterAdoption(file, job) {
  return { ...file.appProperties, ...driveJobProperties(job) };
}
