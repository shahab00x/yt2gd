import express from 'express';
import session from 'express-session';
import cors from 'cors';
import { join } from 'path';
import { existsSync, mkdirSync } from 'fs';
import { clearTmp } from './services/downloader.js';
import authRoutes from './routes/auth.js';
import transferRoutes from './routes/transfer.js';
import systemRoutes from './routes/system.js';
import bastyonRoutes from './routes/bastyon.js';
import bastyonWatchersRoutes from './routes/bastyon-watchers.js';
import gdriveWatchersRoutes from './routes/gdrive-watchers.js';
import { startWatcherScheduler } from './services/bastyon/scheduler.js';
import { startGdriveWatcherScheduler } from './services/gdrive-auto/scheduler.js';

import { CODE_ROOT, INSTALL_ROOT, DATA_DIR, DRIVE_DATA_DIR, TMP_DIR, LEGACY_SETTINGS_PATH, DEPLOYMENT_HOME } from './services/runtime-paths.js';
import { migrateLegacySettings } from './services/settings.js';
import { createDeployment } from './services/deployment/deployment.js';
import { openJournal } from './services/deployment/journal.js';
import { createRunner, DeploymentError } from './services/deployment/runner.js';
import { createStage, snapshotState } from './services/deployment/staging.js';
import { createActivation } from './services/deployment/activation.js';
import { busyResponse, work } from './services/deployment/drain.js';
import { installedRevision, validateStartup } from './services/deployment/readiness.js';

const app = express();
const PORT = process.env.PORT === undefined ? 3000 : Number(process.env.PORT);
const managed = process.env.YT2GD_MANAGED === '1';
const probe = process.argv.includes('--deployment-probe');
const journal = openJournal(DEPLOYMENT_HOME);
const run = createRunner();
let binaryUpdating = false;

const stage = createStage({ repo: INSTALL_ROOT, home: DEPLOYMENT_HOME, run });
const activate = createActivation({
  work,
  snapshot: () => snapshotState(DEPLOYMENT_HOME, journal.read().operation.id, {
    data: DATA_DIR, 'settings.json': LEGACY_SETTINGS_PATH,
    ...(DRIVE_DATA_DIR === DATA_DIR ? {} : { 'drive-data': DRIVE_DATA_DIR }),
  }),
  restart: () => new Promise((resolve, reject) => {
    if (!process.connected) return reject(new Error('The PM2 launcher is disconnected.'));
    process.send({ type: 'restart', id: journal.read().operation.id }, err => err ? reject(err) : resolve());
  }),
});

const deployment = createDeployment({
  repo: INSTALL_ROOT, journal, run, managed, stage, activate, binaryBusy: () => binaryUpdating,
});
app.locals.deployment = deployment;
app.locals.updateBinary = async () => {
  if (binaryUpdating || deployment.busy()) {
    throw new DeploymentError(409, 'DEPLOYMENT_BUSY', 'A system update is already running.');
  }
  const leave = work.enter();
  if (!leave) throw new DeploymentError(503, 'DEPLOYMENT_PAUSED', 'Application writes are paused during deployment.');
  binaryUpdating = true;
  try {
    await run('node', ['scripts/download-yt-dlp.js', '--force'], { cwd: CODE_ROOT, timeout: 120_000 });
  } finally {
    binaryUpdating = false;
    leave();
  }
};

// Global request logger for debugging
app.use((req, res, next) => {
  console.log(`[SERVER] Incoming request: ${req.method} ${req.originalUrl}`);
  next();
});

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true, limit: '20mb' }));
app.use(session({
  secret: 'yt2gd-super-secret-key-change-in-prod',
  resave: false,
  saveUninitialized: false,
  cookie: { secure: false, httpOnly: true, maxAge: 1000 * 60 * 60 * 24 }
}));

// Hold writes during a release switch. Logins and deployment status remain available.
app.use('/api', (req, res, next) => {
  if (req.path === '/auth/login' || req.path === '/auth/logout') return next();
  if (!work.paused || req.method === 'OPTIONS') return next();
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (['/auth/me', '/auth/info', '/auth/settings', '/auth/cookies/status', '/system/commits',
      '/system/app-operation', '/system/status', '/system/ytdlp-version'].includes(req.path)) return next();
  }
  return busyResponse(res);
});

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/transfer', transferRoutes);
app.use('/api/system', systemRoutes);
app.use('/api/bastyon', bastyonRoutes);
app.use('/api/bastyon/watchers', bastyonWatchersRoutes);
app.use('/api/gdrive/watchers', gdriveWatchersRoutes);

// Serve the Vite production build (when running in production)
const clientDistPath = join(CODE_ROOT, 'client/dist');
if (existsSync(clientDistPath)) {
  app.use(express.static(clientDistPath));
  app.get('*', (req, res) => {
    res.sendFile(join(clientDistPath, 'index.html'));
  });
}

// Global error handler
app.use((err, req, res, next) => {
  console.error('[SERVER ERROR]', {
    message: err.message,
    stack: err.stack,
    status: err.status
  });
  res.status(err.status || 500).json({ error: err.message || 'Internal Server Error' });
});

function startWorkers() {
  migrateLegacySettings();
  mkdirSync(TMP_DIR, { recursive: true });
  work.resume();
  startWatcherScheduler();
  startGdriveWatcherScheduler();

  setInterval(() => {
    if (work.paused || deployment.busy() || binaryUpdating) return;
    app.locals.updateBinary().catch(() => console.error('[AUTO-UPDATE] Scheduled yt-dlp update failed.'));
  }, 24 * 60 * 60 * 1000);
}

if (probe) {
  validateStartup();
} else if (managed) {
  let hash;
  try {
    validateStartup();
    hash = installedRevision();
  } catch {
    console.error('[Deployment] Release stores, assets or metadata failed startup validation.');
    process.exit(1);
  }
  let started = false;
  process.on('disconnect', () => process.exit(1));
  process.on('message', message => {
    if (message.type !== 'resume' || started) return;
    started = true;
    startWorkers();
  });
  const server = app.listen(PORT, () => {
    process.send({ type: 'ready', hash, id: process.env.YT2GD_OPERATION_ID || undefined });
    console.log(`yt2gd server listening on port ${server.address().port}`);
  });
} else {
  clearTmp();
  startWorkers();
  app.listen(PORT, () => console.log(`yt2gd server listening on port ${PORT}`));
}
