import { join } from 'node:path';
import { DATA_DIR, LEGACY_SETTINGS_PATH } from './runtime-paths.js';
import { createJsonRepository, isRecord, uniqueRecords } from './json-repository.js';

const DEFAULT_SETTINGS = {
  users: [],
  googleDrive: {
    clientId: '',
    clientSecret: '',
    redirectUri: '',
    refreshToken: '',
  },
  torrentBatchSizeGB: 12,
};

const settings = createJsonRepository({
  path: join(DATA_DIR, 'settings.json'),
  defaults: () => structuredClone(DEFAULT_SETTINGS),
  validate: value => isRecord(value) &&
    (value.users === undefined || (
      uniqueRecords(value.users, 'username', name => typeof name === 'string' && name.length > 0) &&
      value.users.every(user => typeof user.passwordHash === 'string')
    )) &&
    (value.googleDrive === undefined || isRecord(value.googleDrive)),
});

export function migrateLegacySettings() {
  if (settings.readExisting() === undefined) {
    const legacy = settings.readLegacy(LEGACY_SETTINGS_PATH);
    if (legacy !== undefined) settings.migrate(legacy);
  }
  settings.prepare();
}

export function loadSettings() {
  const saved = settings.readExisting() ?? settings.readLegacy(LEGACY_SETTINGS_PATH);
  return { ...structuredClone(DEFAULT_SETTINGS), ...saved };
}

export function updateSettings(change) {
  if (settings.readExisting() === undefined) migrateLegacySettings();
  return settings.mutate(change);
}

export function updateGdriveSettings(gdriveConfig, batchSizeGB) {
  updateSettings(saved => {
    saved.googleDrive = { ...saved.googleDrive, ...gdriveConfig };
    if (batchSizeGB !== undefined) saved.torrentBatchSizeGB = parseFloat(batchSizeGB) || 12;
  });
}

export function updateCookiesPath(cookiesPath) {
  updateSettings(saved => { saved.cookiesPath = cookiesPath; });
}
