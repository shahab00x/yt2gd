import { redactTransportText } from '../services/transport-text.js';
import { randomUUID } from 'node:crypto';
import { StoreUnavailableError } from '../services/json-repository.js';
import { trackWork } from '../services/deployment/drain.js';
import { Router } from 'express';
import { rm } from 'node:fs/promises';
import { basename, join } from 'path';
import { requireAuth } from './auth.js';
import { downloadFile, isMagnet, zipDirectory } from '../services/downloader.js';
import { uploadToGDrive, uploadFolderToGDrive, getTodayFolderName } from '../services/gdrive.js';
import { loadSettings } from '../services/settings.js';
import { beginTransfer, deleteTransfer, updateTransferStatus, getTransfers, getTransfer } from '../services/store.js';
import { tempJobs, TempJobError, verifiedTemporaryPath } from '../services/temp-jobs.js';

const router = Router();
router.use(requireAuth);

// Initialize a store for active abort controllers globally on the app
router.use((req, res, next) => {
  if (!req.app.locals.activeTransfers) req.app.locals.activeTransfers = {};
  next();
});

/**
 * Helper: format bytes to a human-readable string.
 */
function fmtBytes(b) {
  if (!b || b <= 0) return '?';
  if (b < 1024) return `${b} B`;
  if (b < 1024 ** 2) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 ** 3) return `${(b / 1024 ** 2).toFixed(1)} MB`;
  return `${(b / 1024 ** 3).toFixed(2)} GB`;
}

function fmtSpeed(bps) {
  if (!bps || bps <= 0) return '';
  return `${fmtBytes(bps)}/s`;
}

/**
 * GET /api/transfer/progress
 * SSE stream — client connects before starting a transfer.
 * Events are pushed into req.app.locals.sseClients keyed by session id.
 */
router.get('/progress', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const sessionId = req.session.id;
  if (!req.app.locals.sseClients) req.app.locals.sseClients = {};
  req.app.locals.sseClients[sessionId] = res;

  // Heartbeat every 15s to keep the connection alive
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000);

  req.on('close', () => {
    clearInterval(heartbeat);
    delete req.app.locals.sseClients[sessionId];
  });
});

/**
 * POST /api/transfer/cancel
 * Aborts the current active transfer for the session.
 */
router.post('/cancel', (req, res) => {
  const active = req.app.locals.activeTransfers[req.session.id];
  const owner = req.session.user.username;
  const { transferId } = req.body || {};
  if (active && (!transferId || active.id === transferId)) {
    active.controller.abort();
    return res.json({ success: true, message: 'Transfer cancellation requested.' });
  }
  const record = transferId && getTransfer(transferId);
  if (!record || record.owner !== owner) {
    return res.json({ success: true, message: 'No active transfer to cancel.' });
  }
  if (!['paused_user', 'paused_quota', 'interrupted'].includes(record.status)) {
    return res.status(409).json({ error: 'This transfer is active in another session.' });
  }
  if (record.tempId) tempJobs.mark(record.tempId, 'terminal');
  deleteTransfer(transferId);
  return res.json({ success: true, message: 'Transfer cancelled.' });
});

router.get('/list', (req, res) => {
  const owner = req.session.user.username;
  const records = Object.entries(getTransfers()).filter(([, record]) => record.owner === owner);
  res.json(Object.fromEntries(records.map(([id, { name, status, url, updatedAt, batch, totalBatches, nextBatchIndex, torrentMode, error }]) =>
    [id, { name, status, url, updatedAt, batch, totalBatches, nextBatchIndex, torrentMode, error }])));
});

const transferOps = {
  download: downloadFile,
  upload: uploadToGDrive,
  uploadFolder: uploadFolderToGDrive,
  zip: zipDirectory,
};

