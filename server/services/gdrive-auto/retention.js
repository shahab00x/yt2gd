import { workersPaused } from '../watchers/runner.js';
import { matchesTaggedFile, planOwnedRetention } from './ownership.js';

const replacing = new Set(['pending', 'ready', 'downloading', 'staged', 'uploading', 'retry_wait', 'review']);

function unresolvedReplacement(watcher) {
  return Object.values(watcher.jobs).some(job =>
    (job.destinationId === watcher.driveFolderId || (!job.destinationId && job.sourceRevision === watcher.sourceRevision)) &&
    replacing.has(job.phase),
  );
}

const messages = {
  RETENTION_PLAN_CHANGED: 'Drive contents changed. Confirm a fresh retention preview.',
  RETENTION_LIST_UNAVAILABLE: 'Drive could not supply a complete verified listing. Retention will retry later.',
  OWNERSHIP_CHANGED: 'Ownership or folder placement changed before trash. The file was left in Drive.',
  TRASH_UNCONFIRMED: 'Drive could not confirm the trash operation. Retention will retry after verifying the file.',
};

export async function runDriveRetention({
  guard, list, inspect, trash, protectedFileIds = [], paused = workersPaused,
}) {
  const result = { trashed: [], warnings: [], complete: false };
  const warn = (code, fileId) => result.warnings.push({ code, fileId, message: messages[code] });

  async function scan() {
    let watcher = guard();
    if (paused() || watcher.destinationIntent || !watcher.driveFolderId) return { skipped: 'paused' };
    if (unresolvedReplacement(watcher)) return { skipped: 'replacement_unresolved' };
    let files;
    try {
      files = await list(watcher);
    } catch (err) {
      if (err.code === 'WATCHER_STALE' || err.code === 'STORE_UNAVAILABLE') throw err;
      warn('RETENTION_LIST_UNAVAILABLE');
      return null;
    }
    watcher = guard();
    if (paused() || unresolvedReplacement(watcher)) return { skipped: 'replacement_unresolved' };
    const plan = planOwnedRetention(watcher, files, watcher.keepFiles, protectedFileIds);
    if (watcher.retentionApproval) {
      const allowed = new Set(watcher.retentionApproval.fileIds);
      if (plan.affectedFiles.some(file => !allowed.has(file.id))) {
        warn('RETENTION_PLAN_CHANGED');
        return null;
      }
    }
    return { watcher, ...plan };
  }

  const original = await scan();
  if (!original) return result;
  if (original.skipped) return { ...result, skipped: original.skipped };
  if (!original.affectedFiles.length) {
    return { ...result, complete: original.classification.managed.length <= original.watcher.keepFiles };
  }

  for (const candidate of original.affectedFiles) {
    const current = await scan();
    if (!current || current.skipped) break;
    const fresh = current.affectedFiles.find(file => file.id === candidate.id && file.jobId === candidate.jobId && file.rank === candidate.rank);
    if (!fresh) continue;

    let detail;
    try {
      detail = await inspect(fresh.id);
    } catch {
      warn('RETENTION_LIST_UNAVAILABLE', fresh.id);
      continue;
    }
    const watcher = guard();
    if (paused() || unresolvedReplacement(watcher)) break;
    const job = watcher.jobs[fresh.jobId];
    if (!job || job.phase !== 'succeeded' || job.rank !== fresh.rank || !matchesTaggedFile(detail, job)) {
      warn('OWNERSHIP_CHANGED', fresh.id);
      continue;
    }
    try {
      await trash(fresh.id, detail.etag);
      result.trashed.push(fresh.id);
    } catch (err) {
      if (err.code === 'WATCHER_STALE' || err.code === 'STORE_UNAVAILABLE') throw err;
      warn('TRASH_UNCONFIRMED', fresh.id);
    }
  }
  if (!result.warnings.length) {
    const after = await scan();
    result.complete = Boolean(after?.classification && after.classification.managed.length <= after.watcher.keepFiles);
  }
  return result;
}
