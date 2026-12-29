import { registerWatcherJobRoutes } from './watcher-jobs.js';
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
import { isId } from '../services/json-repository.js';
import { runDriveRetention } from '../services/gdrive-auto/retention.js';
import { isLegacyMatch, matchesTaggedFile, planOwnedRetention, propertiesAfterAdoption } from '../services/gdrive-auto/ownership.js';
import { runWatcherCheck, withDriveWatcherLock } from '../services/gdrive-auto/scheduler.js';
import {
  ensureAutoUploadFolder,
  getDriveClient,
  readPinnedDriveFolder,
  listDriveFolderFiles,
  readDriveFile,
  renameDriveFolder,
  tagDriveFile,
  trashDriveFile,
} from '../services/gdrive.js';

const router = Router();
const previews = createWatcherPreviews(watchers, 'drive', {
  previewRetention: async (watcher, proposed, req) => {
    if (!watcher.driveFolderId) return [];
    const { files } = await inspectFolder(req, watcher);
    return planOwnedRetention(watcher, files, proposed.keepFiles).affectedFiles;
  },
});
router.use(requireAuth);

function toError(res, err, fallback = 500) {
  if (err instanceof WatcherRunError || ['PLAN_CHANGED', 'LISTING_INVALID', 'DESTINATION_UNAVAILABLE', 'DESTINATION_UNKNOWN'].includes(err.code)) return res.status(err.statusCode).json({ error: err.message, code: err.code });
  if (err instanceof StoreUnavailableError) {
    return res.status(503).json({ error: err.message, code: err.code, details: err.details });
  }
  const raw = err?.statusCode ?? err?.response?.status ?? err?.code ?? err?.status;
  const numeric = Number(raw);
  const status = Number.isInteger(numeric) && numeric >= 400 && numeric <= 599 ? numeric : fallback;
  return res.status(status).json({ error: err?.message || 'Internal Server Error' });
}

function driveOperations(req) {
  return {
    connect: getDriveClient, read: readPinnedDriveFolder, create: ensureAutoUploadFolder, rename: renameDriveFolder,
    listFiles: listDriveFolderFiles, getFile: readDriveFile, tagFile: tagDriveFile, trashFile: trashDriveFile,
    ...req.app?.locals?.driveDestination,
  };
}

