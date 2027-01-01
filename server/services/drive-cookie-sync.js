import {
  downloadDriveTextFile, findDriveFolder, getDriveClient, listDriveFolderFiles,
} from './gdrive.js';
import { loadSettings } from './settings.js';
import { markDriveProfilesAvailable, syncDriveCookieProfile } from './cookie-profiles.js';
import { redactTransportText } from './transport-text.js';

const COOKIE_LIMIT = 5 * 1024 * 1024;
const POLL_INTERVAL = 60_000;
let lastSync = 0;
let syncPromise = null;

export function invalidateDriveCookieSync() {
  lastSync = 0;
}

export function driveConfigured(settings = loadSettings()) {
  const drive = settings.googleDrive || {};
  return Boolean(drive.clientId && drive.clientSecret && drive.refreshToken);
}

export async function syncDriveCookies({ drive = null, force = false } = {}) {
  if (!driveConfigured()) return [];
  if (!force && Date.now() - lastSync < POLL_INTERVAL) return [];
  if (syncPromise) return syncPromise;
  syncPromise = (async () => {
    const client = drive || getDriveClient();
    const root = await findDriveFolder(client, 'yt2gd');
    if (!root) {
      markDriveProfilesAvailable([]);
      return [];
    }
    const folder = await findDriveFolder(client, 'cookies', root.id);
    if (!folder) {
      markDriveProfilesAvailable([]);
      return [];
    }
    const files = await listDriveFolderFiles(client, folder.id);
    const available = [];
    for (const file of files.filter(item => item.mimeType !== 'application/vnd.google-apps.folder' && /\.txt$/i.test(item.name || ''))) {
      if (!file.id || !file.modifiedTime) continue;
      try {
        const text = await downloadDriveTextFile(client, file.id, COOKIE_LIMIT);
        const id = syncDriveCookieProfile({
          fileId: file.id, fileName: file.name, modifiedTime: file.modifiedTime, text,
        });
        if (id) available.push(id);
      } catch (error) {
        const cached = loadSettings().cookieProfiles?.find(profile => profile.source === 'drive' &&
          (profile.driveFileId === file.id || profile.sourceFileName?.toLowerCase() === file.name.toLowerCase()));
        if (cached) available.push(cached.id);
        console.warn(`[Drive cookies] Could not sync a file: ${redactTransportText(error.message).slice(0, 500)}`);
      }
    }
    markDriveProfilesAvailable(available);
    return available;
  })();
  try {
    return await syncPromise;
  } finally {
    lastSync = Date.now();
    syncPromise = null;
  }
}
