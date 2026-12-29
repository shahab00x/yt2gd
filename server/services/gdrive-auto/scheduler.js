import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { loadSettings } from '../settings.js';
import { filterCookies, downloadWithMetadata, TMP_DIR } from '../downloader.js';
import { fetchSourceListing, fetchUploadDate } from '../bastyon/monitor.js';
import { createWatcherRunner, createWatcherTicker, WatcherRunError } from '../watchers/runner.js';
import { buildRemoteFileName, countFolderFiles, folderFiles, planDriveSelection } from './helpers.js';
import { getDriveClient, ensureAutoUploadFolder, listDriveFolderFiles, uploadFileToDriveFolder } from '../gdrive.js';
import * as watchers from './watchers.js';

const run = createWatcherRunner(watchers, 'drive');

export function runWatcherCheck(id, {
  fetchListing = fetchSourceListing,
  fetchDate = fetchUploadDate,
  downloadVideo = downloadWithMetadata,
  getDrive = getDriveClient,
  ensureFolder = ensureAutoUploadFolder,
  listFolderFiles = listDriveFolderFiles,
  uploadFile = uploadFileToDriveFolder,
  ...options
} = {}) {
  return run(id, { ...options, fetchListing, fetchDate }, async context => {
    const { check, mutate, storeJob, complete, fail, classifyOne, signal, now, result } = context;
    const watcher = check();
    const jobs = context.jobs.filter(job => {
      if (!job.destinationId || !watcher.driveFolderId || job.destinationId === watcher.driveFolderId) return true;
      storeJob(job.id, { phase: 'review', errorCode: 'DESTINATION_CHANGED' });
      return false;
    });
    const baseline = jobs.find(job => job.bypassDate);
    const ready = [];
    for (const job of baseline ? [baseline] : jobs) {
      const classified = await classifyOne(job);
      if (classified) ready.push(classified);
    }
    if (!ready.length && !watcher.driveFolderId) return;

    let drive;
    let folder;
    let files;
    try {
      drive = getDrive();
      if (watcher.driveFolderId) {
        folder = { id: watcher.driveFolderId };
      } else {
        check();
        folder = await ensureFolder(drive, watcher.folderName, { beforeWrite: check });
        if (!folder?.id) throw new Error('The Drive destination returned no folder ID.');
        context.bindFolder(folder);
      }
      files = await listFolderFiles(drive, folder.id);
      mutate(current => { current.driveFileCount = countFolderFiles(files); });
    } catch (err) {
      if (err instanceof WatcherRunError || err.code === 'STORE_UNAVAILABLE') throw err;
      result.setupError = 'Could not prepare the Drive folder.';
      return;
    }

    const localJobs = Object.values(check().jobs);
    const receipts = new Map(localJobs.filter(job => job.phase === 'succeeded' && job.fileId && job.destinationId === folder.id).map(job => [job.fileId, job]));
    const managed = folderFiles(files).flatMap(file => {
      const receipt = receipts.get(file.id);
      return receipt ? [{ id: file.id, rank: receipt.rank }] : [];
    });
    const present = new Set(managed.map(file => receipts.get(file.id).videoId));
    const candidates = ready.filter(job => {
      if (!present.has(job.videoId)) return true;
      storeJob(job.id, { phase: 'excluded', errorCode: 'ALREADY_DELIVERED' });
      result.skippedExisting++;
      return false;
    });
    const plan = planDriveSelection(candidates, managed, watcher.keepFiles);
    for (const job of plan.superseded) storeJob(job.id, { phase: 'superseded', errorCode: 'NEWER_FILES_RETAINED' });
    result.skippedBacklog = plan.superseded.length;
    if (!plan.candidates.length) return;

    const settings = loadSettings();
    const cookiesPath = settings.cookiesPath && existsSync(settings.cookiesPath) ? filterCookies(settings.cookiesPath) : null;
    const scratch = join(TMP_DIR, 'gdrive-auto');
    mkdirSync(scratch, { recursive: true });
    for (const job of plan.candidates) {
      const current = check();
      const directory = mkdtempSync(join(scratch, `${job.videoId}-`));
      let dispatched = false;
      let keepFile = false;
      try {
        storeJob(job.id, { phase: 'downloading', destinationId: folder.id, configVersion: current.configVersion });
        const meta = await downloadVideo(job.url, {
          format: current.format, quality: current.quality, audioLanguage: current.audioLanguage,
          cookiesPath, abortSignal: signal, outputDir: directory,
        });
        const name = buildRemoteFileName(job.videoId, meta.filePath);
        const size = statSync(meta.filePath).size;
        storeJob(job.id, { phase: 'uploading', fileName: name, fileSize: size });
        check();
        dispatched = true;
        const file = await uploadFile(drive, meta.filePath, folder.id, name, null, signal, { beforeWrite: check });
        if (!file?.id) throw new Error('Drive did not return a file ID.');
        complete(job, { fileId: file.id, fileName: name, title: meta.title, size });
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
          storeJob(job.id, { phase: dispatched ? 'review' : 'pending', errorCode: dispatched ? 'DESTINATION_CHANGED' : null }, { receipt: true });
          throw err;
        }
        const quotaRejected = err.message === 'GOOGLE_DRIVE_QUOTA_EXCEEDED';
        fail(job, err, dispatched && !quotaRejected
          ? { phase: 'review', errorCode: 'DRIVE_UPLOAD_UNKNOWN' }
          : { phase: 'retry_wait', nextAttemptAt: now() + 60_000,
            errorCode: quotaRejected ? 'DRIVE_QUOTA_EXCEEDED' : 'DOWNLOAD_FAILED' });
        if (quotaRejected) break;
      } finally {
        if (!keepFile) {
          try { rmSync(directory, { recursive: true, force: true }); } catch { /* Retain upload outcome. */ }
        }
      }
    }
  });
}

const ticker = createWatcherTicker('GDrive Auto', watchers, runWatcherCheck);
export const startGdriveWatcherScheduler = ticker.start;
export const stopGdriveWatcherScheduler = ticker.stop;
