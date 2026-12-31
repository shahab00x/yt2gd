import { findWatcherJob, newWatcherJob } from './repository.js';

const HOUR = 60 * 60 * 1000;
const deliverable = new Set(['pending', 'ready', 'retry_wait', 'staged', 'media_ready']);

export function quotaWindowMs(watcher) {
  const hours = Number(watcher?.limitWindowHours ?? 24);
  return (Number.isInteger(hours) ? Math.min(Math.max(hours, 1), 168) : 24) * HOUR;
}

export function quotaStatus(watcher, now = Date.now()) {
  const window = quotaWindowMs(watcher);
  const successful = (watcher.quotaEvents ?? watcher.uploadLog ?? [])
    .filter(event => event?.at > now - window);
  const reservations = Object.values(watcher.jobs || {}).filter(job => job.quotaReserved && job.phase !== 'succeeded' &&
    (job.phase !== 'cancelled' || (job.reservationAt ?? job.updatedAt) > now - window));
  const reserved = reservations.length;
  const limit = Math.max(0, watcher.dailyLimit || 0);
  // A failed or inconclusive attempt still used YouTube capacity. Keep its
  // slot for this video until expiry, even across scheduler ticks and restarts.
  const attempted = Object.values(watcher.jobs || {}).filter(job =>
    job.phase !== 'succeeded' && !job.quotaReserved && job.candidateAt > now - window);
  const deliverySlots = Math.max(0, limit - successful.length - reserved);
  const used = successful.length + reserved + attempted.length;
  const remaining = Math.max(0, limit - used);
  let nextQuotaAt = null;
  if (!remaining && limit > 0) {
    const expiring = [...successful.map(event => event.at), ...attempted.map(job => job.candidateAt), ...reservations
      .filter(job => job.phase === 'cancelled').map(job => job.reservationAt ?? job.updatedAt)].sort((a, b) => a - b);
    const needed = used - limit;
    if (expiring[needed] !== undefined) nextQuotaAt = expiring[needed] + window;
  }
  return {
    successful: successful.length, reserved, remaining, nextQuotaAt, deliverySlots,
    blockedReason: remaining ? null : nextQuotaAt ? 'quota_window' : reserved > 0 ? 'quota_reserved' : 'quota_disabled',
  };
}

function oldestFirst(watcher, entries) {
  const reversed = [...entries].reverse();
  if (watcher.type === 'playlist') {
    return watcher.playlistAddAt === 'start' ? reversed : [...entries];
  }
  if (!entries.every(entry => Number.isFinite(entry.timestamp))) return reversed;
  // Prefer the listing's order for equal timestamps. Channel listings are newest first.
  return reversed.sort((a, b) => a.timestamp - b.timestamp);
}

export function assignDiscoveryRanks(watcher, discovery, now = Date.now()) {
  const state = { ...watcher };
  if (discovery.status !== 'accepted') return { jobs: [], nextRank: state.nextRank };
  const ordered = oldestFirst(watcher, discovery.candidates);
  const selected = discovery.latest ? ordered.slice(-1) : ordered;
  const jobs = [];
  for (const entry of selected) {
    if (findWatcherJob(watcher, entry.videoId)) continue;
    jobs.push(newWatcherJob(state, entry.videoId, {
      url: entry.url, title: entry.title, bypassDate: discovery.latest, updatedAt: now,
    }));
  }
  return { jobs, nextRank: state.nextRank };
}

export function localDay(time) {
  const date = new Date(time);
  return `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
}

export function validUploadDay(value) {
  if (typeof value !== 'string' || !/^\d{8}$/.test(value)) return false;
  const month = value.slice(4, 6);
  const day = value.slice(6);
  const iso = `${value.slice(0, 4)}-${month}-${day}`;
  const time = Date.parse(iso);
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(iso);
}

// Discovery alone leaves a video untouched. Older jobs may predate candidateAt.
function untouched(job) {
  return job.candidateAt == null && job.phase === 'pending' && !job.attempt &&
    !job.uploadDate && !job.draftId && !job.mediaUrl;
}

export function compareBastyonJobs(a, b) {
  return Number(untouched(b)) - Number(untouched(a)) || a.rank - b.rank;
}

export function classifyDelivery(watcher, jobs, {
  now = Date.now(), kind = 'bastyon', dates = watcher.dateCache || {},
} = {}) {
  const quota = kind === 'bastyon' ? quotaStatus(watcher, now) : null;
  let slots = quota?.remaining;
  let deliverySlots = quota?.deliverySlots;
  const cutoffTime = now - quotaWindowMs(watcher);
  const result = { ready: [], lookups: [], deferred: [], excluded: [], waitingForQuota: [], quota };
  const cutoff = localDay(watcher.revisionStartedAt ?? watcher.createdAt ?? now);
  const ordered = jobs.filter(job =>
    job.sourceRevision === watcher.sourceRevision && deliverable.has(job.phase),
  ).sort(kind === 'bastyon' ? compareBastyonJobs : (a, b) => a.rank - b.rank);
  for (const job of ordered) {
    if (job.nextAttemptAt > now) {
      result.deferred.push(job);
      continue;
    }
    const date = job.uploadDate ?? dates[job.videoId];
    const alreadySelected = job.candidateAt > cutoffTime;
    const needsDate = watcher.type === 'channel' && !job.bypassDate;
    if (needsDate && validUploadDay(date) && date < cutoff) {
      result.excluded.push({ ...job, uploadDate: date });
    } else if (quota && !job.quotaReserved && (!deliverySlots || (!slots && !alreadySelected))) {
      result.waitingForQuota.push(job);
    } else {
      // A date lookup and the ensuing download share one candidate slot.
      if (quota && !job.quotaReserved) {
        deliverySlots--;
        if (!alreadySelected) slots--;
      }
      if (needsDate && !validUploadDay(date)) {
        result.lookups.push(job);
      } else {
        result.ready.push({ ...job, uploadDate: validUploadDay(date) ? date : null });
      }
    }
  }
  return result;
}
