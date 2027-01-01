import { google } from 'googleapis';
import { createReadStream, statSync, existsSync } from 'fs';
import { readdir } from 'fs/promises';
import { basename, join, sep, relative } from 'path';
import { Readable } from 'node:stream';
import { loadSettings } from './settings.js';
import progressStream from 'progress-stream';
import {
  escapeDriveQueryValue,
  sanitizeDriveFileName,
  sanitizeDriveFolderName,
} from './gdrive-auto/helpers.js';

/**
 * Recursively get all files in a directory.
 */
async function getAllFiles(dirPath, fileList = []) {
  const stats = statSync(dirPath);
  if (stats.isFile()) {
    fileList.push(dirPath);
    return fileList;
  }
  const files = await readdir(dirPath);
  
  for (const file of files) {
    const filePath = join(dirPath, file);
    const stats = statSync(filePath);
    
    if (stats.isDirectory()) {
      await getAllFiles(filePath, fileList);
    } else if (stats.isFile()) {
      fileList.push(filePath);
    }
  }
  
  return fileList;
}

/**
 * Create an authorized Google Drive OAuth2 client from stored settings.
 */
function getAuthClient() {
  const settings = loadSettings();
  const { clientId, clientSecret, redirectUri, refreshToken } = settings.googleDrive || {};

  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error('Google Drive credentials are not configured. Please set them in Settings.');
  }

  const auth = new google.auth.OAuth2(clientId, clientSecret, redirectUri || 'http://localhost');
  auth.setCredentials({ refresh_token: refreshToken });
  return auth;
}

/** Create an authorized Drive client (shared by the manual and auto-upload paths). */
export function getDriveClient() {
  return google.drive({ version: 'v3', auth: getAuthClient() });
}

/**
 * Find or create a folder in Google Drive by name under a given parent.
 * @param {object} drive - Google Drive client instance.
 * @param {string} name - Folder name to find or create.
 * @param {string|null} parentId - Parent folder ID, or null for root.
 * @returns {Promise<string>} - The folder ID.
 */
async function findOrCreateFolder(drive, name, parentId = null) {
  const safeName = escapeDriveQueryValue(name);
  const query = [
    `name = '${safeName}'`,
    `mimeType = 'application/vnd.google-apps.folder'`,
    `trashed = false`,
    parentId ? `'${escapeDriveQueryValue(parentId)}' in parents` : `'root' in parents`
  ].join(' and ');

  const res = await drive.files.list({
    q: query,
    fields: 'files(id, name)',
    spaces: 'drive'
  });

  if (res.data.files.length > 0) {
    return res.data.files[0].id;
  }

  // Folder does not exist — create it
  const folderMeta = {
    name,
    mimeType: 'application/vnd.google-apps.folder',
    parents: parentId ? [parentId] : []
  };
  const created = await drive.files.create({
    requestBody: folderMeta,
    fields: 'id'
  });
  console.log(`📁 Created folder "${name}" (${created.data.id})`);
  return created.data.id;
}

export async function ensureYt2gdFolder(drive) {
  return (await ensureDriveFolder(drive, 'yt2gd', null)).id;
}

export async function findDriveFolder(drive, name, parentId) {
  const parent = parentId ? `'${escapeDriveQueryValue(parentId)}' in parents` : `'root' in parents`;
  const files = await completeDriveList(drive, { q: [
    parent, `name = '${escapeDriveQueryValue(name)}'`,
    `mimeType = '${folderMime}'`, 'trashed = false',
  ].join(' and ') });
  if (files.length > 1) throw driveError('DRIVE_FOLDER_AMBIGUOUS', `More than one "${name}" folder exists in Google Drive.`);
  return files[0] || null;
}

export async function ensureDriveFolder(drive, name, parentId) {
  const existing = await findDriveFolder(drive, name, parentId);
  if (existing) return existing;
  const { data } = await drive.files.create({
    requestBody: {
      name, mimeType: folderMime,
      parents: parentId ? [parentId] : [],
    },
    fields: driveFields,
  }, { retry: false });
  if (!data?.id || data.mimeType !== folderMime) {
    throw driveError('DRIVE_FOLDER_CREATE_UNCONFIRMED', `Google Drive did not confirm creation of the "${name}" folder.`, 502);
  }
  return data;
}

export async function createDriveTextFile(drive, name, parentId, content) {
  const { data } = await drive.files.create({
    requestBody: { name, mimeType: 'text/markdown', parents: [parentId] },
    media: { mimeType: 'text/markdown', body: Readable.from([content]) },
    fields: driveFields,
  }, { retry: false });
  if (!data?.id) throw driveError('DRIVE_CREATE_UNCONFIRMED', `Google Drive did not confirm creation of "${name}".`, 502);
  return data;
}

