import { trackWork } from '../services/deployment/drain.js';
import { Router } from 'express';
import { existsSync, statSync, readdirSync } from 'fs';
import { join } from 'path';
import { execFile } from 'child_process';
import { requireAuth } from './auth.js';
import { TMP_DIR, clearTmp } from '../services/downloader.js';
import { getDiskUsage, getDirSize } from '../services/system_utils.js';
import { uploadFolderToGDrive } from '../services/gdrive.js';

import { BIN_DIR } from '../services/runtime-paths.js';
import { loadSettings } from '../services/settings.js';
import { StoreUnavailableError } from '../services/json-repository.js';
import { canDeploy } from '../services/deployment/deployment.js';
import { DeploymentError } from '../services/deployment/runner.js';

const router = Router();
router.use(requireAuth);


/**
 * GET /api/system/status
 * Returns disk usage and tmp folder size.
 */
router.get('/status', (req, res) => {
  const disk = getDiskUsage();
  const tmpSize = getDirSize(TMP_DIR);

  // List contents of tmp folder
  let tmpContents = [];
  try {
    if (existsSync(TMP_DIR)) {
      tmpContents = readdirSync(TMP_DIR, { withFileTypes: true }).map(entry => {
        const fullPath = join(TMP_DIR, entry.name);
        const size = entry.isDirectory() ? getDirSize(fullPath) : (statSync(fullPath).size || 0);
        return { name: entry.name, isDir: entry.isDirectory(), size };
      });
    }
  } catch (_) {}

  res.json({
    disk: {
      total: disk.total,
      free: disk.free,
      used: disk.total - disk.free,
    },
    tmp: {
      path: TMP_DIR,
      size: tmpSize,
      contents: tmpContents,
    }
  });
});

/**
 * POST /api/system/clear-tmp
 * Wipes the entire tmp directory.
 */
router.post('/clear-tmp', (req, res) => {
  clearTmp();
  res.json({ success: true, message: 'Temporary folder cleared.' });
});

/**
 * POST /api/system/upload-files
 * Manually uploads files/folders from tmp to Google Drive.
 * Body: { targetName: string } - name of folder or file in tmp dir
 */
router.post('/upload-files', trackWork(async (req, res) => {
  const { targetName } = req.body;

  if (!targetName || typeof targetName !== 'string') {
    return res.status(400).json({ error: 'Target name is required.' });
  }

  const targetPath = join(TMP_DIR, targetName);

  // Security check: ensure target is within TMP_DIR
  if (!targetPath.startsWith(TMP_DIR)) {
    return res.status(403).json({ error: 'Access denied.' });
  }

  if (!existsSync(targetPath)) {
    return res.status(404).json({ error: `Target not found: ${targetName}` });
  }

  try {
    const stats = statSync(targetPath);
    const abortSignal = new AbortController().signal;

    let result;
    if (stats.isDirectory()) {
      // Upload as folder
      console.log(`📂 Uploading folder: ${targetName}`);
      result = await uploadFolderToGDrive(targetPath, targetName, ({ uploaded, total, speed, percent, currentFile }) => {
        console.log(`[Upload] ${currentFile}: ${Math.round(percent)}%`);
      }, abortSignal);
    } else {
      // Upload as single file
      const { uploadToGDrive } = await import('../services/gdrive.js');
      console.log(`📄 Uploading file: ${targetName}`);
      result = await uploadToGDrive(targetPath, ({ uploaded, total, speed, percent }) => {
        console.log(`[Upload] ${Math.round(percent)}%`);
      }, abortSignal);
    }

    res.json({
      success: true,
      message: `Successfully uploaded "${targetName}" to Google Drive.`,
      fileInfo: result
    });
  } catch (err) {
    if (err instanceof StoreUnavailableError) return sendDeploymentError(res, err);
    console.error(`Failed to upload ${targetName}:`, err.message);
    res.status(500).json({
      success: false,
      error: `Upload failed: ${err.message}`
    });
  }
}));

/**
 * GET /api/system/ytdlp-version
 * Returns the installed yt-dlp version string.
 */
router.get('/ytdlp-version', (req, res) => {
  const binName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  const localBin = join(BIN_DIR, binName);

  const executable = existsSync(localBin) ? localBin : 'yt-dlp';

  execFile(executable, ['--version'], (error, stdout, stderr) => {
    if (error) {
      console.warn(`Failed to get yt-dlp version: ${stderr || error.message}`);
      return res.json({ success: false, version: 'Not Installed / Error' });
    }
    res.json({ success: true, version: stdout.trim() });
  });
});

/**
 * POST /api/system/update-ytdlp
 * Triggers the download-yt-dlp.js script with --force to update yt-dlp.
 */
router.post('/update-ytdlp', async (req, res) => {
  try {
    await req.app.locals.updateBinary();
    res.json({ success: true, message: 'yt-dlp updated successfully.' });
  } catch (err) {
    sendDeploymentError(res, err);
  }
});

function operator(req) {
  return canDeploy(req.session.user.username, loadSettings().users || []);
}

function sendDeploymentError(res, err) {
  if (err instanceof StoreUnavailableError) {
    return res.status(503).json({ error: err.message, code: err.code, details: err.details });
  }
  if (err instanceof DeploymentError) {
    return res.status(err.status).json({ success: false, error: err.message, code: err.code });
  }
  return res.status(503).json({ success: false, error: 'Deployment status is unavailable.', code: 'DEPLOYMENT_UNAVAILABLE' });
}

function sameOrigin(req) {
  if (req.get('X-YT2GD-Deploy') !== '1') return false;
  const site = req.get('Sec-Fetch-Site');
  if (site) return site === 'same-origin';
  const origin = req.get('Origin');
  if (!origin) return true;
  try {
    const url = new URL(origin);
    return ['http:', 'https:'].includes(url.protocol) && url.host === req.get('Host');
  } catch {
    return false;
  }
}

router.get('/commits', async (req, res) => {
  try {
    res.json(await req.app.locals.deployment.list(operator(req)));
  } catch (err) {
    sendDeploymentError(res, err);
  }
});

router.get('/app-operation', (req, res) => {
  try {
    res.set('Cache-Control', 'no-store').json(req.app.locals.deployment.status());
  } catch (err) {
    sendDeploymentError(res, err);
  }
});

for (const action of ['update', 'rollback']) {
  router.post(`/${action}-app`, async (req, res) => {
    try {
      if (!sameOrigin(req) || !operator(req)) {
        return res.status(403).json({ success: false, error: 'Deployment permission and a same-origin request are required.', code: 'DEPLOYMENT_FORBIDDEN' });
      }
      const result = await req.app.locals.deployment.start(action, req.body, req.session.user.username);
      res.status(result.state === 'succeeded' ? 200 : 202).json(result);
    } catch (err) {
      sendDeploymentError(res, err);
    }
  });
}

export default router;
