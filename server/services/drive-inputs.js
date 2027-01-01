import { basename } from 'node:path';
import { tempJobs, verifiedTemporaryPath } from './temp-jobs.js';
import { downloadFile } from './downloader.js';
import { driveConfigured, syncDriveCookies } from './drive-cookie-sync.js';
import {
  createDriveTextFile, downloadDriveTextFile, ensureYt2gdFolder, findDriveFolder,
  getDriveClient, listDriveFolderFiles, readDriveFile, trashDriveFile,
  uploadFolderToGDrive, uploadToGDrive,
} from './gdrive.js';
import { work } from './deployment/drain.js';
import { redactTransportText } from './transport-text.js';

const REQUEST_LIMIT = 16 * 1024;
const POLL_INTERVAL = 60_000;
const readmeName = 'README.md';
const readmeContent = `# yt2gd Google Drive folders

yt2gd checks this folder every minute while Google Drive is configured. The folders below are optional; create them only if you want to use the corresponding feature.

## Cookies (optional)

Create a folder named \`cookies\` and put one or more Netscape-format YouTube \`.txt\` cookie files in it. yt2gd checks for newer Drive copies and uses them across YouTube downloads and background watchers, including Bastyon Auto and Google Drive Auto. Files are compared by name with matching cookies uploaded in the app; a newer Drive file is synced, while a newer app upload remains in use. Cookie files are not deleted from Drive.

If \`cookies\` is absent, yt2gd uses cookie profiles uploaded through the app.

## Requests (optional)

Create a folder named \`requests\` and add one \`.txt\` file per YouTube request. Use one link on the first line, followed by optional type and quality lines:

\`\`\`text
https://www.youtube.com/watch?v=VIDEO_ID
<video>
<1080>
\`\`\`

Use \`<audio>\` for audio, and a quality such as \`<480>\`, \`<720>\`, or \`<1080>\`; type and quality may appear in either order. Omit either line for the default (video, best quality). yt2gd downloads and uploads each valid request to its usual dated folder, then moves the request file to Drive trash after a confirmed upload. Failed or invalid requests are left in place.

Neither optional folder is created automatically. The README is created automatically if missing.
`;

let cycleRunning = false;

function isYouTubeUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.port &&
      (url.hostname === 'youtu.be' || url.hostname === 'youtube.com' || url.hostname.endsWith('.youtube.com'));
  } catch {
    return false;
  }
}

export function parseDriveRequest(content) {
  if (typeof content !== 'string' || Buffer.byteLength(content) > REQUEST_LIMIT) {
    throw new Error('Request file is empty or exceeds 16 KiB.');
  }
  const [first = '', ...rest] = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  const url = first.trim();
  if (!isYouTubeUrl(url)) throw new Error('The first line must be a valid YouTube link.');
  let format = 'video';
  let quality = 'best';
  for (const raw of rest) {
    const line = raw.trim().replace(/^<|>$/g, '').toLowerCase();
    if (!line) continue;
    if (line === 'video' || line === 'audio') {
      format = line;
    } else if (line === 'best' || line === 'worst' || /^(?:144|240|360|480|720|1080|1440|2160|4320)$/.test(line)) {
      quality = line;
    } else {
      throw new Error(`Unsupported request option "${raw.trim()}".`);
    }
  }
  return { url, format, quality };
}

async function ensureReadme(drive) {
  const rootId = await ensureYt2gdFolder(drive);
  const files = await listDriveFolderFiles(drive, rootId);
  if (!files.some(file => file.name?.toLowerCase() === readmeName.toLowerCase() &&
      file.mimeType !== 'application/vnd.google-apps.folder')) {
    await createDriveTextFile(drive, readmeName, rootId, readmeContent);
  }
  return rootId;
}

export async function processDriveRequestFile(drive, file, {
  download = downloadFile, upload = uploadToGDrive, uploadFolder = uploadFolderToGDrive,
  readText = downloadDriveTextFile, inspect = readDriveFile, trash = trashDriveFile,
} = {}) {
  const current = await inspect(drive, file.id);
  if (current.trashed || current.mimeType === 'application/vnd.google-apps.folder') return false;
  const request = parseDriveRequest(await readText(drive, file.id, REQUEST_LIMIT));
  const temp = tempJobs.create(`drive-request:${file.id}`, { kind: 'drive-request', reference: file.id });
  const release = tempJobs.take(temp.id, true);
  try {
    const result = await download(request.url, request.format, request.quality, null, null, null,
      false, false, null, 0, 'original', { outputDir: temp.directory });
    const outputPath = typeof result === 'string' ? result : result?.zipPath || result?.downloadDir;
    if (!outputPath) throw new Error('The request download produced no output.');
    const output = verifiedTemporaryPath(outputPath, temp.directory, { tree: true });
    if (output.isDirectory()) {
      const folderName = result?.torrentName || basename(outputPath);
      await uploadFolder(outputPath, folderName);
    } else {
      await upload(outputPath);
    }
    await trash(drive, file.id, current.etag);
    return true;
  } finally {
    try {
      tempJobs.mark(temp.id, 'terminal');
    } finally {
      release();
    }
  }
}

export async function runDriveInputCycle({
  getDrive = getDriveClient, processFile = processDriveRequestFile, downloadOptions = {},
} = {}) {
  if (cycleRunning || !driveConfigured()) return { skipped: true };
  const leave = work.enter();
  if (!leave) return { skipped: true };
  cycleRunning = true;
  try {
    const drive = getDrive();
    const rootId = await ensureReadme(drive);
    try {
      await syncDriveCookies({ drive, force: true });
    } catch (error) {
      console.warn(`[Drive cookies] Sync failed; using available server cookie profiles: ${error.message}`);
    }
    const folder = await findDriveFolder(drive, 'requests', rootId);
    if (!folder) return { processed: 0 };
    const files = await listDriveFolderFiles(drive, folder.id);
    let processed = 0;
    for (const file of files.filter(item => item.mimeType !== 'application/vnd.google-apps.folder' && /\.txt$/i.test(item.name || ''))) {
      try {
        if (await processFile(drive, file, downloadOptions)) processed++;
      } catch (error) {
        console.error(`[Drive requests] Could not process a request file: ${redactTransportText(error.message).slice(0, 500)}`);
      }
    }
    return { processed };
  } finally {
    cycleRunning = false;
    leave();
  }
}

export function startDriveInputScheduler() {
  const tick = () => {
    void runDriveInputCycle().catch(error => {
      console.error(`[Google Drive inputs] Sync failed: ${error.message}`);
    });
  };
  tick();
  const timer = setInterval(tick, POLL_INTERVAL);
  return () => clearInterval(timer);
}