async function inspectFolder(req, watcher) {
  const operations = driveOperations(req);
  const drive = operations.connect();
  const folder = await operations.read(drive, watcher.driveFolderId, watcher.driveFolderParentId);
  const files = await operations.listFiles(drive, folder.id);
  return { operations, drive, folder, files };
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
      const renaming = Boolean(change.clean.folderName && change.clean.folderName !== existing.folderName);
      const applyEdit = async () => {
        let renamed = false;
        if (renaming) {
          if (watchers.isFolderNameTaken(change.clean.folderName, existing.id)) {
            return res.status(400).json({ error: 'A watcher already uses that folder name.' });
          }
          if (existing.driveFolderId) {
            const operations = driveOperations(req);
            const drive = operations.connect();
            const folder = await operations.read(drive, existing.driveFolderId, existing.driveFolderParentId);
            await operations.rename(drive, folder.id, change.clean.folderName);
            renamed = true;
          }
        }
        let updated = watchers.updateWatcher(existing.id, body, {
          version: existing.configVersion,
          apply: watcher => {
            if (plan?.discovery) applyAcceptedDiscovery(watcher, plan.discovery, plan.ranked);
            if (change.keepReduced && watcher.driveFolderId) {
              watcher.retentionApproval = { fileIds: plan.affectedFiles.map(file => file.id), at: Date.now() };
            } else if (change.clean.keepFiles > existing.keepFiles) {
              watcher.retentionApproval = null;
            }
            if (renamed) watcher.driveFolderName = change.clean.folderName;
          },
        });
        if (!updated) return res.status(404).json({ error: 'Watcher not found.' });

        let warning = '';
        if (change.keepReduced && updated.driveFolderId) {
          const operations = driveOperations(req);
          const drive = operations.connect();
          const version = updated.configVersion;
          const guard = () => {
            const current = watchers.getWatcher(existing.id);
            if (current?.configVersion !== version || current.driveFolderId !== existing.driveFolderId) {
              throw new WatcherRunError('WATCHER_STALE', 'The watcher or Drive destination changed.');
            }
            return current;
          };
          const result = await runDriveRetention({
            guard,
            list: async current => {
              const folder = await operations.read(drive, current.driveFolderId, current.driveFolderParentId);
              return operations.listFiles(drive, folder.id);
            },
            inspect: id => operations.getFile(drive, id),
            trash: (id, etag) => operations.trashFile(drive, id, etag),
          });
          warning = result.warnings[0]?.message || (result.skipped ? 'Retention is waiting for the current work to settle.' : '');
          updated = watchers.mutateWatcher(existing.id, current => {
            current.driveFileCount = Math.max(0, current.driveFileCount - result.trashed.length);
            current.ownedFileCount = Math.max(0, (current.ownedFileCount || 0) - result.trashed.length);
            current.retentionWarning = warning;
            if (result.complete) current.retentionApproval = null;
          });
        }
        res.json({ success: true, watcher: watchers.toSummary(updated), renamed, warning });
      };
      if (change.keepReduced || (renaming && existing.driveFolderId)) {
        await withDriveWatcherLock(existing.id, applyEdit);
      } else {
        await applyEdit();
      }
    });
  } catch (err) {
    toError(res, err);
  }
}));

router.get('/:id/retention', trackWork(async (req, res) => {
  try {
    const watcher = watchers.getWatcher(req.params.id);
    if (!watcher) return res.status(404).json({ error: 'Watcher not found.' });
    const files = watcher.driveFolderId ? (await inspectFolder(req, watcher)).files : [];
    const { classification, affectedFiles } = planOwnedRetention(watcher, files);
    res.json({
      configVersion: watcher.configVersion, ownedCount: classification.managed.length,
      unmanagedCount: classification.unmanagedCount, conflictCount: classification.conflictCount,
      adoptable: classification.adoptable.map(({ jobId, ...file }) => file), affectedFiles,
    });
  } catch (err) {
    toError(res, err);
  }
}));

router.post('/:id/adopt', trackWork(async (req, res) => {
  try {
    await previews.edit(req.params.id, () => withDriveWatcherLock(req.params.id, async () => {
      const watcher = watchers.getWatcher(req.params.id);
      if (!watcher) return res.status(404).json({ error: 'Watcher not found.' });
      const { configVersion, fileIds } = req.body || {};
      if (!Number.isSafeInteger(configVersion) || !Array.isArray(fileIds) || !fileIds.length ||
          !fileIds.every(isId) || new Set(fileIds).size !== fileIds.length) {
        return res.status(400).json({ error: 'Confirm the exact Drive files to adopt.', code: 'INVALID_ADOPTION' });
      }
      const changed = () => new WatcherRunError('PLAN_CHANGED', 'Drive ownership or watcher configuration changed. Review the files again.');
      if (configVersion !== watcher.configVersion || !watcher.driveFolderId) throw changed();
      const { drive, folder, files, operations } = await inspectFolder(req, watcher);
      const { classification } = planOwnedRetention(watcher, files);
      const candidates = new Map(classification.adoptable.map(file => [file.id, file]));
      if (!fileIds.every(id => candidates.has(id))) throw changed();
      const adopted = [];
      const warnings = [];
      for (const id of fileIds) {
        const jobId = candidates.get(id).jobId;
        const job = watchers.getWatcher(watcher.id)?.jobs[jobId];
        const file = await operations.getFile(drive, id);
        if (!job || !isLegacyMatch(file, job, folder.id)) {
          if (!adopted.length && !warnings.length) throw changed();
          warnings.push({ fileId: id, code: 'OWNERSHIP_CHANGED' });
          continue;
        }
        watchers.mutateWatcher(watcher.id, current => {
          current.jobs[jobId].adoptionState = 'tagging';
          current.jobs[jobId].adoptionRequestedAt = Date.now();
        });
        try {
          const tagged = await operations.tagFile(drive, id, propertiesAfterAdoption(file, job));
          if (!matchesTaggedFile(tagged || await operations.getFile(drive, id), job)) throw new Error();
          watchers.mutateWatcher(watcher.id, current => { current.jobs[jobId].adoptionState = 'applied'; });
          adopted.push(id);
        } catch (err) {
          if (err instanceof StoreUnavailableError) throw err;
          warnings.push({ fileId: id, code: 'ADOPTION_UNCONFIRMED' });
        }
      }
      res.json({ success: true, adopted, warnings });
    }));
  } catch (err) {
    toError(res, err);
  }
}));

