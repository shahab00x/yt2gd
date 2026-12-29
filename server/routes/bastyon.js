import { checkJobVersion, jobSummary, resolution, retryJob } from '../services/watchers/recovery.js';
import { repairDraftCleanup } from '../services/watchers/repair.js';
import { WatcherRunError } from '../services/watchers/runner.js';
import { redactTransportText } from '../services/transport-text.js';
import { StoreUnavailableError } from '../services/json-repository.js';
import { trackWork } from '../services/deployment/drain.js';
/**
 * Bastyon Uploader routes — accounts (encrypted WIF vault), drafts,
 * download-with-metadata, publish (PeerTube + blockchain), and storage.
 */

import { Router } from 'express';
import { existsSync, statSync } from 'node:fs';
import { requireAuth } from './auth.js';
import { loadSettings } from '../services/settings.js';
import { getDiskUsage } from '../services/system_utils.js';
import { downloadWithMetadata, filterCookies } from '../services/downloader.js';
import * as vault from '../services/bastyon/vault.js';
import * as accounts from '../services/bastyon/accounts.js';
import * as drafts from '../services/bastyon/drafts.js';
import { isPublishing, publishDraftById } from '../services/bastyon/publisher.js';

const router = Router();
router.use(requireAuth);

// Per-session abort controllers + SSE clients for the Bastyon flow
router.use((req, res, next) => {
  if (!req.app.locals.bastyonActive) req.app.locals.bastyonActive = {};
  if (!req.app.locals.bastyonSseClients) req.app.locals.bastyonSseClients = {};
  next();
});

function sendBastyonSSE(req, event, data) {
  const client = req.app.locals.bastyonSseClients?.[req.session.id];
  if (client) {
    client.write(`event: ${event}\n`);
    client.write(`data: ${JSON.stringify(data)}\n\n`);
  }
}

// ---------------------------------------------------------------------------
// Vault (passphrase) endpoints
// ---------------------------------------------------------------------------

/**
 * GET /api/bastyon/vault/status
 */
router.get('/vault/status', (req, res) => {
  res.json({ hasAccounts: accounts.listAccounts().length > 0, unlocked: vault.isUnlocked() });
});

/**
 * POST /api/bastyon/vault/unlock  { passphrase }
 */
router.post('/vault/unlock', (req, res) => {
  const { passphrase } = req.body || {};
  if (!passphrase) return res.status(400).json({ error: 'Passphrase is required.' });

  const store = accounts.loadStore();
  if (!store.salt) return res.status(400).json({ error: 'No passphrase set yet. Set one first.' });

  vault.unlock(passphrase, store.salt);

  // Verify by decrypting the first account (GCM auth-tag check)
  if (store.accounts.length > 0) {
    try {
      vault.decryptWif(store.accounts[0].encryptedWif);
    } catch (e) {
      vault.lock();
      return res.status(401).json({ error: 'Wrong passphrase.' });
    }
  }
  res.json({ success: true, unlocked: true });
});

/**
 * POST /api/bastyon/vault/lock
 */
router.post('/vault/lock', (req, res) => {
  vault.lock();
  res.json({ success: true, unlocked: false });
});

/**
 * POST /api/bastyon/vault/passphrase  { passphrase }
 * Set on first use, or rotate (re-encrypt all accounts) while unlocked.
 */
router.post('/vault/passphrase', (req, res, next) => {
  const { passphrase } = req.body || {};
  if (!passphrase || String(passphrase).length < 4) {
    return res.status(400).json({ error: 'Passphrase must be at least 4 characters.' });
  }

  const store = accounts.loadStore();
  if (store.accounts.length > 0 && !vault.isUnlocked()) {
    return res.status(400).json({ error: 'Unlock the vault first to change the passphrase.' });
  }

  try {
    // Decrypt all keys with the CURRENT in-memory key BEFORE rotating
    const oldWifs = store.accounts.map((a) => vault.decryptWif(a.encryptedWif));
    const newSalt = vault.rotate(passphrase);
    store.accounts.forEach((a, i) => {
      a.encryptedWif = vault.encryptWif(oldWifs[i]);
    });
    store.salt = newSalt;
    accounts.saveStoreExposed(store);
    res.json({ success: true, unlocked: true });
  } catch (e) {
    vault.lock();
    if (e instanceof StoreUnavailableError) return next(e);
    res.status(400).json({ error: `Could not set passphrase: ${e.message}` });
  }
});

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

