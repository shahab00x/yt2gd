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
  pruneDriveFolder,
  renameDriveFolder,
} from '../services/gdrive.js';

const router = Router();
router.use(requireAuth);

function toError(res, err, fallback = 500) {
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

/**
 * PUT /api/gdrive/watchers/:id — edit (partial). Renaming a watcher renames its
 * Drive folder (when one exists); a failed rename blocks the name change so the
 * watcher and folder never silently diverge.
 */
router.put('/:id', trackWork(async (req, res) => {
  const existing = watchers.getWatcher(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Watcher not found.' });
  try {
    const body = { ...(req.body || {}) };
    if (body.type !== undefined || body.sourceUrl !== undefined) {
      // Validate the resulting type/source pair, not just whichever field the
      // client sent. Example: changing a channel watcher to "playlist" while
      // keeping its channel URL must be rejected.
      const checked = watchers.validateWatcherInput({
        type: body.type ?? existing.type,
        sourceUrl: body.sourceUrl ?? existing.sourceUrl,
      }, { partial: true });
      body.type = checked.type;
      body.sourceUrl = checked.sourceUrl;
    }

    // Validate before doing any Drive-side rename.
    const clean = watchers.validateWatcherInput(body, { partial: true });
    let renamed = false;
    let warning = '';

    if (clean.folderName && clean.folderName !== existing.folderName) {
      if (watchers.isFolderNameTaken(clean.folderName, existing.id)) {
        return res.status(400).json({
          error: `A watcher already uses the folder "${clean.folderName}". Pick a unique name.`,
        });
      }
      if (existing.driveFolderId) {
        try {
          const drive = getDriveClient();
          await renameDriveFolder(drive, existing.driveFolderId, clean.folderName);
          renamed = true;
        } catch (err) {
          if (isNotFoundError(err)) {
            // The folder was deleted manually. Forget the stale id; the next
            // check recreates it under the new name.
            watchers.setDriveFolder(existing.id, {});
            warning = 'The previous Drive folder no longer exists; it will be recreated on the next check.';
          } else {
            return res.status(502).json({
              error: `Could not rename the Drive folder, so the watcher name was not changed: ${err.message}`,
            });
          }
        }
      }
    }

    const updated = watchers.updateWatcher(existing.id, body);
    if (!updated) return res.status(404).json({ error: 'Watcher not found.' });

    // Reducing the keep count should take effect immediately when possible.
    if (body.keepFiles !== undefined && updated?.driveFolderId) {
      try {
        const drive = getDriveClient();
        const pruned = await pruneDriveFolder(drive, updated.driveFolderId, updated.keepFiles);
        watchers.updateDriveFileCount(updated.id, pruned.kept);
        if (pruned.errors?.length) {
          const pruneWarning = `${pruned.errors.length} old file(s) could not be deleted from Drive.`;
          warning = warning ? `${warning} ${pruneWarning}` : pruneWarning;
        }
      } catch (err) {
        const pruneWarning = `Settings saved, but Drive pruning failed: ${err.message}`;
        warning = warning ? `${warning} ${pruneWarning}` : pruneWarning;
      }
    }

    res.json({ success: true, watcher: watchers.toSummary(updated), renamed, warning });
  } catch (err) {
    toError(res, err, 500);
  }
}));

/**
 * DELETE /api/gdrive/watchers/:id — removes the watcher only. Its Drive folder
 * and files are intentionally left untouched.
 */
router.delete('/:id', (req, res) => {
  const removed = watchers.deleteWatcher(req.params.id);
  if (!removed) return res.status(404).json({ error: 'Watcher not found.' });
  res.json({
    success: true,
    message: 'Watcher removed. Its Drive folder and files were left untouched.',
  });
});

/**
 * POST /api/gdrive/watchers/:id/check — run a check immediately.
 */
router.post('/:id/check', trackWork(async (req, res) => {
  try {
    const result = await runWatcherCheck(req.params.id, { reason: 'manual' });
    res.json({ success: true, result });
  } catch (err) {
    toError(res, err);
  }
}));

/**
 * POST /api/gdrive/watchers/:id/reset — clear seen history/logs while keeping
 * configuration and the Drive folder. The next check re-learns existing videos.
 */
router.post('/:id/reset', (req, res) => {
  const reset = watchers.resetHistory(req.params.id);
  if (!reset) return res.status(404).json({ error: 'Watcher not found.' });
  res.json({ success: true, watcher: watchers.toSummary(reset) });
});

export default router;
