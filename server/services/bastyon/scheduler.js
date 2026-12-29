import { existsSync, statSync } from 'node:fs';
import { loadSettings } from '../settings.js';
import { filterCookies, downloadWithMetadata } from '../downloader.js';
import { createWatcherRunner, createWatcherTicker, WatcherRunError } from '../watchers/runner.js';
import * as vault from './vault.js';
import * as accounts from './accounts.js';
import * as drafts from './drafts.js';
import * as watchers from './watchers.js';
import { fetchSourceListing, fetchUploadDate } from './monitor.js';
import { publishDraftById } from './publisher.js';
import { composePost } from './composition.js';

const run = createWatcherRunner(watchers, 'bastyon');

export function runWatcherCheck(id, {
  fetchListing = fetchSourceListing,
  fetchDate = fetchUploadDate,
  downloadVideo = downloadWithMetadata,
  publishVideo = publishDraftById,
  isUnlocked = vault.isUnlocked,
  getAccount = accounts.getAccountById,
  ...options
} = {}) {
  return run(id, { ...options, fetchListing, fetchDate }, async context => {
    const { check, storeJob, classifyOne, complete, fail, signal, now, result } = context;
    if (!context.jobs.length) return;
    if (!isUnlocked()) {
      result.skipped = true;
      result.reason = 'vault_locked';
      return;
    }
    const settings = loadSettings();
    drafts.listDrafts();
    const account = getAccount(check().accountId);
    if (!account) {
      result.setupError = 'The selected Bastyon account is unavailable.';
      return;
    }
    const cookiesPath = settings.cookiesPath && existsSync(settings.cookiesPath) ? filterCookies(settings.cookiesPath) : null;

    for (const job of [...context.jobs].sort((a, b) => a.rank - b.rank)) {
      const current = check();
      if (job.destinationId !== account.id) {
        storeJob(job.id, { phase: 'review', errorCode: 'DESTINATION_CHANGED' });
        continue;
      }
      if (!isUnlocked()) {
        result.skipped = true;
        result.reason = 'vault_locked';
        break;
      }
      const ready = await classifyOne(job);
      if (!ready) continue;
      const next = check();
      if (!getAccount(next.accountId)) throw new WatcherRunError('WATCHER_STALE', 'The destination account changed during the check.');
      let draft = job.draftId && drafts.getDraft(job.draftId);
      let dispatched = false;
      try {
        if (!draft || !draft.filePath || !existsSync(draft.filePath)) {
          draft ||= drafts.createDraft({
            sourceUrl: job.url, accountId: next.accountId, accountName: account.name || next.accountName,
            status: 'downloading', watcherId: id, jobId: job.id,
          });
          storeJob(job.id, { phase: 'downloading', draftId: draft.id, configVersion: current.configVersion });
          const meta = await downloadVideo(job.url, {
            format: next.format, quality: next.quality, audioLanguage: next.audioLanguage, cookiesPath, abortSignal: signal,
            outputDir: drafts.draftStagingDir(draft.id),
          });
          const fileSize = existsSync(meta.filePath) ? statSync(meta.filePath).size : 0;
          let fields = {};
          if (draft.status === 'downloading') {
            const sourceMetadata = {
              videoId: meta.videoId ?? job.videoId, originalUrl: meta.videoUrl ?? meta.originalUrl ?? job.url,
              title: meta.title || '', description: meta.description || '', tags: meta.tags || [],
            };
            draft = drafts.updateDraft(draft.id, { filePath: meta.filePath, fileSize, sourceMetadata });
            const post = composePost(next, sourceMetadata);
            fields = { title: sourceMetadata.title.trim(), description: post.message, tags: post.tags };
          }
          draft = drafts.updateDraft(draft.id, {
            ...fields, status: 'draft', filePath: meta.filePath, fileSize, thumbnailUrl: meta.thumbnail, error: '',
          });
          storeJob(job.id, { phase: 'staged', draftId: draft.id, nextAttemptAt: null });
        }
        if (!isUnlocked()) continue;
        storeJob(job.id, { phase: 'uploading', quotaReserved: true });
        check();
        dispatched = true;
        const { txid } = await publishVideo(draft.id, {
          abortSignal: signal, watcherJobId: job.id, beforeWrite: check,
        });
        if (!txid) throw new Error('The publisher did not return a receipt.');
        complete(job, { draftId: draft.id, txid, title: draft.title });
      } catch (error) {
        if (error instanceof vault.VaultLockedError) {
          storeJob(job.id, { phase: 'staged', quotaReserved: false }, { receipt: true });
          continue;
        }
        if (error.code === 'WATCHER_STALE') {
          storeJob(job.id, { phase: dispatched ? 'review' : draft?.filePath ? 'staged' : 'pending',
            quotaReserved: dispatched, errorCode: dispatched ? 'DESTINATION_CHANGED' : null }, { receipt: true });
          throw error;
        }
        if (error.code === 'STORE_UNAVAILABLE') throw error;
        if (['INVALID_POST_TEXT', 'PAYLOAD_TOO_LARGE'].includes(error.code) && draft?.filePath) {
          drafts.updateDraft(draft.id, { status: 'failed', error: error.message });
          fail(job, error, { phase: 'review', errorCode: error.code, quotaReserved: false, draftId: draft.id });
          continue;
        }
        if (!dispatched && draft?.status === 'downloading') drafts.deleteDraft(draft.id);
        fail(job, error, dispatched
          ? { phase: 'review', errorCode: 'PUBLICATION_UNKNOWN' }
          : { phase: 'retry_wait', nextAttemptAt: now() + 60_000, draftId: draft?.status === 'downloading' ? null : draft?.id, errorCode: 'DOWNLOAD_FAILED' });
      }
    }
  });
}

const ticker = createWatcherTicker('Bastyon Auto', watchers, runWatcherCheck);
export const startWatcherScheduler = ticker.start;
export const stopWatcherScheduler = ticker.stop;
