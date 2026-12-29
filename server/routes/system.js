import { trackWork } from '../services/deployment/drain.js';
import { Router } from 'express';
import { readdirSync } from 'node:fs';
import { requireAuth } from './auth.js';
import { TMP_DIR } from '../services/runtime-paths.js';
import { TempJobError, tempJobs } from '../services/temp-jobs.js';
import { getDiskUsage } from '../services/system_utils.js';
import { uploadFolderToGDrive, uploadToGDrive } from '../services/gdrive.js';

import { BinaryUpdateError, inspectYtdlp } from '../services/binary-updater.js';
import { loadSettings } from '../services/settings.js';
import { StoreUnavailableError } from '../services/json-repository.js';
import { canDeploy } from '../services/deployment/deployment.js';
import { DeploymentError } from '../services/deployment/runner.js';

const router = Router();
router.use(requireAuth);


router.get('/status', (req, res) => {
  const { total, free, used } = getDiskUsage();
  const contents = tempJobs.list(req.session.user.username);
  res.json({ disk: { total, free, used }, tmp: { size: contents.reduce((total, file) => total + file.size, 0), contents } });
});

router.post('/clear-tmp', trackWork(async (req, res) => {
  const result = await tempJobs.sweep();
  try { result.protected += readdirSync(TMP_DIR).filter(name => name !== 'jobs').length; } catch {}
  res.status(result.failed ? 207 : 200).json({ success: result.failed === 0, ...result });
}));

// Only retained artifacts owned by this user can be uploaded by this route.
router.post('/upload-files', trackWork(async (req, res) => {
  const { artifactId, targetName } = req.body || {};
  let file;
  try {
    file = tempJobs.openArtifact(artifactId || targetName, req.session.user.username, { exclusive: true });
    const ops = req.app.locals.transferAdapters || {};
    const result = file.isDir
      ? await (ops.uploadFolder || uploadFolderToGDrive)(file.path, file.name)
      : await (ops.upload || uploadToGDrive)(file.path);
    res.json({ success: true, message: `Uploaded "${file.name}" to Google Drive.`, fileInfo: result });
  } catch (error) {
    if (error instanceof TempJobError) return res.status(error.status).json({ code: error.code, error: error.message });
    if (error instanceof StoreUnavailableError) return sendDeploymentError(res, error);
    res.status(502).json({ success: false, error: 'The Drive upload was not confirmed. The local copy is still available.' });
  } finally {
    file?.release();
  }
}));

router.get('/ytdlp-version', async (req, res) => {
  res.json(await inspectYtdlp());
});

for (const [path, restore] of [['/update-ytdlp', false], ['/restore-ytdlp', true]]) {
  router.post(path, async (req, res) => {
    try {
      const result = await req.app.locals.updateBinary({ restore });
      const message = restore ? 'Previous yt-dlp version restored.'
        : result?.changed === false ? 'The pinned yt-dlp version is already installed.' : 'Pinned yt-dlp version installed.';
      res.json({ success: true, message, ...result });
    } catch (err) {
      if (err instanceof BinaryUpdateError) {
        return res.status(err.status).json({ success: false, error: err.message, code: err.code });
      }
      sendDeploymentError(res, err);
    }
  });
}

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
