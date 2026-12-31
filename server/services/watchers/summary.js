import { redactTransportText } from '../transport-text.js';

const pending = new Set(['pending', 'ready', 'downloading', 'staged', 'uploading', 'media_ready', 'broadcasting', 'retry_wait']);

export function watcherStateSummary(watcher) {
  const jobs = Object.values(watcher.jobs || {});
  const active = jobs.filter(job => job.sourceRevision === watcher.sourceRevision && pending.has(job.phase));
  const nextAttemptAt = active.reduce((earliest, { nextAttemptAt }) =>
    Number.isFinite(nextAttemptAt) && nextAttemptAt > 0 &&
      (earliest === null || nextAttemptAt < earliest) ? nextAttemptAt : earliest, null,
  );
  return {
    cookieProfileIds: watcher.cookieProfileIds ?? null,
    acceptedProfileId: watcher.acceptedProfileId ?? null,
    baselineStatus: watcher.pendingReview ? 'review' : watcher.baselineStatus || (watcher.seeded ? 'ready' : 'awaiting'),
    baselineAt: watcher.baselineAt ?? null,
    lastSuccessAt: watcher.lastSuccessAt ?? null,
    pendingCount: active.length,
    retryCount: active.filter(job => job.phase === 'retry_wait').length,
    failedCount: jobs.filter(job => job.sourceRevision === watcher.sourceRevision && job.phase === 'failed').length,
    reviewCount: jobs.filter(job => job.phase === 'review').length + Number(Boolean(watcher.pendingReview)),
    nextAttemptAt,
    lastError: redactTransportText(watcher.lastError).slice(0, 500),
  };
}
