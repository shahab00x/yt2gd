import { tempJobs } from './services/temp-jobs.js';
import { installYtdlp, isBinaryUpdateLocked, restoreYtdlp } from './services/binary-updater.js';
import { prepareCookieProfiles } from './services/cookie-profiles.js';
import { repairDelivery } from './services/watchers/repair.js';
import { createApp } from './create-app.js';
import { retryDueDrafts } from './services/bastyon/publisher.js';
import { startWatcherScheduler } from './services/bastyon/scheduler.js';
import { startGdriveWatcherScheduler } from './services/gdrive-auto/scheduler.js';

import { INSTALL_ROOT, DATA_DIR, DRIVE_DATA_DIR, LEGACY_SETTINGS_PATH, DEPLOYMENT_HOME } from './services/runtime-paths.js';
import { migrateLegacySettings } from './services/settings.js';
import { prepareTransfers, recoverTransfers } from './services/store.js';
import { prepareAccounts } from './services/bastyon/accounts.js';
import { prepareDrafts } from './services/bastyon/drafts.js';
import { prepareWatchers as prepareBastyonWatchers } from './services/bastyon/watchers.js';
import { prepareWatchers as prepareDriveWatchers } from './services/gdrive-auto/watchers.js';
import { createDeployment } from './services/deployment/deployment.js';
import { openJournal } from './services/deployment/journal.js';
import { createRunner, DeploymentError } from './services/deployment/runner.js';
import { createStage, snapshotState } from './services/deployment/staging.js';
import { createActivation } from './services/deployment/activation.js';
import { work } from './services/deployment/drain.js';
import { installedRevision, validateStartup } from './services/deployment/readiness.js';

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
  repo: INSTALL_ROOT, journal, run, managed, stage, activate, binaryBusy: () => binaryUpdating || isBinaryUpdateLocked(),
});
async function updateBinary({ restore = false } = {}) {
  if (binaryUpdating || deployment.busy()) {
    throw new DeploymentError(409, 'DEPLOYMENT_BUSY', 'A system update is already running.');
  }
  const leave = work.enter();
  if (!leave) throw new DeploymentError(503, 'DEPLOYMENT_PAUSED', 'Application writes are paused during deployment.');
  binaryUpdating = true;
  try {
    return await (restore ? restoreYtdlp() : installYtdlp());
  } finally {
    binaryUpdating = false;
    leave();
  }
}

const app = createApp({ deployment, updateBinary });

function prepareStore(prepare) {
  try {
    prepare();
    return true;
  } catch (err) {
    console.error('[Storage]', err.message);
    return false;
  }
}

async function startWorkers() {
  const settingsReady = prepareStore(migrateLegacySettings) && prepareStore(prepareCookieProfiles);
  const transfersReady = prepareStore(prepareTransfers);
  const accountsReady = prepareStore(prepareAccounts);
  const draftsReady = prepareStore(prepareDrafts);
  const bastyonWatchersReady = prepareStore(prepareBastyonWatchers);
  const driveWatchersReady = prepareStore(prepareDriveWatchers);
  const tempReady = prepareStore(() => tempJobs.recover());
  if (tempReady && transfersReady) prepareStore(() => recoverTransfers(tempJobs));
  let deliveryReady = tempReady && draftsReady && (bastyonWatchersReady || driveWatchersReady);
  if (deliveryReady && process.env.ASTRA_WORKERS_PAUSED !== '1') {
    try {
      await repairDelivery({}, { bastyonReady: bastyonWatchersReady, driveReady: driveWatchersReady });
    } catch {
      deliveryReady = false;
      console.error('[Storage] Delivery repair is incomplete. Watcher scheduling remains paused.');
    }
  }
  work.resume();
  if (tempReady && transfersReady) {
    const sweep = async () => {
      const leave = work.enter();
      if (!leave) return;
      try {
        const { failed } = await tempJobs.sweep();
        if (failed) console.warn('[Storage] Some temporary job directories could not be collected.');
      } catch {
        console.error('[Storage] Temporary job collection is unavailable.');
      } finally {
        leave();
      }
    };
    await sweep();
    setInterval(sweep, 60 * 60_000);
  }
  if (deliveryReady && settingsReady && accountsReady && bastyonWatchersReady) {
    startWatcherScheduler();
    let retryRunning = false;
    setInterval(async () => {
      if (retryRunning) return;
      retryRunning = true;
      try { await retryDueDrafts(); }
      catch { console.error('[Storage] Could not check standalone publication retries.'); }
      finally { retryRunning = false; }
    }, 60_000);
  }
  if (deliveryReady && settingsReady && driveWatchersReady) startGdriveWatcherScheduler();

  setInterval(() => {
    if (work.paused || deployment.busy() || binaryUpdating) return;
    updateBinary().catch(() => console.error('[AUTO-UPDATE] Scheduled yt-dlp update failed.'));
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
    void startWorkers();
  });
  const server = app.listen(PORT, () => {
    process.send({ type: 'ready', hash, id: process.env.YT2GD_OPERATION_ID || undefined });
    console.log(`yt2gd server listening on port ${server.address().port}`);
  });
} else {
  await startWorkers();
  app.listen(PORT, () => console.log(`yt2gd server listening on port ${PORT}`));
}
