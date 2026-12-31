import { WatcherRunError } from './runner.js';
import { validMediaUrl } from '../bastyon/media.js';
import { redactTransportText } from '../transport-text.js';

const delays = [1, 5, 15, 60, 240].map(minutes => minutes * 60_000);
const transient = new Set(['DOWNLOAD_FAILED', 'YTDLP_THROTTLED', 'FUNDING_UNAVAILABLE', 'DRIVE_QUOTA_EXCEEDED', 'MEDIA_UNAVAILABLE']);
const repairable = new Set(['PAYLOAD_TOO_LARGE', 'INVALID_POST_TEXT', 'INSUFFICIENT_FUNDS', 'PREPARATION_FAILED',
  'SIGNING_FAILED', 'TRIM_UNAVAILABLE', 'NORMALIZE_UNAVAILABLE', 'ACCOUNT_UNAVAILABLE', 'COOKIES_UNAVAILABLE', 'COOKIES_WAIT', 'COOKIE_EXPIRED']);
export const jobVersion = job => job.version ?? 1;
const txidPattern = /^[a-f0-9]{64}$/;

export function classifyDownloadFailure(error, signal) {
  if (signal?.aborted || error.code === 'ABORT_ERR') return 'PUBLISH_CANCELLED';
  if (['COOKIES_WAIT', 'COOKIES_UNAVAILABLE', 'COOKIE_EXPIRED', 'YTDLP_THROTTLED'].includes(error.code)) return error.code;
  if (['DOWNLOAD_FAILED', 'YTDLP_NETWORK'].includes(error.code) || /timeout|timed out|connection reset|temporar|http error 5[0-9]{2}|network is unreachable/i.test(error.message)) {
    return 'DOWNLOAD_FAILED';
  }
  return 'DOWNLOAD_REVIEW';
}

export function retryTransition(job, errorCode, resumePhase, {
  now = Date.now(), random = Math.random, serverDelayMs = 0,
} = {}) {
  const attempt = job.attempt || 0;
  const base = { errorCode, resumePhase, quotaReserved: false, attempt, nextAttemptAt: null };
  if (errorCode === 'COOKIES_WAIT') return { ...base, phase: 'retry_wait', nextAttemptAt: now + (serverDelayMs || 30 * 60_000) };
  if (['VAULT_LOCKED', 'PUBLISH_BUSY'].includes(errorCode)) return { ...base, phase: resumePhase };
  if (errorCode === 'PUBLISH_CANCELLED') return { ...base, phase: 'cancelled' };
  if (!transient.has(errorCode) || attempt >= delays.length) return { ...base, phase: 'failed' };
  const delay = delays[attempt] + Math.floor(delays[attempt] / 10 * random());
  return { ...base, phase: 'retry_wait', attempt: attempt + 1, nextAttemptAt: now + Math.max(delay, serverDelayMs) };
}

export function checkJobVersion(job, input) {
  if (!job) throw new WatcherRunError('JOB_NOT_FOUND', 'Delivery job not found.', 404);
  if (input?.version !== jobVersion(job)) {
    throw new WatcherRunError('JOB_CHANGED', 'The delivery changed. Refresh its status and review it again.');
  }
}

export function canRetry(job) {
  // A download failure is recorded before any upload is dispatched.
  if (job.phase === 'failed' && job.errorCode === 'DOWNLOAD_REVIEW' && job.resumePhase === 'pending') {
    return !job.reviewFrom && !job.fileId && !job.mediaUrl && !job.txid && !job.expectedTxid;
  }
  return (job.phase === 'succeeded' && job.cleanupPending) ||
    (['failed', 'retry_wait', 'media_ready', 'staged'].includes(job.phase) &&
      !job.expectedTxid && !job.reviewFrom && (transient.has(job.errorCode) || repairable.has(job.errorCode)));
}

export function retryJob(job) {
  if (!canRetry(job) || job.phase === 'succeeded') {
    throw new WatcherRunError('RETRY_UNSAFE', 'This delivery cannot be restarted from its current phase.');
  }
  return { phase: job.mediaUrl ? 'media_ready' : job.resumePhase || (job.draftId ? 'staged' : 'pending'),
    errorCode: null, attempt: 0, nextAttemptAt: null, quotaReserved: false };
}

export function resolution(job, input, kind, now = Date.now()) {
  if (job.phase !== 'review') throw new WatcherRunError('RESOLUTION_UNAVAILABLE', 'This delivery is not awaiting reconciliation.');
  const evidence = typeof input.evidence === 'string' ? redactTransportText(input.evidence.trim()) : '';
  if (!evidence || evidence.length > 500) {
    throw new WatcherRunError('EVIDENCE_REQUIRED', 'Provide an evidence reference of up to 500 characters.', 400);
  }
  const audit = { action: input.action, evidence, at: now };
  if (input.action === 'abandon') return {
    phase: 'cancelled', resolution: audit, errorCode: 'ABANDONED', nextAttemptAt: null,
    quotaReserved: Boolean(job.quotaReserved), reservationAt: job.broadcastStartedAt || now,
  };
  if (input.action === 'media' && kind === 'bastyon' && !job.expectedTxid &&
      ['uploading', 'legacy'].includes(job.reviewFrom) && validMediaUrl(input.mediaUrl)) {
    return { phase: 'media_ready', mediaUrl: input.mediaUrl, reviewFrom: null, resolution: audit,
      errorCode: null, quotaReserved: false, nextAttemptAt: null };
  }
  if (input.action === 'confirm' && kind === 'drive' && typeof input.fileId === 'string' && /^[\w-]+$/.test(input.fileId)) {
    return { phase: 'succeeded', fileId: input.fileId, resolution: audit };
  }
  const txid = typeof input.txid === 'string' ? input.txid.toLowerCase() : '';
  if (input.action === 'confirm' && kind === 'bastyon' && txidPattern.test(txid) &&
      (!job.expectedTxid || txid === job.expectedTxid.toLowerCase())) {
    return { phase: 'succeeded', txid, resolution: audit };
  }
  throw new WatcherRunError('RECEIPT_MISMATCH', 'Provide the confirmed receipt for this delivery.');
}

export function jobSummary(job) {
  const { id, phase, videoId, title, draftId, mediaUrl, expectedTxid, txid, fileId, attempt, nextAttemptAt,
    errorCode, updatedAt, cleanupPending, reviewFrom, resolution: audit } = job;
  return { id, version: jobVersion(job), phase, videoId, title, draftId, mediaUrl, expectedTxid, txid, fileId,
    attempt, nextAttemptAt, errorCode, updatedAt, cleanupPending, reviewFrom, resolution: audit, canRetry: canRetry(job) };
}