export async function downloadDriveTextFile(drive, fileId, maxBytes) {
  const { data } = await drive.files.get({ fileId, alt: 'media' }, { responseType: 'stream' });
  const chunks = [];
  let size = 0;
  for await (const chunk of data) {
    size += chunk.length;
    if (size > maxBytes) {
      data.destroy?.();
      throw driveError('DRIVE_INPUT_TOO_LARGE', 'A Google Drive input file exceeds the allowed size.', 413);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Ensure a directory path exists on Google Drive, creating subfolders as needed.
 * @param {object} drive - Google Drive client instance.
 * @param {string} relativePath - The path relative to root (e.g. "Season 1/Episodes").
 * @param {string} rootParentId - The starting parent folder ID.
 * @param {object} folderCache - Cache for folder IDs to avoid redundant API calls.
 */
async function ensureFolderStructure(drive, relativePath, rootParentId, folderCache) {
  if (!relativePath || relativePath === '.' || relativePath === '/') {
    return rootParentId;
  }

  const parts = relativePath.split('/').filter(p => p);
  let currentParentId = rootParentId;
  let pathAcc = "";

  for (const part of parts) {
    pathAcc = pathAcc ? `${pathAcc}/${part}` : part;
    if (folderCache[pathAcc]) {
      // console.log(`  📁 Folder cache hit: ${pathAcc}`);
      currentParentId = folderCache[pathAcc];
    } else {
      console.log(`  📂 Ensuring subfolder exists: ${pathAcc}`);
      currentParentId = await findOrCreateFolder(drive, part, currentParentId);
      folderCache[pathAcc] = currentParentId;
    }
  }
  return currentParentId;
}

/**
 * Get the "Month_Day" date folder name for today.
 * e.g. "May_1"
 */
export function getTodayFolderName() {
  const now = new Date();
  const month = now.toLocaleString('en-US', { month: 'long' });
  const day = now.getDate();
  return `${month}_${day}`;
}

/**
 * Helper to retry an async function with exponential backoff.
 * @param {Function} fn - The async function to retry.
 */
async function withRetry(fn, maxRetries = 3, initialDelay = 1000) {
  let lastError;
  for (let i = 0; i < maxRetries; i++) {
    try {
      return await fn(i); // Pass the attempt index if needed
    } catch (err) {
      lastError = err;
      const isQuotaError = err.errors && err.errors.some(e => e.reason === 'storageQuotaExceeded' || e.message?.toLowerCase().includes('quota exceeded'));
      if (isQuotaError) throw err; // Don't retry quota errors
      
      if (i < maxRetries - 1) {
        const delay = initialDelay * Math.pow(2, i);
        console.warn(`⚠️ Upload failed (attempt ${i + 1}/${maxRetries}), retrying in ${delay}ms... Error: ${err.message}`);
        await new Promise(res => setTimeout(res, delay));
      }
    }
  }
  throw lastError;
}

const folderMime = 'application/vnd.google-apps.folder';
const driveFields = 'id, name, mimeType, size, createdTime, modifiedTime, webViewLink, parents, trashed, appProperties';

function driveError(code, message, statusCode = 409) {
  return Object.assign(new Error(message), { code, statusCode });
}

async function completeDriveList(drive, query) {
  const files = [];
  const observed = new Set();
  let pageToken;
  do {
    const { data } = await drive.files.list({
      ...query, pageToken, pageSize: 1000, spaces: 'drive',
      fields: `nextPageToken, incompleteSearch, files(${driveFields})`,
    });
    if (!Array.isArray(data?.files) || data.incompleteSearch ||
        (data.nextPageToken != null && typeof data.nextPageToken !== 'string') ||
        (data.nextPageToken && observed.has(data.nextPageToken))) {
      throw driveError('DRIVE_LIST_INCOMPLETE', 'Drive returned an incomplete listing.', 502);
    }
    files.push(...data.files);
    pageToken = data.nextPageToken;
    observed.add(pageToken);
  } while (pageToken);
  return files;
}

async function namedAutoParent(drive, name, parentId, create, beforeWrite) {
  const files = await completeDriveList(drive, { q: [
    `'${escapeDriveQueryValue(parentId)}' in parents`,
    `name = '${escapeDriveQueryValue(name)}'`, `mimeType = '${folderMime}'`, 'trashed = false',
  ].join(' and ') });
  if (files.length > 1 || (!files.length && !create)) {
    throw driveError('DESTINATION_UNAVAILABLE', 'The Drive auto-upload parent is absent or ambiguous.');
  }
  if (files.length === 1) {
    if (!files[0]?.id) throw driveError('DESTINATION_UNAVAILABLE', 'Drive did not identify the auto-upload parent.');
    return files[0].id;
  }
  return (await createAutoFolder(drive, name, parentId, beforeWrite)).id;
}

async function createAutoFolder(drive, name, parentId, beforeWrite) {
  beforeWrite();
  const { data } = await drive.files.create({
    requestBody: { name, mimeType: folderMime, parents: [parentId] },
    fields: driveFields,
  }, { retry: false });
  if (!data?.id) throw driveError('DESTINATION_UNKNOWN', 'Drive did not confirm the folder creation.', 502);
  return data;
}

async function autoParent(drive, create, beforeWrite = () => {}) {
  const root = await namedAutoParent(drive, 'yt2gd', 'root', create, beforeWrite);
  return namedAutoParent(drive, 'auto-uploaded', root, create, beforeWrite);
}

/** Create a dedicated destination. A same-name folder can belong to anyone. */
export async function ensureAutoUploadFolder(drive, folderName, { beforeWrite = () => {} } = {}) {
  const name = sanitizeDriveFolderName(folderName);
  if (!name) throw driveError('DESTINATION_UNAVAILABLE', 'The watcher name cannot be used as a Drive folder name.');
  const parentId = await autoParent(drive, true, beforeWrite);
  const data = await createAutoFolder(drive, name, parentId, beforeWrite);
  return { ...data, name, parentId, webViewLink: data.webViewLink || `https://drive.google.com/drive/folders/${data.id}` };
}

export async function readPinnedDriveFolder(drive, id, pinnedParent) {
  try {
    const parentId = pinnedParent || await autoParent(drive, false);
    const { data } = await drive.files.get({ fileId: id, fields: driveFields });
    if (data?.id !== id || data.mimeType !== folderMime || data.trashed !== false ||
        !Array.isArray(data.parents) || data.parents.length !== 1 || data.parents[0] !== parentId) throw new Error();
    return { ...data, parentId };
  } catch {
    throw driveError('DESTINATION_UNAVAILABLE', 'The pinned Drive folder is missing, moved or inaccessible. Choose a new destination explicitly.');
  }
}

export async function listDriveFolderFiles(drive, folderId) {
  return completeDriveList(drive, { q: `'${escapeDriveQueryValue(folderId)}' in parents and trashed = false` });
}

export async function readDriveFile(drive, fileId) {
  const { data, headers } = await drive.files.get({ fileId, fields: driveFields });
  return { ...data, etag: headers?.get?.('etag') || headers?.etag };
}

export async function tagDriveFile(drive, fileId, appProperties) {
  const { data } = await drive.files.update({
    fileId, requestBody: { appProperties }, fields: driveFields,
  }, { retry: false });
  return data;
}

export async function trashDriveFile(drive, fileId, etag) {
  const { data } = await drive.files.update({
    fileId, requestBody: { trashed: true }, fields: 'id, trashed',
  }, { retry: false, ...(etag ? { headers: { 'If-Match': etag } } : {}) });
  if (data?.id !== fileId || data.trashed !== true) throw driveError('TRASH_UNCONFIRMED', 'Drive did not confirm the trash operation.', 502);
  return data;
}

/** Rename an existing Drive folder (watcher rename). */
export async function renameDriveFolder(drive, folderId, newName) {
  const safeName = sanitizeDriveFolderName(newName);
  if (!safeName) throw new Error('New watcher name cannot be used as a Drive folder name.');
  const res = await drive.files.update({
    fileId: folderId,
    requestBody: { name: safeName },
    fields: 'id, name, webViewLink',
  });
  return res.data;
}

/** Upload one watcher file. A lost response must be reconciled before retrying. */
export async function uploadFileToDriveFolder(
  drive, filePath, folderId, remoteName, onProgress = null, abortSignal = null,
  { beforeWrite = () => {}, appProperties } = {},
) {
  if (abortSignal?.aborted) throw new Error('Upload was cancelled by user.');
  beforeWrite();
  const fileSize = statSync(filePath).size;
  const name = sanitizeDriveFileName(remoteName) || basename(filePath);
  const stream = createReadStream(filePath);
  let body = stream;
  if (onProgress) {
    const progress = progressStream({ length: fileSize, time: 500 });
    progress.on('progress', ({ transferred, length, speed, percentage }) => {
      onProgress({ uploaded: transferred, total: length, speed, percent: percentage });
    });
    stream.on('error', err => progress.destroy(err));
    body = stream.pipe(progress);
  }
  const onAbort = () => stream.destroy();
  abortSignal?.addEventListener('abort', onAbort, { once: true });
  try {
    const { data } = await drive.files.create({
      uploadType: 'resumable',
      requestBody: { name, parents: [folderId], appProperties },
      media: { body }, fields: driveFields,
    }, { signal: abortSignal, retry: false });
    return data;
  } catch (err) {
    if (err.errors?.some(e => e.reason === 'storageQuotaExceeded' || e.message?.toLowerCase().includes('quota exceeded'))) {
      throw new Error('GOOGLE_DRIVE_QUOTA_EXCEEDED');
    }
    throw err;
  } finally {
    abortSignal?.removeEventListener('abort', onAbort);
    stream.destroy();
  }
}

/**
 * Upload a local file to Google Drive under yt2gd/Month_Day/.
 * @param {string} filePath - Absolute path to the local file.
 * @param {function} onProgress - Called with { uploaded, total, speed, percent }
 * @param {AbortSignal} abortSignal - Optional signal to abort the upload.
 * @returns {Promise<object>} - Uploaded file metadata { id, name, webViewLink }.
 */
export async function uploadToGDrive(filePath, onProgress = null, abortSignal = null) {
  const auth = getAuthClient();
  const drive = google.drive({ version: 'v3', auth });

  // Ensure yt2gd root folder exists
  const rootFolderId = await findOrCreateFolder(drive, 'yt2gd', null);

  // Ensure today's date subfolder exists
  const dateFolderName = getTodayFolderName();
  const dateFolderId = await findOrCreateFolder(drive, dateFolderName, rootFolderId);

  const fileSize = statSync(filePath).size;
  const fileName = basename(filePath);

  console.log(`⬆️  Uploading "${fileName}" (${(fileSize / 1024 / 1024).toFixed(2)} MB)...`);

  try {
    const res = await withRetry(async (attempt) => {
      // Re-create the stream on every attempt to avoid "stream ended" errors
      const prog = progressStream({ length: fileSize, time: 500 });
      prog.on('progress', (data) => {
        if (onProgress) {
          onProgress({
            uploaded: data.transferred,
            total: data.length,
            speed: data.speed,
            percent: data.percentage,
          });
        }
      });

      const rawStream = createReadStream(filePath);
      const body = rawStream.pipe(prog);

      // Handle abort during upload
      const onAbort = () => {
        console.log(`🛑 Google Drive upload cancelled for ${fileName}`);
        rawStream.destroy();
      };
      if (abortSignal) abortSignal.addEventListener('abort', onAbort);

      try {
        return await drive.files.create({
          uploadType: 'resumable',
          requestBody: {
            name: fileName,
            parents: [dateFolderId]
          },
          media: {
            body,
          },
          fields: 'id, name, webViewLink'
        }, {
          signal: abortSignal
        });
      } finally {
        if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
      }
    });

    console.log(`✅ Uploaded "${fileName}" → Drive ID: ${res.data.id}`);
    return res.data;
  } catch (err) {
    const isQuotaError = err.errors && err.errors.some(e => e.reason === 'storageQuotaExceeded' || e.message?.toLowerCase().includes('quota exceeded'));
    if (isQuotaError) {
      throw new Error('GOOGLE_DRIVE_QUOTA_EXCEEDED');
    }
    if (abortSignal?.aborted) throw new Error('Upload was cancelled by user.');
    throw err;
  }
}

/**
 * Upload a local folder to Google Drive as a folder with individual files.
 * @param {string} dirPath - Absolute path to the local folder.
 * @param {string} folderName - Name for the Drive folder.
 * @param {function} onProgress - Called with { uploaded, total, speed, percent, currentFile }
 * @param {AbortSignal} abortSignal - Optional signal to abort the upload.
 * @returns {Promise<object>} - Uploaded folder metadata { id, name, webViewLink }.
 */
export async function uploadFolderToGDrive(dirPath, folderName, onProgress = null, abortSignal = null, specificFiles = null) {
  const auth = getAuthClient();
  const drive = google.drive({ version: 'v3', auth });

  // Ensure yt2gd root folder exists
  const rootFolderId = await findOrCreateFolder(drive, 'yt2gd', null);

  // Ensure today's date subfolder exists
  const dateFolderName = getTodayFolderName();
  const dateFolderId = await findOrCreateFolder(drive, dateFolderName, rootFolderId);

  // Find or create the torrent folder (reuses existing folder across batches)
  const torrentFolderId = await findOrCreateFolder(drive, folderName, dateFolderId);
  const torrentFolderData = { id: torrentFolderId, name: folderName };

  // Recursively get all files in the directory if specificFiles is not provided
  const allFilePaths = specificFiles || await getAllFiles(dirPath);
  console.log(`📂 Found ${allFilePaths.length} files to upload`);
  const totalFiles = allFilePaths.length;
  let uploadedFiles = 0;
  let totalSize = 0;
  const fileSizes = {};
  // Calculate total size
  for (const filePath of allFilePaths) {
    try {
      const stats = statSync(filePath);
      totalSize += stats.size;
      fileSizes[filePath] = stats.size;
    } catch (_) {}
  }

  console.log(`📊 Total size to upload: ${(totalSize / 1024 / 1024).toFixed(2)} MB`);

  let totalUploaded = 0;
  const startTime = Date.now();
  const folderCache = {}; // Cache for subfolder IDs

  // Upload each file
  for (const filePath of allFilePaths) {
    if (abortSignal?.aborted) {
      throw new Error('Upload was cancelled by user.');
    }

    if (!existsSync(filePath)) {
      console.warn(`⚠️ File not found on disk, skipping upload: ${filePath}`);
      if (fileSizes[filePath] !== undefined) {
        totalSize -= fileSizes[filePath];
      }
      continue;
    }

    const stats = statSync(filePath);
    const fileSize = stats.size;
    
    // Get relative path for the filename (preserve directory structure)
    const rel = relative(dirPath, filePath);
    const relativePath = rel.replace(/\\/g, '/'); // Normalize to forward slashes for Drive
    const pathParts = relativePath.split('/').filter(p => p);
    const fileName = pathParts.length > 0 ? pathParts.pop() : basename(filePath);
    const subPath = pathParts.join('/'); // The rest is the folder path
    
    // Ensure the subfolder structure exists on Drive
    const targetFolderId = await ensureFolderStructure(drive, subPath, torrentFolderId, folderCache);

    console.log(`⬆️  Uploading "${relativePath}" (${(fileSize / 1024 / 1024).toFixed(2)} MB) [${uploadedFiles + 1}/${totalFiles}]`);

    try {
      await withRetry(async (attempt) => {
        // Re-create the stream on every attempt
        const prog = progressStream({ length: fileSize, time: 500 });
        prog.on('progress', (data) => {
          if (onProgress) {
            const currentFileUploaded = data.transferred;
            const uploadedSoFar = totalUploaded + currentFileUploaded;
            const speed = data.speed;
            const percent = (uploadedSoFar / totalSize) * 100;
            onProgress({
              uploaded: uploadedSoFar,
              total: totalSize,
              speed,
              percent,
              currentFile: relativePath,
              currentFileProgress: (data.transferred / fileSize) * 100
            });
          }
        });

        const rawStream = createReadStream(filePath);
        const body = rawStream.pipe(prog);

        const onAbort = () => {
          console.log(`🛑 Upload cancelled for ${relativePath}`);
          rawStream.destroy();
        };
        if (abortSignal) abortSignal.addEventListener('abort', onAbort);

        try {
          return await drive.files.create({
            uploadType: 'resumable',
            requestBody: {
              name: fileName,
              parents: [targetFolderId]
            },
            media: {
              body,
            },
            fields: 'id'
          }, {
            signal: abortSignal
          });
        } finally {
          if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
        }
      });

      console.log(`✅ Uploaded "${relativePath}" successfully`);
      uploadedFiles++;
      totalUploaded += fileSize;
      
      if (onProgress) {
        const speed = totalUploaded / ((Date.now() - startTime) / 1000);
        onProgress({
          uploaded: totalUploaded,
          total: totalSize,
          speed,
          percent: (totalUploaded / totalSize) * 100,
          currentFile: relativePath,
          currentFileProgress: 100
        });
      }
    } catch (err) {
      console.error(`❌ Failed to upload "${relativePath}":`, err.message);
      
      // Check for Google Drive Quota Exceeded error
      const isQuotaError = err.errors && err.errors.some(e => e.reason === 'storageQuotaExceeded' || e.message?.toLowerCase().includes('quota exceeded'));
      
      if (isQuotaError) {
        throw new Error('GOOGLE_DRIVE_QUOTA_EXCEEDED');
      }

      if (abortSignal?.aborted) throw new Error('Upload was cancelled by user.');
      throw err;
    }
  }

  console.log(`✅ Uploaded ${uploadedFiles} files to folder "${folderName}"`);
  return torrentFolderData;
}
