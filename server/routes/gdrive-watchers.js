import { applyAcceptedDiscovery, createWatcherPreviews } from '../services/watchers/preview.js';
import { WatcherRunError } from '../services/watchers/runner.js';
import { StoreUnavailableError } from '../services/json-repository.js';
import { trackWork } from '../services/deployment/drain.js';
/**
 * Google Drive Auto watcher routes — CRUD for channel/playlist watchers that
 * download new YouTube videos and upload them to yt2gd/auto-uploaded/<name>.
 * Mounted at /api/gdrive/watchers.
 */

import { Router } from 'express';
import { requireAuth } from './auth.js';
import * as watchers from '../services/gdrive-auto/watchers.js';
import { runWatcherCheck } from '../services/gdrive-auto/scheduler.js';
import {
  getDriveClient,
  renameDriveFolder,
} from '../services/gdrive.js';

const router = Router();
const previews = createWatcherPreviews(watchers, 'drive');
router.use(requireAuth);

function toError(res, err, fallback = 500) {
  if (err instanceof WatcherRunError || ['PLAN_CHANGED', 'LISTING_INVALID'].includes(err.code)) return res.status(err.statusCode).json({ error: err.message, code: err.code });
  if (err instanceof StoreUnavailableError) {
    return res.status(503).json({ error: err.message, code: err.code, details: err.details });
  }
  const raw = err?.statusCode ?? err?.response?.status ?? err?.code ?? err?.status;
  const numeric = Number(raw);
  const status = Number.isInteger(numeric) && numeric >= 400 && numeric <= 599 ? numeric : fallback;
  return res.status(status).json({ error: err?.message || 'Internal Server Error' });
}

function isNotFoundError(err) {
  const status = Number(err?.code || err?.response?.status || err?.status);
  return status === 404;
}

/**
 * GET /api/gdrive/watchers — list summaries (seen ids omitted for size).
 */
router.get('/', (req, res) => {
  res.json({ watchers: watchers.listWatchers({ summaries: true }) });
});

/**
 * GET /api/gdrive/watchers/:id — full record + recent upload history.
 */
router.get('/:id', (req, res) => {
  const watcher = watchers.getWatcher(req.params.id);
  if (!watcher) return res.status(404).json({ error: 'Watcher not found.' });
  res.json({ watcher, uploadLog: watchers.getUploadLog(watcher.id) });
});

/**
 * POST /api/gdrive/watchers — create. The first check either uploads the
 * newest existing video or seeds with future-only monitoring, depending on
 * `initialMode`.
 */
router.post('/', (req, res) => {
  try {
    const created = watchers.createWatcher(req.body || {});
    res.status(201).json({ success: true, watcher: watchers.toSummary(created) });
  } catch (err) {
    toError(res, err, 500);
  }
});

router.post('/:id/preview', trackWork(async (req, res) => {
  try {
    const watcher = watchers.getWatcher(req.params.id);
    if (!watcher) return res.status(404).json({ error: 'Watcher not found.' });
    const change = previews.analyze(watcher, req.body?.action, req.body?.patch);
    res.json(await previews.preview(req, watcher, change));
  } catch (err) {
    toError(res, err);
  }
}));

router.put('/:id', trackWork(async (req, res) => {
  try {
    await previews.edit(req.params.id, async () => {
      const existing = watchers.getWatcher(req.params.id);
      if (!existing) return res.status(404).json({ error: 'Watcher not found.' });
      if (req.body?.configVersion !== undefined && req.body.configVersion !== existing.configVersion) {
        throw new WatcherRunError('PLAN_CHANGED', 'The watcher has changed. Request another preview.');
      }
      const body = { ...req.body };
      const change = previews.analyze(existing, 'edit', body);
      const plan = await previews.verify(req, existing, change, change.sourceChanged || change.keepReduced);
      let renamed = false;
      let warning = '';
      if (change.clean.folderName && change.clean.folderName !== existing.folderName) {
        if (watchers.isFolderNameTaken(change.clean.folderName, existing.id)) {
          return res.status(400).json({ error: 'A watcher already uses that folder name.' });
        }
        if (existing.driveFolderId) {
          try {
            const drive = getDriveClient();
            await renameDriveFolder(drive, existing.driveFolderId, change.clean.folderName);
            renamed = true;
          } catch (err) {
            if (err instanceof StoreUnavailableError) throw err;
            if (!isNotFoundError(err)) return res.status(502).json({ error: 'Could not rename the existing Drive folder.' });
            warning = 'The previous Drive folder is missing.';
          }
        }
      }
      const updated = watchers.updateWatcher(existing.id, body, {
        version: existing.configVersion,
        apply: plan?.discovery ? watcher => applyAcceptedDiscovery(watcher, plan.discovery, plan.ranked) : undefined,
      });
      if (!updated) return res.status(404).json({ error: 'Watcher not found.' });
      res.json({ success: true, watcher: watchers.toSummary(updated), renamed, warning });
    });
  } catch (err) {
    toError(res, err);
  }
}));

/**
 * DELETE /api/gdrive/watchers/:id — removes the watcher only. Its Drive folder
 * and files are intentionally left untouched.
 */
router.delete('/:id', trackWork(async (req, res) => previews.edit(req.params.id, async () => {
  const removed = watchers.deleteWatcher(req.params.id);
  if (!removed) return res.status(404).json({ error: 'Watcher not found.' });
  res.json({
    success: true,
    message: 'Watcher removed. Its Drive folder and files were left untouched.',
  });
})));

/**
 * POST /api/gdrive/watchers/:id/check — run a check immediately.
 */
router.post('/:id/check', trackWork(async (req, res) => {
  try {
    const watcher = watchers.getWatcher(req.params.id);
    if (!watcher) return res.status(404).json({ error: 'Watcher not found.' });
    const change = previews.analyze(watcher, 'check', { decision: req.body?.decision, allowDisabled: req.body?.allowDisabled });
    const plan = await previews.verify(req, watcher, change, change.allowDisabled);
    const { runCheck = runWatcherCheck } = previews.dependencies(req);
    const result = await runCheck(watcher.id, {
      reason: 'manual', allowDisabled: change.allowDisabled,
      expectedConfigVersion: plan ? watcher.configVersion : req.body?.configVersion,
      ...(plan ? { fetchListing: async () => plan.listing, confirm: change.decision } : {}),
    });
    res.json({ success: true, result });
  } catch (err) {
    toError(res, err);
  }
}));

router.post('/:id/reset', trackWork(async (req, res) => {
  try {
    await previews.edit(req.params.id, async () => {
      const watcher = watchers.getWatcher(req.params.id);
      if (!watcher) return res.status(404).json({ error: 'Watcher not found.' });
      const plan = await previews.verify(req, watcher, previews.analyze(watcher, 'reset'), true);
      const updated = watchers.resetHistory(watcher.id, {
        version: watcher.configVersion,
        apply: current => applyAcceptedDiscovery(current, plan.discovery, plan.ranked),
      });
      if (!updated) return res.status(404).json({ error: 'Watcher not found.' });
      res.json({ success: true, watcher: watchers.toSummary(updated) });
    });
  } catch (err) {
    toError(res, err);
  }
}));

export default router;
