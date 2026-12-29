import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'fs';
import { join } from 'path';
import { DATA_DIR, LEGACY_SETTINGS_PATH } from './runtime-paths.js';

const SETTINGS_PATH = join(DATA_DIR, 'settings.json');

export function migrateLegacySettings() {
  if (existsSync(LEGACY_SETTINGS_PATH) && !existsSync(SETTINGS_PATH)) {
    try {
      mkdirSync(DATA_DIR, { recursive: true });
      renameSync(LEGACY_SETTINGS_PATH, SETTINGS_PATH);
    } catch (err) {
      console.warn('Could not migrate settings.json:', err.message);
    }
  }
}

const DEFAULT_SETTINGS = {
  users: [],
  googleDrive: {
    clientId: '',
    clientSecret: '',
    redirectUri: '',
    refreshToken: ''
  },
  torrentBatchSizeGB: 12
};

/**
 * Load settings from disk. Returns defaults if file doesn't exist.
 */
export function loadSettings() {
  const path = existsSync(SETTINGS_PATH) ? SETTINGS_PATH : LEGACY_SETTINGS_PATH;
  if (!existsSync(path)) {
    return DEFAULT_SETTINGS;
  }
  try {
    const raw = readFileSync(path, 'utf-8');
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_SETTINGS, ...parsed };
  } catch (e) {
    console.error('Failed to parse settings.json, using defaults.', e.message);
    return DEFAULT_SETTINGS;
  }
}

/**
 * Save settings to disk.
 */
export function saveSettings(data) {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(SETTINGS_PATH, JSON.stringify(data, null, 2), 'utf-8');
}

/**
 * Update only the Google Drive credentials portion of settings.
 */
export function updateGdriveSettings(gdriveConfig) {
  const settings = loadSettings();
  settings.googleDrive = { ...settings.googleDrive, ...gdriveConfig };
  saveSettings(settings);
}

/**
 * Update the path to the saved cookies.txt file.
 */
export function updateCookiesPath(cookiesPath) {
  const settings = loadSettings();
  settings.cookiesPath = cookiesPath;
  saveSettings(settings);
}
/**
 * Update the torrent batch size limit.
 */
export function updateBatchSize(sizeGB) {
  const settings = loadSettings();
  settings.torrentBatchSizeGB = parseFloat(sizeGB) || 12;
  saveSettings(settings);
}
