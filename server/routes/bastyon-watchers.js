import { registerWatcherJobRoutes } from './watcher-jobs.js';
import { applyAcceptedDiscovery, createWatcherPreviews } from '../services/watchers/preview.js';
import { WatcherRunError } from '../services/watchers/runner.js';
import { StoreUnavailableError } from '../services/json-repository.js';
import { trackWork } from '../services/deployment/drain.js';
/**
 * Bastyon Auto-Upload watcher routes — CRUD for channel/playlist watchers
 * plus manual "check now" runs. Mounted at /api/bastyon/watchers.
 */

import { Router } from 'express';
import { requireAuth } from './auth.js';
import * as watchers from '../services/bastyon/watchers.js';
import { getAccountById } from '../services/bastyon/accounts.js';
import { runWatcherCheck, withBastyonWatcherLock } from '../services/bastyon/scheduler.js';
import { composePost, PostCompositionError, validatePostOptions } from '../services/bastyon/composition.js';

const router = Router();
const previews = createWatcherPreviews(watchers, 'bastyon');
router.use(requireAuth);

function toError(res, err, fallback = 500) {
  if (err instanceof WatcherRunError || err instanceof PostCompositionError || ['PLAN_CHANGED', 'LISTING_INVALID'].includes(err.code)) return res.status(err.statusCode).json({ error: err.message, code: err.code });
  if (err instanceof StoreUnavailableError) {
    return res.status(503).json({ error: err.message, code: err.code, details: err.details });
  }
  const status = err?.statusCode || err?.status || fallback;
  return res.status(status).json({ error: err?.message || 'Internal Server Error' });
}

/**
 * GET /api/bastyon/watchers — list summaries (seen ids omitted for size).
 */
router.get('/', (req, res) => {
  res.json({ watchers: watchers.listWatchers({ summaries: true }) });
});

router.post('/preview-text', (req, res) => {
  try {
    const { settings, metadata } = req.body || {};
    const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
    if (!isObject(settings) || !isObject(metadata)) {
      throw new PostCompositionError('Provide post settings and sample video metadata.');
    }
    const clean = {
      ...validatePostOptions(settings),
      defaultTags: watchers.normalizeTags(settings.defaultTags),
    };
    res.json(composePost(clean, metadata));
  } catch (err) {
    toError(res, err);
  }
});

/**
 * GET /api/bastyon/watchers/:id — full record + recent upload history.
 */
router.get('/:id', (req, res) => {
  const watcher = watchers.getWatcher(req.params.id);
  if (!watcher) return res.status(404).json({ error: 'Watcher not found.' });
  res.json({ watcher, uploadLog: watchers.getUploadLog(watcher.id) });
});

/**
 * POST /api/bastyon/watchers — create. First scheduled check seeds existing
 * videos (only future videos upload).
 */
router.post('/', (req, res) => {
  try {
    const body = req.body || {};
    const account = body.accountId ? getAccountById(body.accountId) : null;
    if (!account) return res.status(400).json({ error: 'Selected Bastyon account not found. Add it in Bastyon Uploader first.' });
    const created = watchers.createWatcher({ ...body, accountName: account.name });
    res.status(201).json({ success: true, watcher: created });
  } catch (err) {
    toError(res, err, 400);
  }
});

router.post('/:id/preview', trackWork(async (req, res) => {
  try {
    const watcher = watchers.getWatcher(req.params.id);
    if (!watcher) return res.status(404).json({ error: 'Watcher not found.' });
    const change = previews.analyze(watcher, req.body?.action, req.body?.patch);
    if (change.action === 'edit') validatePostOptions({ ...watcher, ...change.clean });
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
      validatePostOptions({ ...existing, ...change.clean });
      const plan = await previews.verify(req, existing, change, change.sourceChanged || change.keepReduced);
      if (body.accountId !== undefined) {
        const account = getAccountById(body.accountId);
        if (!account) return res.status(400).json({ error: 'Selected Bastyon account not found.' });
        body.accountName = account.name;
      }
      const updated = watchers.updateWatcher(existing.id, body, {
        version: existing.configVersion,
        apply: plan?.discovery ? watcher => applyAcceptedDiscovery(watcher, plan.discovery, plan.ranked) : undefined,
      });
      if (!updated) return res.status(404).json({ error: 'Watcher not found.' });
      res.json({ success: true, watcher: updated });
    });
  } catch (err) {
    toError(res, err);
  }
}));

/**
 * DELETE /api/bastyon/watchers/:id
 */
router.delete('/:id', trackWork(async (req, res) => previews.edit(req.params.id, async () => {
  const removed = watchers.deleteWatcher(req.params.id);
  if (!removed) return res.status(404).json({ error: 'Watcher not found.' });
  res.json({ success: true, message: 'Watcher removed.' });
})));

/**
 * POST /api/bastyon/watchers/:id/check — run a check immediately
 * (still respects vault lock, dedup, and the daily limit).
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
      res.json({ success: true, watcher: updated });
    });
  } catch (err) {
    toError(res, err);
  }
}));

registerWatcherJobRoutes(router, { store: watchers, kind: 'bastyon', lock: withBastyonWatcherLock, toError });

export default router;
