import { join } from 'node:path';
import { DATA_DIR } from './runtime-paths.js';
import { createJsonRepository, isId, isRecord } from './json-repository.js';

const store = createJsonRepository({
  path: join(DATA_DIR, 'transfers.json'),
  defaults: () => ({}),
  validate: value => isRecord(value) && Object.entries(value).every(([id, record]) =>
    isId(id) && isRecord(record) && (record.id === undefined || record.id === id),
  ),
});

export const prepareTransfers = store.prepare;
export const getTransfers = store.read;

function putTransfer(transfers, id, data) {
  const existing = Object.hasOwn(transfers, id) ? transfers[id] : undefined;
  Object.defineProperty(transfers, id, {
    value: { ...existing, ...data, id, updatedAt: Date.now() },
    writable: true, configurable: true, enumerable: true,
  });
}

export function getTransfer(id) {
  const transfers = store.read();
  return Object.hasOwn(transfers, id) ? transfers[id] : null;
}

export function beginTransfer(id, data) {
  return saveTransfer(id, data);
}

export function saveTransfer(id, data) {
  store.mutate(transfers => { putTransfer(transfers, id, data); });
}

export function deleteTransfer(id) {
  store.mutate(transfers => {
    if (!Object.hasOwn(transfers, id)) return false;
    delete transfers[id];
  });
}

export function updateTransferStatus(id, status, extra = {}) {
  saveTransfer(id, { status, ...extra });
}

export function recoverTransfers(tempJobs) {
  store.mutate(transfers => {
    let changed = false;
    for (const [id, record] of Object.entries(transfers)) {
      if (!record.owner || !record.tempId || ['paused_user', 'paused_quota', 'interrupted'].includes(record.status)) continue;
      const job = tempJobs.get(record.tempId);
      if (job?.state === 'ready' || job?.state === 'terminal') {
        delete transfers[id];
      } else {
        const confirmed = job?.confirmedBatch >= (record.batch || 1);
        const canResume = job && (confirmed || (record.status === 'downloading' && record.torrentMode === 'folder' &&
          typeof record.url === 'string' && record.url.startsWith('magnet:?')));
        if (canResume) {
          putTransfer(transfers, id, { status: 'paused_user',
            ...(confirmed ? { nextBatchIndex: job.confirmedBatch, batchState: 'confirmed' } : {}) });
          tempJobs.mark(job.id, 'paused');
        } else {
          putTransfer(transfers, id, { status: 'interrupted', error: 'Transfer interrupted. Review existing files before continuing.' });
        }
      }
      changed = true;
    }
    return changed;
  });
}
