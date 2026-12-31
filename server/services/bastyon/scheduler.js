import { existsSync, statSync } from 'node:fs';
import { downloadWithMetadata } from '../downloader.js';
import { createWatcherRunner, createWatcherTicker, WatcherRunError } from '../watchers/runner.js';
import * as vault from './vault.js';
import * as accounts from './accounts.js';
import * as drafts from './drafts.js';
import * as watchers from './watchers.js';
import { fetchSourceListing, fetchUploadDate } from './monitor.js';
import { publishDraftById } from './publisher.js';
import { composePost } from './composition.js';
import { classifyDelivery, compareBastyonJobs, quotaWindowMs } from '../watchers/ordering.js';
import { retryTransition, classifyDownloadFailure } from '../watchers/recovery.js';

const run = createWatcherRunner(watchers, 'bastyon');
export const withBastyonWatcherLock = run.withLock;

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
    drafts.listDrafts();
    const account = getAccount(check().accountId);
    if (!account) {
      result.setupError = 'The selected Bastyon account is unavailable.';
      return;
    }

    const candidates = [];
    for (const job of context.jobs) {
      if (job.destinationId !== account.id) {
        storeJob(job.id, { phase: 'review', errorCode: 'DESTINATION_CHANGED' });
      } else {
        candidates.push(job);
      }
    }
    // Select once before any per-video request. A failed lookup or download
    // must not cause the scheduler to walk the rest of the listing.
    const plan = classifyDelivery(check(), candidates, { now: now() });
    result.skippedOverLimit += plan.waitingForQuota.length;
    for (const job of plan.excluded) await classifyOne(job);
    const selected = [...plan.ready, ...plan.lookups];
    for (const job of selected.sort(compareBastyonJobs)) {
      const current = check();
      if (!isUnlocked()) {
        result.skipped = true;
        result.reason = 'vault_locked';
        break;
      }
      const at = now();
      if (!(job.candidateAt > at - quotaWindowMs(current))) {
        storeJob(job.id, { candidateAt: at });
      }
      const ready = await classifyOne(job);
      if (result.youtubePaused) break;
      if (!ready) continue;
      const next = check();
      if (!getAccount(next.accountId)) throw new WatcherRunError('WATCHER_STALE', 'The destination account changed during the check.');
      let draft = job.draftId && drafts.getDraft(job.draftId);
      let publishing = false;
      try {
        if (ready.mediaUrl && !draft) {
          fail(job, new Error('The saved media has no linked draft.'), { phase: 'review', errorCode: 'DRAFT_MISSING' });
          continue;
        }
        if (!ready.mediaUrl && (!draft || !draft.filePath || !existsSync(draft.filePath))) {
          draft ||= drafts.createDraft({
            sourceUrl: job.url, accountId: next.accountId, accountName: account.name || next.accountName,
            status: 'downloading', watcherId: id, jobId: job.id,
          });
          storeJob(job.id, { phase: 'downloading', draftId: draft.id, configVersion: current.configVersion });
          const meta = await downloadVideo(job.url, {
            format: next.format, quality: next.quality, audioLanguage: next.audioLanguage, cookiePolicy: { ids: next.cookieProfileIds, preferred: ready.profileId },
            onProfile: profileId => storeJob(job.id, { profileId }), abortSignal: signal,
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
        check();
        publishing = true;
        const read = () => watchers.getDeliveryJob(id, job.id);
        const committed = log => complete(job, { draftId: draft.id, title: draft.title, ...log });
        const { txid } = await publishVideo(draft.id, {
          abortSignal: signal, watcherJobId: job.id, beforeWrite: check,
          checkpoint: {
            read,
            save: patch => storeJob(job.id, patch, { receipt: true }),
            complete: (receipt, { cleanupPending, cleanupPaths }) => committed({ cleanupPending, cleanupPaths, txid: receipt }),
          },
        });
        if (!txid) throw new Error('The publisher did not return a receipt.');
        if (read()?.phase !== 'succeeded') committed({ txid });
      } catch (error) {
        if (error.code === 'STORE_UNAVAILABLE') throw error;
        const saved = watchers.getDeliveryJob(id, job.id);
        if (saved?.phase === 'succeeded') continue;
        if (error instanceof vault.VaultLockedError || error.code === 'PUBLISH_BUSY') continue;
        if (error.code === 'WATCHER_STALE') {
          if (saved?.phase === 'downloading' && draft?.filePath) {
            storeJob(job.id, { phase: 'staged' }, { receipt: true });
          }
          throw error;
        }
        if (publishing && ['uploading', 'broadcasting', 'review', 'cancelled'].includes(saved?.phase)) {
          fail(job, error, { errorCode: saved.errorCode || error.code || 'PUBLICATION_UNKNOWN' });
          continue;
        }
        if (['INVALID_POST_TEXT', 'PAYLOAD_TOO_LARGE'].includes(error.code) && draft?.filePath) {
          drafts.updateDraft(draft.id, { status: 'failed', error: error.message });
        }
        const code = publishing || error.code === 'INVALID_POST_TEXT'
          ? error.code || 'PUBLICATION_FAILED' : classifyDownloadFailure(error, signal);
        const patch = retryTransition(saved || job, code, saved?.mediaUrl ? 'media_ready' : publishing ? 'staged' : 'pending', {
          now: now(), serverDelayMs: error.retryAfterMs || 0,
        });
        if (!publishing && code !== 'INVALID_POST_TEXT' && draft?.status === 'downloading') {
          drafts.deleteDraft(draft.id);
          draft = null;
        }
        fail(job, error, { ...patch, draftId: draft?.id ?? null });
        if (!publishing && ['YTDLP_THROTTLED', 'COOKIES_WAIT'].includes(code)) break;
      }
    }
  });
}

const ticker = createWatcherTicker('Bastyon Auto', watchers, runWatcherCheck);
export const startWatcherScheduler = ticker.start;
export const stopWatcherScheduler = ticker.stop;
