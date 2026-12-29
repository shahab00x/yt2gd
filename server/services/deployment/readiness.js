import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compatible, fullHash } from './journal.js';
import { CODE_ROOT, DATA_DIR, DRIVE_DATA_DIR, LEGACY_SETTINGS_PATH } from '../runtime-paths.js';

function readStore(path, check) {
  let content;
  try {
    content = readFileSync(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  const value = JSON.parse(content);
  if (!value || typeof value !== 'object' || Array.isArray(value) || !check(value)) {
    throw new Error('An application store is incompatible.');
  }
}

export function validateStartup() {
  const dist = join(CODE_ROOT, 'client/dist');
  const html = readFileSync(join(dist, 'index.html'), 'utf8');
  const paths = [...html.matchAll(/(?:src|href)="\/(assets\/[\w.-]+)"/g)];
  if (!paths.some(([, path]) => path.endsWith('.js'))) throw new Error('Browser assets are missing.');
  for (const [, path] of paths) readFileSync(join(dist, path));

  readStore(LEGACY_SETTINGS_PATH, v => v.users === undefined || Array.isArray(v.users));
  readStore(join(DATA_DIR, 'settings.json'), v => v.users === undefined || Array.isArray(v.users));
  readStore(join(DATA_DIR, 'transfers.json'), () => true);
  readStore(join(DATA_DIR, 'bastyon-accounts.json'), v => Array.isArray(v.accounts));
  readStore(join(DATA_DIR, 'bastyon-drafts.json'), v => Array.isArray(v.drafts));
  readStore(join(DATA_DIR, 'bastyon-watchers.json'), v => Array.isArray(v.watchers));
  readStore(join(DRIVE_DATA_DIR, 'gdrive-watchers.json'), v => Array.isArray(v.watchers));

  const manifest = JSON.parse(readFileSync(join(CODE_ROOT, 'server/services/deployment/contract.json'), 'utf8'));
  if (!compatible(manifest)) throw new Error('The release launcher or storage format is incompatible.');
}

export function installedRevision() {
  const initial = process.env.YT2GD_INITIAL_HASH;
  if (initial && fullHash.test(initial)) return initial;
  const release = JSON.parse(readFileSync(join(CODE_ROOT, '.yt2gd-release.json'), 'utf8'));
  if (!compatible(release.contract) || !fullHash.test(release.hash)) throw new Error('Invalid release metadata.');
  return release.hash;
}
