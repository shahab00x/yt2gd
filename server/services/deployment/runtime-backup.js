import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { withBinarySnapshotLock } from '../binary-updater.js';
import { BIN_DIR, DATA_DIR, DRIVE_DATA_DIR, LEGACY_SETTINGS_PATH, TMP_DIR } from '../runtime-paths.js';
import { snapshotState } from './staging.js';

export function snapshotRuntime(home, id) {
  return withBinarySnapshotLock(lock => snapshotState(home, id, {
    data: DATA_DIR,
    'settings.json': LEGACY_SETTINGS_PATH,
    ...(DRIVE_DATA_DIR === DATA_DIR ? {} : { 'drive-data': DRIVE_DATA_DIR }),
    'tmp-jobs': join(TMP_DIR, 'jobs'),
    bin: BIN_DIR,
  }, (from, to, options) => cp(from, to, { ...options, filter: source => source !== lock })));
}
