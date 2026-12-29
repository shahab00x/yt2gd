import { fileURLToPath } from 'node:url';
import { basename, dirname, join, resolve } from 'node:path';

export const CODE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const INSTALL_ROOT = resolve(process.env.YT2GD_INSTALL_ROOT || CODE_ROOT);
export const RUNTIME_ROOT = resolve(process.env.YT2GD_RUNTIME_ROOT || INSTALL_ROOT);
export const DATA_DIR = join(RUNTIME_ROOT, 'data');
export const DRIVE_DATA_DIR = resolve(process.env.GDRIVE_AUTO_DATA_DIR || DATA_DIR);
export const TMP_DIR = join(RUNTIME_ROOT, 'tmp');
export const BIN_DIR = join(RUNTIME_ROOT, 'bin');
export const LEGACY_SETTINGS_PATH = join(RUNTIME_ROOT, 'settings.json');
export const DEPLOYMENT_HOME = join(dirname(INSTALL_ROOT), `.${basename(INSTALL_ROOT)}-deploy`);
