import { DATA_DIR } from '../runtime-paths.js';
/**
 * Bastyon draft post store — persisted drafts in data/bastyon-drafts.json and
 * downloaded files in data/bastyon-staging/<draftId>/ (outside tmp/ so the
 * Dashboard's "Clear Tmp" never destroys pending posts).
 */

import {
  existsSync, rmSync, readdirSync,
  statSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { createJsonRepository, isRecord, uniqueRecords } from '../json-repository.js';
import { getDeliveryJob } from './watchers.js';

const repository = createJsonRepository({
  path: join(DATA_DIR, 'bastyon-drafts.json'),
  defaults: () => ({ drafts: [] }),
  validate: value => isRecord(value) && uniqueRecords(value.drafts),
});
export const STAGING_DIR = join(DATA_DIR, 'bastyon-staging');
export const prepareDrafts = repository.prepare;

export function listDrafts() {
  return repository.read().drafts;
}

export function getDraft(id) {
  return repository.read().drafts.find((d) => d.id === id) || null;
}

export function createDraft(data) {
  const now = Date.now();
  const draft = {
    id: `draft_${now}_${randomUUID().slice(0, 8)}`,
    status: data.status || 'draft',
    ...(data.jobId ? { jobId: data.jobId, watcherId: data.watcherId } : {}),
    sourceUrl: data.sourceUrl || '',
    ...(data.sourceMetadata ? { sourceMetadata: data.sourceMetadata } : {}),
    accountId: data.accountId || null,
    accountName: data.accountName || '',
    title: data.title || '',
    description: data.description || '',
    tags: data.tags || [],
    thumbnailUrl: data.thumbnailUrl || '',
    trimStart: '',
    trimEnd: '',
    transcode: data.transcode !== false,
    filePath: data.filePath || '',
    fileSize: data.fileSize || 0,
    txid: '',
    error: '',
    createdAt: now,
    updatedAt: now,
  };
  repository.mutate(store => { store.drafts.unshift(draft); });
  return draft;
}

export function updateDraft(id, patch) {
  return repository.mutate(store => {
    const draft = store.drafts.find(record => record.id === id);
    if (!draft) return false;
    if (patch.delivery) {
      patch = { ...patch, delivery: { ...patch.delivery, version: (draft.delivery?.version ?? 1) + 1 } };
    }
    return Object.assign(draft, patch, { updatedAt: Date.now() });
  }) || null;
}

export function draftDelivery(draft) {
  return draft.jobId ? getDeliveryJob(draft.watcherId, draft.jobId) : draft.delivery;
}

export function stagingRemovalBlocked(draft) {
  const delivery = draftDelivery(draft);
  return draft.status === 'publishing' || draft.jobId ||
    delivery?.mediaUrl || ['review', 'uploading', 'broadcasting'].includes(delivery?.phase);
}

export function deleteDraft(id) {
  const draft = repository.mutate(store => {
    const index = store.drafts.findIndex(record => record.id === id);
    if (index === -1) return false;
    return store.drafts.splice(index, 1)[0];
  });
  if (!draft) return false;
  // Remove staging files + the draft's staging folder
  try {
    if (existsSync(draft.filePath)) rmSync(draft.filePath, { force: true });
    const dir = draftStagingDir(id);
    if (existsSync(dir)) {
      const remaining = readdirSync(dir);
      if (remaining.length === 0) rmSync(dir, { recursive: true, force: true });
    }
  } catch (e) {
    console.warn(`⚠️ Failed to delete draft file ${draft.filePath}: ${e.message}`);
  }
  return true;
}

export function draftStagingDir(draftId) {
  return join(STAGING_DIR, draftId);
}

/** Directory size in bytes (recursive). */
function dirSize(p) {
  let total = 0;
  try {
    for (const entry of readdirSync(p, { withFileTypes: true })) {
      const full = join(p, entry.name);
      if (entry.isDirectory()) total += dirSize(full);
      else total += statSync(full).size;
    }
  } catch { /* ignore */ }
  return total;
}

/** Storage indicator payload: staging dir contents + size. */
export function stagingInfo() {
  let files = [];
  try {
    files = readdirSync(STAGING_DIR, { withFileTypes: true }).map((entry) => {
      const full = join(STAGING_DIR, entry.name);
      return {
        name: entry.name,
        isDir: entry.isDirectory(),
        size: entry.isDirectory() ? dirSize(full) : (statSync(full).size || 0),
      };
    });
  } catch { /* ignore */ }
  return { path: STAGING_DIR, size: dirSize(STAGING_DIR), files };
}

/**
 * Clear the staging directory and remove all non-published drafts (their local
 * files are required to publish). Returns the number of removed drafts.
 */
export function clearStaging() {
  const removed = repository.mutate(store => {
    const removable = store.drafts.filter(draft => draft.status !== 'published' && !stagingRemovalBlocked(draft));
    const ids = new Set(removable.map(draft => draft.id));
    store.drafts = store.drafts.filter(draft => !ids.has(draft.id));
    return removable;
  });
  for (const draft of removed) {
    try {
      rmSync(draftStagingDir(draft.id), { recursive: true, force: true });
    } catch {
      console.warn('[Bastyon] Could not clear a draft staging directory.');
    }
  }
  return removed.length;
}