router.post('/:id/destination', trackWork(async (req, res) => {
  try {
    await previews.edit(req.params.id, () => withDriveWatcherLock(req.params.id, async () => {
      const existing = watchers.getWatcher(req.params.id);
      if (!existing) return res.status(404).json({ error: 'Watcher not found.' });
      if (req.body?.action !== 'create' || !Number.isSafeInteger(req.body.configVersion)) {
        return res.status(400).json({ error: 'Confirm creation of a distinct destination for the current watcher version.', code: 'INVALID_DESTINATION_ACTION' });
      }
      if (req.body.configVersion !== existing.configVersion) {
        throw new WatcherRunError('PLAN_CHANGED', 'The watcher has changed. Confirm the destination again.');
      }
      const operations = driveOperations(req);
      const drive = operations.connect();
      let folder;
      try {
        folder = await operations.create(drive, existing.folderName, {
          beforeWrite: () => watchers.mutateWatcher(existing.id, current => {
            current.destinationIntent = { folderName: existing.folderName, at: Date.now() };
          }),
        });
      } catch (err) {
        if (err instanceof StoreUnavailableError) throw err;
        throw new WatcherRunError('DESTINATION_UNKNOWN', 'Drive did not confirm creation of a new destination.', 502);
      }
      if (!folder?.id || folder.id === existing.driveFolderId) {
        throw new WatcherRunError('DESTINATION_UNKNOWN', 'Drive did not confirm a distinct destination.', 502);
      }
      const updated = watchers.mutateWatcher(existing.id, current => {
        current.destinationHistory ??= [];
        current.destinationHistory.push({
          fileId: current.driveFolderId || null, parentId: current.driveFolderParentId || null,
          pending: existing.destinationIntent || null, at: Date.now(),
        });
        for (const job of Object.values(current.jobs)) {
          if (!job.destinationId || job.destinationId === folder.id) continue;
          if (['pending', 'ready', 'retry_wait', 'downloading', 'staged'].includes(job.phase)) {
            job.phase = 'review';
            job.errorCode = 'DESTINATION_CHANGED';
          }
        }
        current.driveFolderId = folder.id;
        current.driveFolderName = folder.name || '';
        current.driveFolderParentId = folder.parentId || '';
        current.driveFolderUrl = folder.webViewLink || `https://drive.google.com/drive/folders/${folder.id}`;
        current.driveFileCount = 0;
        current.retentionApproval = null;
        current.retentionWarning = '';
        current.destinationIntent = null;
        current.configVersion++;
      });
      res.json({ success: true, watcher: watchers.toSummary(updated) });
    }));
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

registerWatcherJobRoutes(router, { store: watchers, kind: 'drive', lock: withDriveWatcherLock, toError,
  driveOperations: req => {
    const operations = driveOperations(req);
    return { connect: operations.connect, readFolder: operations.read, listFiles: operations.listFiles };
  } });

export default router;