router.post('/', trackWork(async (req, res) => {
  const input = req.body || {};
  const sessionId = req.session.id;
  const owner = req.session.user.username;
  const active = req.app.locals.activeTransfers;
  if (active[sessionId]) return res.status(409).json({ error: 'This session already has a transfer in progress.' });
  const saved = input.resumeId ? getTransfer(input.resumeId) : null;
  if (input.resumeId && (!saved || saved.owner !== owner || !saved.tempId)) {
    return res.status(404).json({ error: 'The paused transfer was not found.' });
  }
  if (saved && (!['paused_user', 'paused_quota'].includes(saved.status) || saved.batchState === 'uploading')) {
    return res.status(409).json({ error: 'The transfer requires review before it can be resumed.' });
  }
  const url = saved?.url || input.url;
  if (!url || typeof url !== 'string') return res.status(400).json({ error: 'A valid URL is required.' });
  // A corrupt transfer repository must stop the operation before it allocates files.
  if (!saved) getTransfers();
  const transferId = saved?.id || `tr_${Date.now()}_${randomUUID()}`;
  const settings = loadSettings();
  const torrentMode = saved?.torrentMode || input.torrentMode || settings.torrentMode || 'zip';
  const uploadToDrive = saved?.uploadToDrive ?? input.uploadToDrive ?? true;
  const skipZip = uploadToDrive && torrentMode === 'folder';
  const startBatchIndex = saved?.nextBatchIndex ?? input.startBatchIndex ?? 0;
  if (!Number.isSafeInteger(startBatchIndex) || startBatchIndex < 0) {
    return res.status(400).json({ error: 'The starting batch must be a nonnegative integer.' });
  }
  const ops = { ...transferOps, ...req.app.locals.transferAdapters };
  const controller = new AbortController();
  const { signal } = controller;
  const sendSSE = (event, data) => {
    const client = req.app.locals.sseClients?.[sessionId];
    if (client && !client.destroyed) client.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  let temp;
  let release;
  let artifact;
  let batchState = saved?.batchState || null;
  let nextBatchIndex = startBatchIndex;
  let lastBatchInfo;
  const pendingBatch = () => {
    tempJobs.mark(temp.id, 'paused');
    updateTransferStatus(transferId, 'paused_user', { nextBatchIndex, batchState: 'confirmed' });
  };

  try {
    temp = saved ? tempJobs.get(saved.tempId) : tempJobs.create(owner, { reference: transferId });
    if (!temp || temp.owner !== owner) throw new TempJobError('TEMP_NOT_FOUND', 'The paused transfer files were not found.', 404);
    release = tempJobs.take(temp.id, true);
    active[sessionId] = { id: transferId, controller };
    beginTransfer(transferId, { owner, tempId: temp.id, url, type: 'download', status: 'downloading', torrentMode,
      uploadToDrive, nextBatchIndex, batchState });
    tempJobs.mark(temp.id, 'active');

    if (saved?.batchState === 'confirmed') {
      const previous = join(temp.directory, 'torrent');
      try {
        verifiedTemporaryPath(previous, temp.directory);
        await rm(previous, { recursive: true, force: true });
      } catch (error) {
        if (error.code !== 'TEMP_NOT_FOUND') throw error;
      }
      batchState = null;
      updateTransferStatus(transferId, 'downloading', { batchState });
    }

    const onBatchComplete = async batch => {
      verifiedTemporaryPath(batch.dir, temp.directory, { allowRoot: true, tree: true });
      for (const path of batch.files) verifiedTemporaryPath(path, batch.dir);
      if (batch.batchIndex !== nextBatchIndex) throw new Error('The downloaded batch does not match the saved transfer.');
      batchState = 'uploading';
      updateTransferStatus(transferId, 'uploading', {
        batch: batch.batchIndex + 1, totalBatches: batch.totalBatches, name: batch.name, batchState,
      });
      sendSSE('status', { phase: 'upload', message: `Uploading batch ${batch.batchIndex + 1}/${batch.totalBatches}…` });
      lastBatchInfo = await ops.uploadFolder(batch.dir, batch.name, ({ uploaded, total, speed, percent, currentFile }) => {
        sendSSE('progress', { phase: 'upload', uploaded, total, speed, percent: Math.round(percent), label: currentFile });
      }, signal, batch.files);
      nextBatchIndex = batch.batchIndex + 1;
      batchState = 'confirmed';
      tempJobs.mark(temp.id, 'paused', { confirmedBatch: nextBatchIndex });
      updateTransferStatus(transferId, 'uploading', { nextBatchIndex, batchState });
    };

    sendSSE('status', { phase: 'download', message: 'Starting download…' });
    const download = await ops.download(url, input.format || 'video', input.quality || 'best', null,
      line => sendSSE('progress', { phase: 'download', line }), signal, input.isLive || false,
      skipZip, uploadToDrive ? onBatchComplete : null, startBatchIndex, input.audioLanguage || 'original',
      { outputDir: temp.directory });
    if (download.completed) {
      tempJobs.mark(temp.id, 'terminal');
      deleteTransfer(transferId);
      const result = { success: true, fileName: download.torrentName, message: 'Torrent batch transfer complete.',
        folder: lastBatchInfo?.name || 'Drive', webViewLink: lastBatchInfo?.webViewLink || null };
      sendSSE('done', result);
      return res.json(result);
    }
    if (download.batchPaused) {
      pendingBatch();
      sendSSE('status', { phase: 'download', message: 'Batch complete. Resume when ready.' });
      return res.json({ success: true, message: 'Batch paused for user.' });
    }

    let path = typeof download === 'string' ? download : download.zipPath || download.downloadDir;
    if (!path) throw new Error('The transfer produced no completed file.');
    let stats = verifiedTemporaryPath(path, temp.directory, { tree: true });
    const name = typeof download === 'string' || download.zipPath ? basename(path) : download.torrentName || basename(path);
    if (stats.isDirectory() && !uploadToDrive) {
      sendSSE('status', { phase: 'download', message: 'Packaging files into ZIP…' });
      const target = join(temp.directory, name.replace(/[^a-z0-9. _-]/gi, '_') + '.zip');
      await ops.zip(path, target);
      path = target;
      stats = verifiedTemporaryPath(path, temp.directory);
    }
    artifact = tempJobs.retain(temp.id, path, stats.isDirectory() ? name : basename(path));

    if (!uploadToDrive) {
      deleteTransfer(transferId);
      const result = { success: true, fileName: artifact.name, downloadUrl: '/api/transfer/file/' + artifact.id };
      sendSSE('done', result);
      return res.json(result);
    }

    sendSSE('status', { phase: 'upload', message: 'Uploading to Google Drive…' });
    updateTransferStatus(transferId, 'uploading');
    const progress = ({ uploaded, total, speed, percent, currentFile }) => {
      sendSSE('progress', { phase: 'upload', uploaded, total, speed, percent: Math.round(percent),
        label: `Uploading ${fmtBytes(uploaded)} / ${fmtBytes(total)} · ${currentFile || fmtSpeed(speed)}` });
    };
    signal.throwIfAborted();
    const fileInfo = stats.isDirectory()
      ? await ops.uploadFolder(path, name, progress, signal)
      : await ops.upload(path, progress, signal);
    tempJobs.mark(temp.id, 'terminal');
    deleteTransfer(transferId);
    const result = { success: true, fileName: fileInfo.name, driveId: fileInfo.id,
      folder: `yt2gd/${getTodayFolderName()}`, webViewLink: fileInfo.webViewLink || null };
    sendSSE('done', result);
    return res.json(result);
  } catch (error) {
    if (error instanceof StoreUnavailableError) throw error;
    const text = redactTransportText(error.message);
    const message = temp ? text.replaceAll(temp.directory, '[temporary files]') : text;
    if (release) {
      if (batchState === 'uploading') {
        tempJobs.mark(temp.id, 'uncertain');
        updateTransferStatus(transferId, 'interrupted', { error: 'A batch upload was interrupted. Review the Drive files before resuming.' });
      } else if (artifact) {
        deleteTransfer(transferId);
      } else if (isMagnet(url) && skipZip) {
        tempJobs.mark(temp.id, 'paused');
        updateTransferStatus(transferId, 'paused_user', { nextBatchIndex, error: message });
      } else {
        tempJobs.mark(temp.id, 'terminal');
        deleteTransfer(transferId);
      }
    }
    sendSSE('error', { message });
    if (res.headersSent) return res.end();
    return res.status(error.status || error.statusCode || 500).json({
      error: message, ...(artifact && !artifact.isDir ? { downloadUrl: '/api/transfer/file/' + artifact.id } : {}),
    });
  } finally {
    if (active[sessionId]?.controller === controller) delete active[sessionId];
    release?.();
  }
}));

router.get('/file/:id', trackWork(async (req, res) => {
  let file;
  try {
    file = tempJobs.openArtifact(req.params.id, req.session.user.username);
    if (file.isDir) throw new TempJobError('TEMP_NOT_FOUND', 'The requested download is unavailable.', 404);
    await new Promise(resolve => {
      res.once('close', resolve);
      res.download(file.path, file.name, { headers: { 'Cache-Control': 'private, no-store' } }, error => {
        if (error && !res.headersSent && !res.destroyed) res.status(error.status || 404).json({ error: 'The requested download is unavailable.' });
        resolve();
      });
    });
  } catch (error) {
    if (!(error instanceof TempJobError)) throw error;
    if (!res.headersSent) res.status(error.status).json({ code: error.code, error: error.message });
  } finally {
    file?.release();
  }
}));

export default router;
