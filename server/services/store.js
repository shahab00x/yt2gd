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

export function beginTransfer(id, data) {
  store.mutate(transfers => {
    for (const [oldId, transfer] of Object.entries(transfers)) {
      if (transfer.url === data.url && ['paused_user', 'paused_quota'].includes(transfer.status)) {
        delete transfers[oldId];
      }
    }
    putTransfer(transfers, id, data);
  });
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