/**
 * GET /api/bastyon/accounts — names only, never the WIF.
 */
router.get('/accounts', (req, res) => {
  res.json({ accounts: accounts.listAccounts() });
});

/**
 * POST /api/bastyon/accounts  { name, wif }  (vault must be unlocked)
 */
router.post('/accounts', (req, res, next) => {
  const { name, wif } = req.body || {};
  try {
    const created = accounts.createAccount({ name, wif });
    res.json({ success: true, account: created });
  } catch (e) {
    if (e instanceof StoreUnavailableError) return next(e);
    res.status(400).json({ error: e.message });
  }
});

/**
 * DELETE /api/bastyon/accounts/:id
 */
router.delete('/accounts/:id', (req, res) => {
  const removed = accounts.deleteAccount(req.params.id);
  res.json({ success: removed, message: removed ? 'Account removed.' : 'Account not found.' });
});

// ---------------------------------------------------------------------------
// Downloads (SSE progress) & drafts
// ---------------------------------------------------------------------------

/**
 * POST /api/bastyon/cancel — aborts the active bastyon download/publish for this session.
 */
router.post('/cancel', (req, res) => {
  const controller = req.app.locals.bastyonActive?.[req.session.id];
  if (controller) {
    controller.abort();
    delete req.app.locals.bastyonActive[req.session.id];
    return res.json({ success: true, message: 'Bastyon operation cancelled.' });
  }
  return res.json({ success: true, message: 'No active Bastyon operation to cancel.' });
});

/**
 * POST /api/bastyon/download
 * Body: { url, accountId?, format?, quality?, audioLanguage? }
 * Downloads a single video with yt-dlp (any supported site), extracts metadata,
 * creates a persisted draft, and resolves with the draft.
 */
router.post('/download', trackWork(async (req, res) => {
  const { url, accountId = null, format = 'video', quality = 'best', audioLanguage = 'original' } = req.body || {};
  if (!url || typeof url !== 'string') {
    return res.status(400).json({ error: 'A valid URL is required.' });
  }

  const settings = loadSettings();
  // Create the draft up-front so it appears in the UI while downloading
  let draft = drafts.createDraft({
    sourceUrl: url,
    accountId,
    accountName: accountId ? (accounts.getAccountById(accountId)?.name || '') : '',
    status: 'downloading',
  });

  const sessionId = req.session.id;
  const abortController = new AbortController();
  req.app.locals.bastyonActive[sessionId] = abortController;
  const signal = abortController.signal;

  const stagingDir = drafts.draftStagingDir(draft.id);

  try {
    sendBastyonSSE(req, 'status', { draftId: draft.id, phase: 'download', message: 'Starting download…' });

    // Reuse the SAME cookie file uploaded in Settings (filtered like the Dashboard does)
    let cookiesPath = settings.cookiesPath && existsSync(settings.cookiesPath) ? settings.cookiesPath : null;
    if (cookiesPath) cookiesPath = filterCookies(cookiesPath);

    const result = await downloadWithMetadata(url, {
      format,
      quality,
      audioLanguage,
      cookiesPath,
      onProgress: (line) => {
        sendBastyonSSE(req, 'progress', { draftId: draft.id, phase: 'download', line });
      },
      abortSignal: signal,
      outputDir: stagingDir,
    });

    const fileSize = existsSync(result.filePath) ? statSync(result.filePath).size : 0;
    draft = drafts.updateDraft(draft.id, {
      status: 'draft',
      filePath: result.filePath,
      fileSize,
      title: result.title,
      description: result.description,
      tags: result.tags,
      thumbnailUrl: result.thumbnail,
      sourceUrl: result.originalUrl,
      accountId,
      accountName: accountId ? (accounts.getAccountById(accountId)?.name || '') : '',
      error: '',
    });

    sendBastyonSSE(req, 'done', { draftId: draft.id, draft });
    delete req.app.locals.bastyonActive[sessionId];
    return res.json({ success: true, draft });
  } catch (err) {
    const message = redactTransportText(err.message);
    console.error('[Bastyon] Download failed:', message);
    delete req.app.locals.bastyonActive[sessionId];
    if (err instanceof StoreUnavailableError) throw err;
    draft = drafts.updateDraft(draft.id, { status: 'failed', error: message });
    sendBastyonSSE(req, 'error', { draftId: draft.id, message });
    return res.status(500).json({ error: message });
  }
}));

