import { statSync } from 'node:fs';
import { tempJobs, verifiedTemporaryPath } from '../temp-jobs.js';
import { downloadWithMetadata } from '../downloader.js';
import { fetchSourceListing, fetchUploadDate } from '../bastyon/monitor.js';
import { createWatcherRunner, createWatcherTicker, WatcherRunError } from '../watchers/runner.js';
import { classifyDelivery } from '../watchers/ordering.js';
import { buildRemoteFileName, countFolderFiles, planDriveSelection } from './helpers.js';
import { runDriveRetention } from './retention.js';
import { classifyDriveFolder } from './ownership.js';
import { driveJobProperties, reconcileDriveJob } from './identity.js';
import { getDriveClient, ensureAutoUploadFolder, readPinnedDriveFolder, listDriveFolderFiles, readDriveFile, trashDriveFile, uploadFileToDriveFolder } from '../gdrive.js';
import * as watchers from './watchers.js';
import { retryTransition, classifyDownloadFailure } from '../watchers/recovery.js';
import { repairWatcherCleanup } from '../watchers/repair.js';

const run = createWatcherRunner(watchers, 'drive');
export const withDriveWatcherLock = run.withLock;

export function runWatcherCheck(id, {
  fetchListing = fetchSourceListing,
  fetchDate = fetchUploadDate,
  downloadVideo = downloadWithMetadata,
  getDrive = getDriveClient,
  ensureFolder = ensureAutoUploadFolder,
  readFolder = readPinnedDriveFolder,
  listFolderFiles = listDriveFolderFiles,
  uploadFile = uploadFileToDriveFolder,
  inspectFile = readDriveFile,
  trashFile = trashDriveFile,
  ...options
} = {}) {
  return run(id, { ...options, fetchListing, fetchDate }, async context => {
    const { check, mutate, storeJob, complete, fail, classifyOne, signal, now, result } = context;
    const watcher = check();
    if (watcher.destinationIntent) {
      result.setupError = 'Review the previous Drive folder creation before selecting a destination.';
      return;
    }
    const jobs = context.jobs.filter(job => {
      if (!job.destinationId || !watcher.driveFolderId || job.destinationId === watcher.driveFolderId) return true;
      storeJob(job.id, { phase: 'review', errorCode: 'DESTINATION_CHANGED' });
      return false;
    });
    const pendingReceipts = jobs.filter(job => job.phase === 'uploading');
    const baseline = jobs.find(job => job.bypassDate && job.phase !== 'uploading');
    // Rank from listing metadata and verified Drive files before querying YouTube.
    const eligibility = classifyDelivery(watcher, baseline ? [baseline] : jobs, { kind: 'drive', now: now() });
    for (const job of eligibility.excluded) await classifyOne(job);
    let contenders = [...eligibility.ready, ...eligibility.lookups];
    async function checkDates(selected) {
      const ready = [];
      for (const job of selected) {
        const classified = await classifyOne(job);
        if (result.youtubePaused) return [];
        if (classified) ready.push(classified);
      }
      return ready;
    }
    // Avoid creating a destination until at least one selected video qualifies.
    if (!watcher.driveFolderId) {
      contenders = await checkDates(planDriveSelection(contenders, [], watcher.keepFiles).candidates);
      if (!contenders.length && !pendingReceipts.length) return;
    }

    let drive;
    let folder;
    let files;
    try {
      drive = getDrive();
      if (watcher.driveFolderId) {
        folder = await readFolder(drive, watcher.driveFolderId, watcher.driveFolderParentId);
        if (!watcher.driveFolderParentId && folder.parentId) context.bindFolder(folder);
      } else {
        let started = false;
        const beforeWrite = () => {
          check();
          if (!started) mutate(current => { current.destinationIntent = { folderName: watcher.folderName, at: now() }; });
          started = true;
        };
        check();
        folder = await ensureFolder(drive, watcher.folderName, { beforeWrite });
        if (!folder?.id) throw new Error('The Drive destination returned no folder ID.');
        context.bindFolder(folder);
      }
      files = await listFolderFiles(drive, folder.id);
      mutate(current => { current.driveFileCount = countFolderFiles(files); });
    } catch (err) {
      if (err instanceof WatcherRunError || err.code === 'STORE_UNAVAILABLE') throw err;
      result.setupError = err.code === 'DESTINATION_UNAVAILABLE' ? err.message : 'Could not prepare the Drive folder.';
      return;
    }

    function reconcile(job, listing) {
      const outcome = reconcileDriveJob(listing, job);
      if (outcome.status === 'matched') {
        const file = outcome.file;
        complete(job, { fileId: file.id, fileName: file.name, title: job.title, size: Number(file.size || job.fileSize) || 0,
          cleanupPending: Boolean(job.localDir) });
        return true;
      }
      storeJob(job.id, {
        phase: 'review', reviewFrom: 'uploading', errorCode: outcome.status === 'conflict' ? 'DRIVE_RECEIPT_CONFLICT' : 'DRIVE_UPLOAD_UNKNOWN',
      }, { receipt: true });
      return false;
    }

    for (const job of pendingReceipts) reconcile(job, files);

    const classification = classifyDriveFolder(check(), files);
    const { managed } = classification;
    mutate(current => {
      current.ownedFileCount = managed.length;
      current.unmanagedFileCount = classification.unmanagedCount;
      current.ownershipConflictCount = classification.conflictCount;
      for (const file of managed) {
        const job = current.jobs[file.jobId];
        if (job.adoptionState === 'tagging') job.adoptionState = 'applied';
      }
    });
    const present = new Set(managed.map(file => file.videoId));
    const candidates = contenders.filter(job => {
      if (!present.has(job.videoId)) return true;
      storeJob(job.id, { phase: 'excluded', errorCode: 'ALREADY_DELIVERED' });
      result.skippedExisting++;
      return false;
    });
    const plan = planDriveSelection(candidates, managed, watcher.keepFiles);
    for (const job of plan.superseded) storeJob(job.id, { phase: 'superseded', errorCode: 'NEWER_FILES_RETAINED' });
    result.skippedBacklog = plan.superseded.length;
    const retain = async () => {
      const retention = await runDriveRetention({
        guard: check,
        list: async current => {
          const pinned = await readFolder(drive, current.driveFolderId, current.driveFolderParentId);
          return listFolderFiles(drive, pinned.id);
        },
        inspect: fileId => inspectFile(drive, fileId),
        trash: (fileId, etag) => trashFile(drive, fileId, etag),
        protectedFileIds: result.uploaded.map(upload => upload.fileId),
      });
      result.pruned += retention.trashed.length;
      result.warnings.push(...retention.warnings.map(warning => warning.message));
      if (retention.trashed.length || retention.warnings.length || check().retentionWarning || (retention.complete && check().retentionApproval)) mutate(current => {
        current.driveFileCount = Math.max(0, current.driveFileCount - retention.trashed.length);
        current.ownedFileCount = Math.max(0, current.ownedFileCount - retention.trashed.length);
        current.retentionWarning = retention.warnings[0]?.message || '';
        if (retention.complete) current.retentionApproval = null;
      });
    };
    const selected = watcher.driveFolderId ? await checkDates(plan.candidates) : plan.candidates;
    if (result.youtubePaused) return;
    if (!selected.length) {
      await retain();
      return;
    }

    for (const candidate of selected) {
      const job = { ...candidate, destinationId: folder.id };
      const current = check();
      const temp = tempJobs.create('drive:' + id, { kind: 'drive', reference: job.id });
      const directory = temp.directory;
      const release = tempJobs.take(temp.id, true);
      let dispatched = false;
      let keepFile = false;
      try {
        storeJob(job.id, { phase: 'downloading', destinationId: folder.id, configVersion: current.configVersion, localDir: directory, tempId: temp.id, folderParentId: folder.parentId || current.driveFolderParentId });
        const meta = await downloadVideo(job.url, {
          format: current.format, quality: current.quality, audioLanguage: current.audioLanguage,
          cookiePolicy: { ids: current.cookieProfileIds, preferred: job.profileId },
          onProfile: profileId => storeJob(job.id, { profileId }), abortSignal: signal, outputDir: directory,
        });
        verifiedTemporaryPath(meta.filePath, directory);
        const name = buildRemoteFileName(job.videoId, meta.filePath);
        const size = statSync(meta.filePath).size;
        storeJob(job.id, { phase: 'uploading', fileName: name, fileSize: size });
        check();
        dispatched = true;
        const file = await uploadFile(drive, meta.filePath, folder.id, name, null, signal, { beforeWrite: check, appProperties: driveJobProperties(job) });
        if (!file?.id) throw new Error('Drive did not return a file ID.');
        complete(job, { fileId: file.id, fileName: name, title: meta.title, size, cleanupPending: true });
        watchers.mutateWatcher(id, active => {
          if (active.driveFolderId === folder.id) active.driveFileCount++;
          else return false;
        });
      } catch (err) {
        if (err.code === 'STORE_UNAVAILABLE') {
          keepFile = true;
          throw err;
        }
        if (err.code === 'WATCHER_STALE') {
          keepFile = dispatched;
          storeJob(job.id, { phase: dispatched ? 'review' : 'pending', reviewFrom: dispatched ? 'uploading' : null, errorCode: dispatched ? 'DESTINATION_CHANGED' : null }, { receipt: true });
          throw err;
        }
        const quotaRejected = err.message === 'GOOGLE_DRIVE_QUOTA_EXCEEDED';
        if (dispatched && !quotaRejected) {
          let latest;
          try {
            latest = await listFolderFiles(drive, folder.id);
          } catch {
            // Unavailable evidence leaves the original job held for review.
          }
          if (!latest || !reconcile(job, latest)) {
            const code = watchers.findJob(id, job.videoId, job.sourceRevision)?.errorCode || 'DRIVE_UPLOAD_UNKNOWN';
            fail(job, err, { phase: 'review', reviewFrom: 'uploading', errorCode: code });
            keepFile = true;
          }
        } else {
          const code = quotaRejected ? 'DRIVE_QUOTA_EXCEEDED' : classifyDownloadFailure(err, signal);
          fail(job, err, retryTransition(job, code, 'pending', { now: now(), serverDelayMs: err.retryAfterMs || 0 }));
        }
        if (quotaRejected || (!dispatched && ['YTDLP_THROTTLED', 'COOKIES_WAIT'].includes(err.code))) break;
      } finally {
        try {
          if (keepFile) tempJobs.mark(temp.id, 'uncertain');
          else {
            const completed = watchers.findJob(id, job.videoId, job.sourceRevision);
            if (completed?.phase === 'succeeded') repairWatcherCleanup(watchers, id, completed);
            else tempJobs.mark(temp.id, 'terminal');
          }
        } finally {
          release();
        }
      }
    }
    if (!result.failed.length) await retain();
  });
}

const ticker = createWatcherTicker('GDrive Auto', watchers, runWatcherCheck);
export const startGdriveWatcherScheduler = ticker.start;
export const stopGdriveWatcherScheduler = ticker.stop;
