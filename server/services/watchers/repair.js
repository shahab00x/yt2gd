import { tempJobs } from '../temp-jobs.js';
import { lstatSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { TMP_DIR } from '../runtime-paths.js';
import { getDriveClient, listDriveFolderFiles, readPinnedDriveFolder } from '../gdrive.js';
import { reconcileDriveJob } from '../gdrive-auto/identity.js';
import * as bastyon from '../bastyon/watchers.js';
import * as drive from '../gdrive-auto/watchers.js';
import * as drafts from '../bastyon/drafts.js';
import { completeWatcherJob, transitionJob } from './repository.js';

const driveScratch = join(TMP_DIR, 'gdrive-auto');
const below = (root, child) => {
  const name = relative(root, child);
  return name && name !== '..' && !name.startsWith('..' + sep) && resolve(root, name) === resolve(child);
};

function removeOwned(root, path, recursive = false) {
  if (typeof path !== 'string' || !below(root, path)) return false;
  try {
    if (!lstatSync(path).isSymbolicLink() && realpathSync(root) !== resolve(root)) return false;
    const parent = realpathSync(dirname(path));
    if (parent !== resolve(dirname(path)) || (parent !== root && !below(root, parent))) return false;
    rmSync(path, { recursive, force: true });
    return true;
  } catch (error) {
    return error.code === 'ENOENT';
  }
}

export function cleanupDelivery(job, draft) {
  if (job.phase !== 'succeeded') return false;
  if (job.tempId) {
    const temp = tempJobs.get(job.tempId);
    if (!temp) return true;
    if (temp.kind !== 'drive' || temp.owner !== 'drive:' + job.watcherId || temp.reference !== job.id) return false;
    tempJobs.mark(temp.id, 'terminal');
    return true;
  }
  if (job.localDir) return removeOwned(driveScratch, job.localDir, true);
  const paths = new Set([...(job.cleanupPaths || []), ...(draft?.filePath ? [draft.filePath] : [])]);
  let complete = true;
  for (const path of paths) {
    if (!draft || !removeOwned(drafts.draftStagingDir(draft.id), path)) complete = false;
  }
  return complete;
}

export function mirrorDraft(job, draft = job.draftId && drafts.getDraft(job.draftId)) {
  if (!draft) return;
  if (job.phase === 'succeeded') {
    if (draft.status !== 'published' || draft.txid !== job.txid || draft.fileSize) {
      drafts.updateDraft(draft.id, { status: 'published', txid: job.txid, error: '', fileSize: 0 });
    }
  } else if (['review', 'failed', 'cancelled', 'media_ready', 'staged', 'retry_wait'].includes(job.phase)) {
    const status = ['review', 'failed', 'cancelled'].includes(job.phase) ? 'failed' : 'draft';
    if (draft.status !== status || (status === 'draft' && draft.error)) {
      drafts.updateDraft(draft.id, { status, error: status === 'failed' ? 'Review publication status before retrying.' : '' });
    }
  }
}

export function repairWatcherCleanup(store, watcherId, job) {
  const draft = job.draftId && drafts.getDraft(job.draftId);
  mirrorDraft(job, draft);
  if (job.cleanupPending && cleanupDelivery(job, draft)) {
    return store.mutateWatcher(watcherId, watcher => transitionJob(watcher.jobs[job.id], {
      cleanupPending: false, cleanupPaths: [], localDir: null, tempId: null,
    })).jobs[job.id];
  }
  return job;
}

export function repairDraftCleanup(draft) {
  if (!draft.delivery?.cleanupPending || !cleanupDelivery(draft.delivery, draft)) return draft;
  return drafts.updateDraft(draft.id, {
    status: 'published', txid: draft.delivery.txid, error: '', fileSize: 0,
    delivery: { ...draft.delivery, cleanupPending: false, cleanupPaths: [] },
  });
}

export async function lookupDriveReceipt(watcher, job, {
  connect = getDriveClient, readFolder = readPinnedDriveFolder, listFiles = listDriveFolderFiles,
} = {}) {
  if (!job.destinationId) return { status: 'missing' };
  try {
    const service = connect();
    const parent = job.folderParentId || (job.destinationId === watcher.driveFolderId ? watcher.driveFolderParentId : null);
    if (!parent) return { status: 'unavailable' };
    const folder = await readFolder(service, job.destinationId, parent);
    return reconcileDriveJob(await listFiles(service, folder.id), job);
  } catch (error) {
    if (error.code === 'STORE_UNAVAILABLE') throw error;
    return { status: 'unavailable' };
  }
}

function readyDraft(draft) {
  if (!draft?.filePath || !below(drafts.draftStagingDir(draft.id), draft.filePath) ||
      draft.status === 'downloading' || !Number.isSafeInteger(draft.fileSize) || draft.fileSize <= 0) return false;
  try {
    const stat = lstatSync(draft.filePath);
    return stat.isFile() && stat.size === draft.fileSize;
  } catch { return false; }
}

export async function repairDelivery(driveOperations = {}, { bastyonReady = true, driveReady = true } = {}) {
  const linked = new Map(drafts.listDrafts().filter(draft => draft.jobId).map(draft => [draft.jobId, draft]));
  for (const [kind, store, ready] of [['drive', drive, driveReady], ['bastyon', bastyon, bastyonReady]]) {
    if (!ready) continue;
    for (const watcher of store.storedWatchers()) {
      for (const job of Object.values(watcher.jobs)) {
        let repaired = job;
        const linkedDraft = kind === 'bastyon' ? linked.get(job.id) : null;
        if (linkedDraft && !job.draftId && job.phase === 'pending' && linkedDraft.accountId === job.destinationId) {
          repaired = store.mutateWatcher(watcher.id, current => transitionJob(current.jobs[job.id], {
            draftId: linkedDraft.id,
          })).jobs[job.id];
        }
        if (kind === 'drive' && job.phase === 'uploading') {
          const outcome = await lookupDriveReceipt(watcher, job, driveOperations);
          repaired = store.mutateWatcher(watcher.id, current => {
            const record = current.jobs[job.id];
            if (outcome.status === 'matched') {
              completeWatcherJob(current, record, { fileId: outcome.file.id, fileName: outcome.file.name,
                videoId: job.videoId, title: job.title, at: Date.now() });
              record.cleanupPending = Boolean(job.localDir);
            } else {
              transitionJob(record, { phase: 'review', reviewFrom: 'uploading', errorCode: 'DRIVE_UPLOAD_UNKNOWN' });
            }
          }).jobs[job.id];
        } else if (['uploading', 'broadcasting', 'downloading'].includes(job.phase)) {
          const initial = job.phase === 'downloading';
          const draft = job.draftId && drafts.getDraft(job.draftId);
          const phase = initial ? (readyDraft(draft) ? 'staged' : 'pending') : 'review';
          repaired = store.mutateWatcher(watcher.id, current => transitionJob(current.jobs[job.id], {
            phase, nextAttemptAt: null, reviewFrom: initial ? null : job.phase,
            errorCode: initial ? null : job.phase === 'broadcasting' ? 'BROADCAST_UNKNOWN' : 'MEDIA_UNKNOWN',
          })).jobs[job.id];
        }
        if (repaired.phase === 'succeeded') repairWatcherCleanup(store, watcher.id, repaired);
        else if (repaired !== job || repaired.phase === 'review') mirrorDraft(repaired);
      }
    }
  }

  for (const draft of drafts.listDrafts()) {
    if (draft.jobId) continue;
    const delivery = draft.delivery;
    if (delivery?.phase === 'succeeded') {
      repairDraftCleanup(draft);
    } else if (draft.status === 'publishing' || ['uploading', 'broadcasting'].includes(delivery?.phase)) {
      const phase = ['media_ready', 'staged'].includes(delivery?.phase) ? delivery.phase : 'review';
      drafts.updateDraft(draft.id, {
        status: phase === 'review' ? 'failed' : 'draft',
        error: phase === 'review' ? 'Review the previous publication before retrying.' : '',
        delivery: { ...delivery, phase, ...(phase === 'review' ? { reviewFrom: delivery?.phase || 'legacy' } : {}) },
      });
    }
  }
}