/**
 * GET /api/bastyon/drafts
 */
router.get('/drafts', (req, res) => {
  res.json({ drafts: drafts.listDrafts() });
});

/**
 * GET /api/bastyon/drafts/:id
 */
router.get('/drafts/:id', (req, res) => {
  const draft = drafts.getDraft(req.params.id);
  if (!draft) return res.status(404).json({ error: 'Draft not found.' });
  res.json({ draft });
});

/**
 * PUT /api/bastyon/drafts/:id — edit title/description/tags/account/trim
 */
router.put('/drafts/:id', (req, res) => {
  const draft = drafts.getDraft(req.params.id);
  if (!draft) return res.status(404).json({ error: 'Draft not found.' });
  const delivery = drafts.draftDelivery(draft);
  if (delivery?.expectedTxid || ['uploading', 'broadcasting', 'succeeded'].includes(delivery?.phase)) {
    return res.status(409).json({ error: 'The publication is in progress or requires reconciliation.' });
  }
  if (draft.status === 'published' || draft.status === 'publishing') {
    return res.status(400).json({ error: `Cannot edit a ${draft.status} draft.` });
  }

  const { title, description, tags, accountId, trimStart, trimEnd, transcode } = req.body || {};
  const patch = {};
  const mediaChanged = (accountId !== undefined && accountId !== draft.accountId) ||
    (trimStart !== undefined && trimStart !== draft.trimStart) || (trimEnd !== undefined && trimEnd !== draft.trimEnd) ||
    (transcode !== undefined && Boolean(transcode) !== draft.transcode);
  if ((delivery?.mediaUrl && mediaChanged) || (draft.jobId && accountId !== undefined && accountId !== draft.accountId)) {
    return res.status(409).json({ error: 'This publication has a fixed account or media selection.' });
  }

  if (title !== undefined) patch.title = String(title);
  if (description !== undefined) patch.description = String(description);
  if (tags !== undefined) patch.tags = Array.isArray(tags) ? tags.map(String) : String(tags).split(',').map((t) => t.trim()).filter(Boolean);
  if (trimStart !== undefined) patch.trimStart = String(trimStart || '');
  if (trimEnd !== undefined) patch.trimEnd = String(trimEnd || '');
  if (transcode !== undefined) patch.transcode = Boolean(transcode);
  if (accountId !== undefined) {
    const acc = accounts.getAccountById(accountId);
    if (accountId && !acc) return res.status(400).json({ error: 'Selected account not found.' });
    patch.accountId = accountId;
    patch.accountName = acc ? acc.name : '';
  }

  const updated = drafts.updateDraft(draft.id, patch);
  res.json({ success: true, draft: updated });
});

/**
 * DELETE /api/bastyon/drafts/:id — removes the record + its file.
 */
router.delete('/drafts/:id', (req, res) => {
  const draft = drafts.getDraft(req.params.id);
  if (draft && drafts.stagingRemovalBlocked(draft)) {
    return res.status(409).json({ error: 'The draft belongs to a watcher or needs publication review.' });
  }
  const removed = drafts.deleteDraft(req.params.id);
  res.json({ success: removed, message: removed ? 'Draft deleted.' : 'Draft not found.' });
});

function manualState(draft) {
  return draft.delivery || {
    phase: draft.status === 'publishing' ? 'review' : draft.status === 'published' ? 'succeeded' : 'staged',
    reviewFrom: draft.status === 'publishing' ? 'legacy' : null,
  };
}

router.get('/drafts/:id/delivery', (req, res) => {
  const draft = drafts.getDraft(req.params.id);
  if (!draft) return res.status(404).json({ error: 'Draft not found.' });
  res.json({ job: jobSummary(draft.jobId ? drafts.draftDelivery(draft) || { phase: 'review' } : manualState(draft)),
    watcherId: draft.watcherId, jobId: draft.jobId });
});

