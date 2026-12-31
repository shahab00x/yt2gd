import { work } from '../deployment/drain.js';
import { redactTransportText } from '../transport-text.js';
import { normalizeSourceUrl } from './listing.js';
import { planDiscovery } from './discovery.js';
import { assignDiscoveryRanks, classifyDelivery, validUploadDay } from './ordering.js';
import { completeWatcherJob, transitionJob } from './repository.js';

export class WatcherRunError extends Error {
  constructor(code, message, statusCode = 409) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

export const workersPaused = () => process.env.ASTRA_WORKERS_PAUSED === '1';
const stale = () => new WatcherRunError('WATCHER_STALE', 'Watcher configuration changed while the check was running.');
const inactivePhase = new Set(['succeeded', 'cancelled', 'excluded', 'superseded', 'failed', 'review']);

export function createWatcherRunner(watchers, kind) {
  const active = new Set();
  const destination = watcher => kind === 'drive' ? watcher.driveFolderId || null : watcher.accountId || null;

  async function run(id, {
    reason = 'manual', allowDisabled = false, expectedConfigVersion, confirm, now = Date.now,
    fetchListing, fetchDate,
  }, deliver) {
    if (workersPaused()) {
      if (reason === 'schedule') return { skipped: true, reason: 'workers_paused' };
      throw new WatcherRunError('WORKERS_PAUSED', 'Watcher delivery is paused on this server.', 503);
    }
    if (active.has(id)) throw new WatcherRunError('WATCHER_BUSY', 'A check is already running for this watcher.');
    const initial = watchers.getWatcher(id);
    if (!initial) throw new WatcherRunError('WATCHER_NOT_FOUND', 'Watcher not found.', 404);
    if (expectedConfigVersion !== undefined && initial.configVersion !== expectedConfigVersion) throw stale();
    if (!initial.enabled && reason === 'schedule') return { skipped: true, reason: 'disabled' };
    if (!initial.enabled && !allowDisabled) {
      throw new WatcherRunError('WATCHER_DISABLED', 'Confirm that you want to check this disabled watcher.');
    }
    const leave = work.enter();
    if (!leave) throw new WatcherRunError('DEPLOYMENT_PAUSED', 'Watcher checks are paused during deployment.', 503);
    active.add(id);
    const controller = new AbortController();
    const expected = { destination: destination(initial) };
    const original = (watcher) => watcher && !watcher.deletedAt && !workersPaused() &&
      watcher.configVersion === initial.configVersion && watcher.sourceRevision === initial.sourceRevision &&
      destination(watcher) === expected.destination && (watcher.enabled || allowDisabled);

    function check() {
      const watcher = watchers.getWatcher(id);
      if (!original(watcher)) {
        controller.abort();
        throw stale();
      }
      return watcher;
    }

    function mutate(change) {
      let accepted = false;
      const watcher = watchers.mutateWatcher(id, current => {
        if (!original(current)) return false;
        accepted = true;
        return change(current);
      });
      if (!accepted) {
        controller.abort();
        throw stale();
      }
      return watcher;
    }

    const result = {
      checked: 0, new: 0, uploaded: [], failed: [], skippedExisting: 0, skippedByDate: 0,
      skippedBacklog: 0, skippedOverLimit: 0, dateSkipped: 0, pruned: 0, warnings: [],
    };

    function storeJob(jobId, patch, { receipt = false } = {}) {
      const update = watcher => {
        const job = watcher.jobs[jobId];
        if (!job || (job.phase === 'cancelled' && ['pending', 'staged'].includes(patch.phase))) return false;
        transitionJob(job, patch, now());
      };
      return receipt ? watchers.mutateWatcher(id, update) : mutate(update);
    }

    function bindFolder(folder) {
      mutate(watcher => {
        watcher.driveFolderId = folder.id;
        watcher.driveFolderName = folder.name || '';
        watcher.driveFolderParentId = folder.parentId || watcher.driveFolderParentId || '';
        watcher.destinationIntent = null;
        watcher.driveFolderUrl = folder.webViewLink || `https://drive.google.com/drive/folders/${folder.id}`;
        for (const job of Object.values(watcher.jobs)) {
          if (!job.destinationId && job.sourceRevision === initial.sourceRevision && !inactivePhase.has(job.phase)) {
            job.destinationId = folder.id;
          }
        }
      });
      expected.destination = folder.id;
    }

    async function classifyOne(job) {
      let watcher = check();
      let eligibility = classifyDelivery(watcher, [watcher.jobs[job.id]], { now: now(), kind });
      if (eligibility.lookups.length) {
        let date;
        let profileId = job.profileId;
        let failure;
        try {
          date = await fetchDate(job.url, {
            abortSignal: controller.signal, cookiePolicy: { ids: watcher.cookieProfileIds, preferred: job.profileId },
            onProfile: id => { profileId = id; },
          });
        } catch (err) {
          if (err.code === 'STORE_UNAVAILABLE') throw err;
          failure = err;
        }
        watcher = check();
        if (!validUploadDay(date)) {
          const wait = Math.max((watcher.checkIntervalMinutes || 15) * 60_000, failure?.retryAfterMs || 0);
          if (['YTDLP_THROTTLED', 'COOKIES_WAIT'].includes(failure?.code)) result.youtubePaused = true;
          const blocked = failure?.code === 'COOKIES_UNAVAILABLE';
          const errorCode = /^(?:YTDLP_[A-Z_]+|COOKIES_WAIT|COOKIES_UNAVAILABLE|COOKIE_EXPIRED)$/.test(failure?.code)
            ? failure.code : 'UNKNOWN_DATE';
          storeJob(job.id, { profileId, phase: blocked ? 'failed' : 'retry_wait',
            nextAttemptAt: blocked ? null : now() + wait, errorCode, resumePhase: 'pending' });
          return null;
        }
        watcher = mutate(current => {
          current.dateCache ??= {};
          current.dateCache[job.videoId] = date;
          Object.assign(current.jobs[job.id], { uploadDate: date, profileId, updatedAt: now() });
        });
        eligibility = classifyDelivery(watcher, [watcher.jobs[job.id]], { now: now(), kind });
      }
      if (eligibility.excluded.length) {
        result.dateSkipped++;
        result.skippedByDate++;
        storeJob(job.id, { phase: 'excluded', errorCode: 'BEFORE_SOURCE_START' });
      }
      if (eligibility.waitingForQuota.length) result.skippedOverLimit++;
      return eligibility.ready[0] ?? null;
    }

    function complete(job, log) {
      watchers.mutateWatcher(id, watcher => {
        const current = watcher.jobs[job.id];
        if (!current) return false;
        const { cleanupPending, cleanupPaths, ...history } = log;
        if (!completeWatcherJob(watcher, current, { ...history, videoId: current.videoId, at: now() })) return false;
        if (cleanupPending !== undefined) Object.assign(current, { cleanupPending, cleanupPaths });
        return true;
      });
      const { cleanupPaths, cleanupPending, ...receipt } = log;
      result.uploaded.push({ videoId: job.videoId, ...receipt });
    }

    function fail(job, error, fields) {
      const message = redactTransportText(error?.message || 'Delivery failed.').slice(0, 500);
      watchers.mutateWatcher(id, watcher => {
        const current = watcher.jobs[job.id];
        if (!current || current.phase === 'succeeded') return false;
        transitionJob(current, fields, now());
        watcher.recentErrors.unshift({ videoId: job.videoId, error: message, at: now() });
      });
      result.failed.push({ videoId: job.videoId, title: job.title, error: message });
    }

    try {
      let decision;
      try {
        const listing = await fetchListing(normalizeSourceUrl(initial.type, initial.sourceUrl), {
          abortSignal: controller.signal, cookiePolicy: { ids: initial.cookieProfileIds },
        });
        decision = planDiscovery(check(), listing, { now: now(), profileId: listing.profileId ?? null, profileVersion: listing.profileVersion ?? null, confirm });
      } catch (err) {
        if (err instanceof WatcherRunError || err.code === 'STORE_UNAVAILABLE') throw err;
        const message = redactTransportText(err.message || 'Could not read the source listing.');
        mutate(watcher => { watcher.lastStatus = 'error'; watcher.lastError = message; watcher.lastCheckAt = now(); });
        result.failed.push({ error: message });
        return result;
      }
      result.checked = decision.listing.listingIds.length;
      if (decision.status === 'review') {
        const message = 'Review the proposed source listing before delivery.';
        mutate(watcher => {
          watcher.pendingReview = decision.review;
          if (!watcher.seeded) watcher.baselineStatus = 'review';
          watcher.lastStatus = 'review';
          watcher.lastError = message;
          watcher.lastCheckAt = now();
        });
        result.abortedUnstable = true;
        result.review = decision.review;
        result.warnings.push(message);
        return result;
      }
      const ranked = assignDiscoveryRanks(check(), decision, now());
      const accepted = mutate(watcher => {
        Object.assign(watcher, decision.fields, {
          seenVideoIds: decision.seenVideoIds, nextRank: ranked.nextRank, lastCheckAt: now(),
        });
        for (const job of ranked.jobs) watcher.jobs[job.id] = job;
      });
      result.new = ranked.jobs.length;
      if (!initial.seeded) {
        result.seeded = !decision.latest;
        result.discovered = result.checked;
      }
      const jobs = Object.values(accepted.jobs).filter(job =>
        job.sourceRevision === accepted.sourceRevision && !inactivePhase.has(job.phase),
      );
      if (!result.seeded || jobs.length) {
        await deliver({
          check, mutate, storeJob, bindFolder, complete, fail, classifyOne,
          signal: controller.signal, now, result, jobs,
        });
      }

      mutate(watcher => {
        const waiting = Object.values(watcher.jobs).find(job =>
          job.sourceRevision === watcher.sourceRevision && ['retry_wait', 'failed'].includes(job.phase) &&
          !job.bypassDate && watcher.type === 'channel' && !job.uploadDate && !watcher.dateCache?.[job.videoId] &&
          job.resumePhase === 'pending');
        if (waiting) {
          const action = waiting.phase === 'failed' ? 'Check Settings and retry in Delivery jobs.' : 'Will retry automatically.';
          result.warnings.unshift(`YouTube publication date unavailable (${waiting.errorCode}). ${action}`);
        }
        const hasErrors = result.failed.length || waiting;
        watcher.lastStatus = result.reason === 'vault_locked' ? 'skipped_locked'
          : result.setupError || (hasErrors && !result.uploaded.length) ? 'error'
            : hasErrors ? 'mixed' : 'ok';
        watcher.lastError = result.setupError || result.warnings[0] ||
          (result.failed.length ? `${result.failed.length} delivery operation(s) need attention.` : '');
      });
      return result;
    } catch (err) {
      if (err?.code === 'WATCHER_STALE') return { ...result, skipped: true, reason: 'stale' };
      throw err;
    } finally {
      active.delete(id);
      leave();
    }
  }
  run.withLock = async (id, action) => {
    if (active.has(id)) throw new WatcherRunError('WATCHER_BUSY', 'A check is already running for this watcher.');
    active.add(id);
    try { return await action(); } finally { active.delete(id); }
  };
  return run;
}

export function createWatcherTicker(label, watchers, runWatcherCheck) {
  let ticker;
  let running = false;
  async function tick() {
    if (running || work.paused || workersPaused()) return;
    running = true;
    try {
      for (const watcher of watchers.listWatchers({ summaries: false })) {
        if (work.paused || workersPaused()) break;
        if (!watchers.isDue(watcher)) continue;
        try {
          await runWatcherCheck(watcher.id, { reason: 'schedule' });
        } catch (err) {
          if (!['WATCHER_BUSY', 'WATCHER_NOT_FOUND', 'DEPLOYMENT_PAUSED'].includes(err.code)) {
            console.error(`[${label}] Watcher check failed:`, redactTransportText(err.message));
          }
        }
      }
    } catch (err) {
      console.error(`[${label}] Scheduler tick failed:`, redactTransportText(err.message));
    } finally {
      running = false;
    }
  }
  return {
    start({ intervalMs = 60_000 } = {}) {
      if (!ticker) {
        ticker = setInterval(tick, intervalMs);
        void tick();
      }
      return ticker;
    },
    stop() {
      clearInterval(ticker);
      ticker = undefined;
    },
  };
}
