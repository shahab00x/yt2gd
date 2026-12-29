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
    (value.googleDrive === undefined || isRecord(value.googleDrive)) &&
    (value.cookieProfiles === undefined || (
      uniqueRecords(value.cookieProfiles, 'id', id => typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id)) &&
      value.cookieProfiles.every(profile => typeof profile.version === 'string' && /^[0-9a-f-]{36}$/.test(profile.version) &&
        typeof profile.name === 'string' && profile.name.trim().length > 0)
    )),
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
