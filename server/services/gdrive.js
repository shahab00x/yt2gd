import { google } from 'googleapis';
import { createReadStream, statSync, existsSync } from 'fs';
import { readdir } from 'fs/promises';
import { basename, join, sep, relative } from 'path';
import { loadSettings } from './settings.js';
import progressStream from 'progress-stream';
import {
  countFolderFiles,
  escapeDriveQueryValue,
  sanitizeDriveFileName,
  sanitizeDriveFolderName,
  selectFilesToDelete,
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

/**
 * Ensure the fixed auto-upload folder path for one watcher:
 *   yt2gd/auto-uploaded/<folderName>
 * Returns { id, name, parentId, webViewLink }.
 */
export async function ensureAutoUploadFolder(drive, folderName) {
  const safeName = sanitizeDriveFolderName(folderName);
  if (!safeName) throw new Error('Watcher name cannot be used as a Drive folder name.');
  const rootFolderId = await findOrCreateFolder(drive, 'yt2gd', null);
  const autoFolderId = await findOrCreateFolder(drive, 'auto-uploaded', rootFolderId);
  const folderId = await findOrCreateFolder(drive, safeName, autoFolderId);
  return {
    id: folderId,
    name: safeName,
    parentId: autoFolderId,
    webViewLink: `https://drive.google.com/drive/folders/${folderId}`,
  };
}

/**
 * List every file (including trashed=false filter) under a Drive folder,
 * following pagination. Returns folders too so callers can count only files.
 */
export async function listDriveFolderFiles(drive, folderId) {
  if (!folderId) return [];
  const files = [];
  let pageToken;
  do {
    const res = await drive.files.list({
      q: `'${escapeDriveQueryValue(folderId)}' in parents and trashed = false`,
      fields: 'nextPageToken, files(id, name, mimeType, size, createdTime, modifiedTime, webViewLink, trashed)',
      pageSize: 1000,
      pageToken,
      orderBy: 'createdTime desc',
      spaces: 'drive',
    });
    files.push(...(res.data.files || []));
    pageToken = res.data.nextPageToken;
  } while (pageToken);
  return files;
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

/** Permanently delete a Drive file by id (used by retention pruning). */
export async function deleteDriveFile(drive, fileId) {
  await withRetry(() => drive.files.delete({ fileId }));
}

/**
 * Enforce the watcher's keep count. Lists the folder, deletes the oldest
 * excess files, and returns { kept, deleted, errors, files }.
 */
export async function pruneDriveFolder(drive, folderId, keepFiles, { protectedFileIds = [] } = {}) {
  const files = await listDriveFolderFiles(drive, folderId);
  const toDelete = selectFilesToDelete(files, keepFiles, { protectedFileIds });
  const errors = [];
  let deleted = 0;

  for (const file of toDelete) {
    try {
      await deleteDriveFile(drive, file.id);
      deleted += 1;
      console.log(`🗑️ Auto-upload retention deleted "${file.name}" (${file.id})`);
    } catch (err) {
      console.error(`❌ Failed to delete old auto-upload "${file.name}":`, err.message);
      errors.push({ fileId: file.id, name: file.name, error: err.message });
    }
  }

  return {
    kept: Math.max(0, countFolderFiles(files) - deleted),
    deleted,
    errors,
    files,
  };
}

/**
 * Upload a single local file directly into an existing Drive folder.
 * Reuses the same retry/stream/abort behavior as the normal uploader.
 * Returns { id, name, webViewLink }.
 */
export async function uploadFileToDriveFolder(
  drive,
  filePath,
  folderId,
  remoteName,
  onProgress = null,
  abortSignal = null,
) {
  const fileSize = statSync(filePath).size;
  const fileName = sanitizeDriveFileName(remoteName) || basename(filePath);
  console.log(`⬆️  Auto-uploading "${fileName}" (${(fileSize / 1024 / 1024).toFixed(2)} MB)...`);

  try {
    const res = await withRetry(async () => {
      if (abortSignal?.aborted) throw new Error('Upload was cancelled by user.');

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

      const onAbort = () => {
        console.log(`🛑 Google Drive auto-upload cancelled for ${fileName}`);
        rawStream.destroy();
      };
      if (abortSignal) abortSignal.addEventListener('abort', onAbort);

      try {
        return await drive.files.create({
          uploadType: 'resumable',
          requestBody: {
            name: fileName,
            parents: [folderId],
          },
          media: { body },
          fields: 'id, name, webViewLink',
        }, {
          signal: abortSignal,
        });
      } finally {
        if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
      }
    });

    console.log(`✅ Auto-uploaded "${fileName}" → Drive ID: ${res.data.id}`);
    return res.data;
  } catch (err) {
    const isQuotaError = err.errors && err.errors.some(
      (e) => e.reason === 'storageQuotaExceeded' || e.message?.toLowerCase().includes('quota exceeded'),
    );
    if (isQuotaError) throw new Error('GOOGLE_DRIVE_QUOTA_EXCEEDED');
    if (abortSignal?.aborted) throw new Error('Upload was cancelled by user.');
    throw err;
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