for (const action of ['retry', 'resolve']) {
  router.post(`/drafts/:id/${action}`, trackWork((req, res) => {
    const draft = drafts.getDraft(req.params.id);
    if (!draft) return res.status(404).json({ error: 'Draft not found.' });
    if (draft.jobId || isPublishing(draft.id)) {
      return res.status(409).json({ error: 'Use the watcher job or wait for the current publication to finish.' });
    }
    try {
      const state = manualState(draft);
      const input = req.body || {};
      checkJobVersion(state, input);
      if (action === 'retry' && state.phase === 'succeeded' && state.cleanupPending) {
        return res.json({ job: jobSummary(repairDraftCleanup(draft).delivery) });
      }
      const patch = action === 'retry' ? retryJob(state) : resolution(state, input, 'bastyon');
      let updated = drafts.updateDraft(draft.id, {
        status: patch.phase === 'succeeded' ? 'published' : patch.phase === 'cancelled' ? 'failed' : 'draft',
        ...(patch.txid ? { txid: patch.txid, fileSize: 0 } : {}),
        error: '',
        delivery: { ...state, ...patch, cleanupPending: patch.phase === 'succeeded', updatedAt: Date.now() },
      });
      if (patch.phase === 'succeeded') updated = repairDraftCleanup(updated);
      return res.json({ job: jobSummary(updated.delivery) });
    } catch (error) {
      if (!(error instanceof WatcherRunError)) throw error;
      return res.status(error.statusCode).json({ code: error.code, error: error.message });
    }
  }));
}

// ---------------------------------------------------------------------------
// Publish (SSE progress)
// ---------------------------------------------------------------------------

/**
 * POST /api/bastyon/drafts/:id/publish — thin wrapper over publishDraftById
 * (shared with the Bastyon Auto-Upload scheduler). Progress via SSE.
 */
router.post('/drafts/:id/publish', trackWork(async (req, res) => {
  const draft = drafts.getDraft(req.params.id);
  if (!draft) return res.status(404).json({ error: 'Draft not found.' });

  const sessionId = req.session.id;
  const abortController = new AbortController();
  req.app.locals.bastyonActive[sessionId] = abortController;

  try {
    const { txid } = await publishDraftById(draft.id, {
      abortSignal: abortController.signal,
      onEvent: (event, data) => sendBastyonSSE(req, event, data),
    });
    delete req.app.locals.bastyonActive[sessionId];
    return res.json({ success: true, txid });
  } catch (err) {
    delete req.app.locals.bastyonActive[sessionId];
    if (err instanceof StoreUnavailableError) throw err;
    if (err instanceof vault.VaultLockedError) {
      return res.status(400).json({ error: err.message });
    }
    return res.status(err.statusCode || 500).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  }
}));

// ---------------------------------------------------------------------------
// Storage & staging cleanup
// ---------------------------------------------------------------------------

/**
 * GET /api/bastyon/storage — disk + staging info for the storage indicator.
 */
router.get('/storage', (req, res) => {
  const disk = getDiskUsage();
  res.json({
    disk: { total: disk.total, free: disk.free, used: disk.total - disk.free },
    staging: drafts.stagingInfo(),
  });
});

/**
 * POST /api/bastyon/staging/clear — wipe staging + remove non-published drafts.
 */
router.post('/staging/clear', (req, res) => {
  const removed = drafts.clearStaging();
  res.json({ success: true, removedDrafts: removed, message: `Cleared staging. Removed ${removed} unfinished draft(s).` });
});

// ---------------------------------------------------------------------------
// SSE progress stream (separate from /api/transfer/progress)
// ---------------------------------------------------------------------------

/**
 * GET /api/bastyon/progress
 */
router.get('/progress', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const sessionId = req.session.id;
  req.app.locals.bastyonSseClients[sessionId] = res;

  const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000);

  req.on('close', () => {
    clearInterval(heartbeat);
    delete req.app.locals.bastyonSseClients[sessionId];
  });
});

export default router;
