import { validateBinaryPins } from '../binary-updater.js';
import { tempJobs } from '../temp-jobs.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compatible, fullHash, releaseEligible } from './journal.js';
import { CODE_ROOT } from '../runtime-paths.js';
import { loadSettings } from '../settings.js';
import { getTransfers } from '../store.js';
import { loadStore } from '../bastyon/accounts.js';
import { listDrafts } from '../bastyon/drafts.js';

import { listWatchers as listBastyonWatchers } from '../bastyon/watchers.js';
import { listWatchers as listDriveWatchers } from '../gdrive-auto/watchers.js';

export function validateStartup({ codeRoot = CODE_ROOT } = {}) {
  const dist = join(codeRoot, 'client/dist');
  const html = readFileSync(join(dist, 'index.html'), 'utf8');
  const paths = [...html.matchAll(/(?:src|href)="\/(assets\/[\w.-]+)"/g)];
  if (!paths.some(([, path]) => path.endsWith('.js'))) throw new Error('Browser assets are missing.');
  for (const [, path] of paths) readFileSync(join(dist, path));

  loadSettings();
  validateBinaryPins();
  tempJobs.validate();
  getTransfers();
  loadStore();
  listDrafts();
  listBastyonWatchers({ summaries: false });
  listDriveWatchers({ summaries: false });

  const manifest = JSON.parse(readFileSync(join(codeRoot, 'server/services/deployment/contract.json'), 'utf8'));
  if (!releaseEligible(manifest)) throw new Error('The release launcher, storage or delivery format is incompatible.');
}

export function installedRevision() {
  const initial = process.env.YT2GD_INITIAL_HASH;
  if (initial && fullHash.test(initial)) return initial;
  const release = JSON.parse(readFileSync(join(CODE_ROOT, '.yt2gd-release.json'), 'utf8'));
  if (!compatible(release.contract) || !fullHash.test(release.hash)) throw new Error('Invalid release metadata.');
  return release.hash;
}
