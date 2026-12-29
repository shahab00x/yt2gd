/** One publication path for standalone drafts and watcher jobs. */

import { work } from '../deployment/drain.js';
import { workersPaused } from '../watchers/runner.js';
import { StoreUnavailableError } from '../json-repository.js';
import { existsSync, writeFileSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import axios from 'axios';
import { Account } from './crypto.js';
import { serializePayload, PayloadError } from './payload.js';
import { buildDraftPayload } from './composition.js';
import { buildAndSignPostTransaction, selectUtxos, InsufficientFundsError } from './transaction.js';
import { DEFAULT_FEE, DUST_THRESHOLD } from './constants.js';
import { BastyonRpcClient, NodeConnectionError } from './rpc.js';
import { uploadVideo, validMediaUrl, MediaConnectionError } from './media.js';
import { trimVideo, isFfmpegAvailable } from './trim.js';
import { transcodeVideo, probeVideo, needsTranscode, isFfprobeAvailable } from './transcode.js';
import * as vault from './vault.js';
import * as accounts from './accounts.js';
import * as drafts from './drafts.js';
import { retryTransition } from '../watchers/recovery.js';

const publishingNow = new Set();
const publishingAccounts = new Set();
const txidPattern = /^[a-fA-F0-9]{64}$/;
const ambiguousPhases = new Set(['uploading', 'broadcasting']);

export class PublicationError extends Error {
  constructor(code, message, statusCode = 409) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

const defaults = {
  getAccount: accounts.getAccountById,
  unlockAccount: record => Account.fromWif(accounts.decryptAccountWif(record)),
  createRpc: () => new BastyonRpcClient(),
  sign: buildAndSignPostTransaction,
  upload: uploadVideo,
  unlink,
};

function manualCheckpoint(draftId) {
  function read() {
    const draft = drafts.getDraft(draftId);
    return draft.delivery || { phase: draft.status === 'publishing' ? 'review' : 'staged' };
  }
  function save(patch, draftFields) {
    const state = { ...read(), ...patch, updatedAt: Date.now() };
    drafts.updateDraft(draftId, { delivery: state, ...draftFields });
    return state;
  }
  return {
    read, save,
    complete: (txid, state) => save({ ...state, phase: 'succeeded', txid, errorCode: null },
      { status: 'published', txid, error: '', fileSize: 0 }),
  };
}

function validateText(draft, mediaUrl) {
  try {
    const payload = buildDraftPayload(draft, { url: mediaUrl });
    serializePayload(payload);
    return payload;
  } catch (error) {
    if (error instanceof PayloadError && !error.code) {
      throw new PublicationError('INVALID_POST_TEXT', 'Enter a post message or title.', 400);
    }
    throw error;
  }
}

function checkpointError(error, state, abortSignal) {
  if (state.phase === 'broadcasting') {
    return new PublicationError('BROADCAST_UNKNOWN', 'The network did not confirm the expected Bastyon transaction. Review the saved transaction ID.');
  }
  if (state.phase === 'uploading') {
    return new PublicationError('MEDIA_UNKNOWN', 'PeerTube did not confirm the upload. Review the job before sending again.');
  }
  if (abortSignal?.aborted) return new PublicationError('PUBLISH_CANCELLED', 'Publishing was cancelled.', 400);
  if (error instanceof InsufficientFundsError) return new PublicationError('INSUFFICIENT_FUNDS', 'The account needs confirmed funds to publish.', 400);
  if (error instanceof MediaConnectionError) return new PublicationError('MEDIA_UNAVAILABLE', 'PeerTube authentication is unavailable. Try again later.', 503);
  if (error instanceof NodeConnectionError) return new PublicationError('FUNDING_UNAVAILABLE', 'Could not load confirmed funds. Try again when the node is reachable.', 503);
  if (error instanceof vault.VaultLockedError || error.statusCode) return error;
  return new PublicationError('PREPARATION_FAILED', 'Signing or media preparation failed. Review the draft before retrying.', 500);
}

/** The watcher supplies its job checkpoint. A standalone draft owns its state. */
export async function publishDraftById(draftId, {
  abortSignal = null, onEvent = null, watcherJobId = null, beforeWrite = () => {},
  checkpoint, services = {},
} = {}) {
  if (workersPaused()) {
    throw new PublicationError('WORKERS_PAUSED', 'Publishing is paused during runtime inspection.', 503);
  }
  const ops = { ...defaults, ...services };
  const emit = (event, data) => {
    try { onEvent?.(event, { draftId, ...data }); } catch { /* reporting cannot fail a delivery */ }
  };
  const draft = drafts.getDraft(draftId);
  if (!draft) throw new PublicationError('DRAFT_NOT_FOUND', 'Draft not found.', 404);
  if (draft.jobId && (draft.jobId !== watcherJobId || !checkpoint)) {
    throw new PublicationError('LINKED_DRAFT', 'Publish this linked draft through its watcher job.');
  }
  if (publishingNow.has(draftId)) throw new PublicationError('PUBLISH_BUSY', 'This draft is already publishing.');
  const state = checkpoint || manualCheckpoint(draftId);
  const previous = state.read();
  if (previous.phase === 'succeeded' || draft.status === 'published') {
    return { txid: previous.txid || draft.txid };
  }
  if (ambiguousPhases.has(previous.phase) || ['review', 'cancelled', 'failed', 'excluded', 'superseded'].includes(previous.phase)) {
    throw new PublicationError('PUBLICATION_REVIEW', 'Review the saved publication state before retrying.');
  }
  if (previous.phase === 'retry_wait' && previous.nextAttemptAt > Date.now()) {
    throw new PublicationError('RETRY_WAIT', 'The next safe retry is scheduled. Use the draft retry control to advance it.');
  }
  if (previous.mediaUrl && !validMediaUrl(previous.mediaUrl)) {
    throw new PublicationError('PUBLICATION_REVIEW', 'Review the saved PeerTube URL before retrying.');
  }
  if (!previous.mediaUrl && (!draft.filePath || !existsSync(draft.filePath))) {
    throw new PublicationError('DRAFT_FILE_MISSING', 'The downloaded draft file is missing.', 400);
  }
  if (previous.destinationId && previous.destinationId !== draft.accountId) {
    throw new PublicationError('DESTINATION_CHANGED', 'Restore the account associated with this publication before retrying.');
  }
  validateText(draft, previous.mediaUrl);
  const accountRecord = draft.accountId && ops.getAccount(draft.accountId);
  if (!accountRecord) throw new PublicationError('ACCOUNT_UNAVAILABLE', 'Select an available Bastyon account first.', 400);
  const accountKey = accountRecord.address || draft.accountId;
  if (publishingAccounts.has(accountKey)) throw new PublicationError('PUBLISH_BUSY', 'This account is already publishing another draft.');
  publishingAccounts.add(accountKey);
  publishingNow.add(draftId);

  const checkpointSave = (patch, draftFields = {}) => {
    const saved = state.save(patch, draftFields);
    if (checkpoint && Object.keys(draftFields).length) drafts.updateDraft(draftId, draftFields);
    return saved;
  };
  const check = () => {
    if (abortSignal?.aborted) throw new PublicationError('PUBLISH_CANCELLED', 'Publishing was cancelled.', 400);
    beforeWrite();
    if (!drafts.getDraft(draftId) || !ops.getAccount(draft.accountId)) {
      throw new PublicationError('DESTINATION_CHANGED', 'The publication destination is unavailable.');
    }
  };
  const stagingDir = drafts.draftStagingDir(draft.id);
  let trimmedPath;
  let transcodedPath;
  let thumbPath;
  let mediaUrl = previous.mediaUrl;
  let remoteSucceeded = false;
  const cleanup = async paths => {
    let complete = true;
    for (const path of paths.filter(Boolean)) {
      try { await ops.unlink(path); } catch (error) { if (error.code !== 'ENOENT') complete = false; }
    }
    return complete;
  };

  try {
    check();
    const account = ops.unlockAccount(accountRecord);
    checkpointSave({ phase: mediaUrl ? 'media_ready' : 'staged', destinationId: draft.accountId, errorCode: null },
      { status: 'publishing', error: '' });
    emit('status', { phase: 'broadcast', message: 'Checking account funds…' });
    const rpc = ops.createRpc();
    const utxos = await rpc.getUtxos(account.address);
    selectUtxos(utxos, DEFAULT_FEE + DUST_THRESHOLD);
    check();

    if (!mediaUrl) {
      if (draft.thumbnailUrl) {
        try {
          emit('status', { phase: 'thumbnail', message: 'Fetching thumbnail…' });
          thumbPath = join(stagingDir, `thumb_${Date.now()}.jpg`);
          const response = await axios.get(draft.thumbnailUrl, { responseType: 'arraybuffer', timeout: 20_000, signal: abortSignal });
          writeFileSync(thumbPath, Buffer.from(response.data));
        } catch { /* upload continues without the optional thumbnail */ }
      }

      let uploadPath = draft.filePath;
      if (draft.trimStart || draft.trimEnd) {
        if (!isFfmpegAvailable()) throw new PublicationError('TRIM_UNAVAILABLE', 'Install ffmpeg or clear the trim fields.', 400);
        emit('status', { phase: 'trim', message: 'Trimming video…' });
        trimmedPath = await trimVideo(uploadPath, { start: draft.trimStart || undefined, end: draft.trimEnd || undefined });
        uploadPath = trimmedPath;
      }
      if (draft.transcode !== false) {
        if (!isFfmpegAvailable() || !isFfprobeAvailable()) {
          throw new PublicationError('NORMALIZE_UNAVAILABLE', 'Install ffmpeg and ffprobe or disable normalization.', 400);
        }
        emit('status', { phase: 'transcode', message: 'Checking video…' });
        const probe = await probeVideo(uploadPath);
        if (needsTranscode(probe)) {
          emit('status', { phase: 'transcode', message: 'Normalizing video…' });
          transcodedPath = await transcodeVideo(uploadPath, {
            outputPath: join(stagingDir, `transcode_${Date.now()}.mp4`),
            abortSignal,
            onProgress: progress => {
              if (progress?.percent != null) emit('progress', { phase: 'transcode', percent: Math.round(progress.percent) });
            },
          });
          uploadPath = transcodedPath;
        }
      }
      check();
      emit('status', { phase: 'upload', message: 'Authenticating with PeerTube…' });
      const onMediaReady = url => {
        if (!validMediaUrl(url) || state.read().phase !== 'uploading') {
          throw new PublicationError('MEDIA_UNKNOWN', 'PeerTube did not confirm a valid media URL.');
        }
        checkpointSave({ phase: 'media_ready', mediaUrl: url, quotaReserved: false });
        mediaUrl = url;
      };
      await ops.upload(uploadPath, account, null, progress => {
        if (progress?.label) emit('progress', { phase: 'upload', label: progress.label });
      }, {
        thumbnailPath: thumbPath, title: draft.title, signal: abortSignal,
        beforeUpload: () => {
          check();
          checkpointSave({ phase: 'uploading', uploadStartedAt: Date.now() });
        },
        beforeChunk: check,
        onMediaReady,
      });
      if (!mediaUrl) throw new PublicationError('MEDIA_UNKNOWN', 'PeerTube did not confirm a media URL.');
    }

    check();
    const payload = validateText(draft, mediaUrl);
    const signedTx = ops.sign({ account, utxos, payload, txType: 'video' });
    if (!txidPattern.test(signedTx?.txid || '')) {
      throw new PublicationError('SIGNING_FAILED', 'Signing did not produce a transaction ID.');
    }
    const expectedTxid = signedTx.txid.toLowerCase();
    check();
    emit('status', { phase: 'broadcast', message: 'Broadcasting to the blockchain…' });
    checkpointSave({ phase: 'broadcasting', expectedTxid, broadcastStartedAt: Date.now(), quotaReserved: true });
    const receipt = await rpc.broadcast(signedTx, { signal: abortSignal });
    if (typeof receipt !== 'string' || receipt.toLowerCase() !== expectedTxid) {
      throw new PublicationError('BROADCAST_UNKNOWN', 'The receipt did not match the expected transaction ID.');
    }
    const cleanupPaths = [...new Set([trimmedPath, transcodedPath, thumbPath, draft.filePath].filter(Boolean))];
    state.complete(expectedTxid, { cleanupPending: true, cleanupPaths, quotaReserved: false });
    remoteSucceeded = true;
    if (checkpoint) drafts.updateDraft(draftId, { status: 'published', txid: expectedTxid, error: '', fileSize: 0 });
    if (await cleanup(cleanupPaths)) checkpointSave({ cleanupPending: false, cleanupPaths: [] });
    emit('done', { success: true, txid: expectedTxid });
    return { txid: expectedTxid };
  } catch (error) {
    if (error instanceof StoreUnavailableError || remoteSucceeded) throw error;
    const current = state.read();
    const failure = checkpointError(error, current, abortSignal);
    const uncertain = ambiguousPhases.has(current.phase);
    const locked = failure instanceof vault.VaultLockedError;
    const retry = !checkpoint && !uncertain && !locked
      ? retryTransition(current, failure.code, mediaUrl ? 'media_ready' : 'staged')
      : null;
    checkpointSave({
      phase: uncertain ? 'review' : failure.code === 'PUBLISH_CANCELLED' ? 'cancelled' : current.phase,
      ...(uncertain ? { reviewFrom: current.phase } : {}),
      errorCode: locked ? null : failure.code,
      ...(retry?.phase === 'retry_wait' ? retry : {}),
    }, { status: locked ? 'draft' : 'failed', error: locked ? '' : failure.message });
    await cleanup([trimmedPath, transcodedPath, thumbPath]);
    emit('error', { message: failure.message });
    throw failure;
  } finally {
    publishingAccounts.delete(accountKey);
    publishingNow.delete(draftId);
  }
}

export function isPublishing(draftId) {
  return publishingNow.has(draftId);
}

export async function retryDueDrafts({ now = Date.now(), publish = publishDraftById } = {}) {
  if (workersPaused() || work.paused || !vault.isUnlocked()) return;
  for (const draft of drafts.listDrafts()) {
    if (draft.jobId || draft.delivery?.phase !== 'retry_wait' || draft.delivery.nextAttemptAt > now || isPublishing(draft.id)) continue;
    if (workersPaused() || work.paused || !vault.isUnlocked()) return;
    const leave = work.enter();
    if (!leave) return;
    try {
      await publish(draft.id);
    } catch (error) {
      if (error instanceof StoreUnavailableError) throw error;
      // Publication errors and the next safe retry are recorded by the publisher.
    } finally {
      leave();
    }
  }
}
