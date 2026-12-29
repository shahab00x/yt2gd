import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { get } from 'node:https';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { BIN_DIR } from './runtime-paths.js';
import pins from '../../scripts/yt-dlp-release.json' with { type: 'json' };

const exec = promisify(execFile);
const lockName = '.yt-dlp-update.lock';
const releaseRoot = 'https://github.com/yt-dlp/yt-dlp/releases/download/';
const assetHosts = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const maxBytes = 100 * 1024 * 1024;
const versionPattern = /^\d{4}\.\d{2}\.\d{2}(?:\.\d+)?$/;

export class BinaryUpdateError extends Error {
  constructor(code, message, status = 503) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export const ytdlpName = (platform = process.platform) => platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
export const isBinaryUpdateLocked = (directory = BIN_DIR) => existsSync(join(directory, lockName));

function binaryPaths(directory, platform) {
  const binary = join(directory, ytdlpName(platform));
  const previous = platform === 'win32' ? join(directory, 'yt-dlp.previous.exe') : binary + '.previous';
  return { binary, previous };
}

async function statFile(path) {
  try {
    const info = await lstat(path);
    if (!info.isFile()) throw new BinaryUpdateError('BINARY_PATH_INVALID', 'The configured yt-dlp path must be a regular file.');
    return info;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function smokeBinary(path) {
  const { stdout } = await exec(path, ['--ignore-config', '--version'], {
    timeout: 10_000, maxBuffer: 8192, windowsHide: true,
  });
  const version = stdout.trim();
  if (!versionPattern.test(version)) throw new BinaryUpdateError('BINARY_VERSION_INVALID', 'yt-dlp did not report a valid version.');
  return version;
}

async function readResponse(url, signal) {
  return new Promise((resolve, reject) => {
    const req = get(url, { signal, timeout: 15_000 }, res => {
      resolve({ statusCode: res.statusCode, headers: res.headers, stream: res });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Request timeout')));
  });
}

async function download(url, path, request) {
  const signal = AbortSignal.timeout(90_000);
  for (let redirects = 0; redirects <= 4; redirects++) {
    if (url.protocol !== 'https:' || !assetHosts.has(url.hostname) || url.username || url.password || url.port) {
      throw new BinaryUpdateError('BINARY_REDIRECT_INVALID', 'yt-dlp download redirected outside the trusted HTTPS release hosts.');
    }
    const response = await request(url, signal);
    if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
      response.stream.destroy();
      url = new URL(response.headers.location, url);
      continue;
    }
    if (response.statusCode !== 200 || Number(response.headers['content-length'] || 0) > maxBytes) {
      response.stream.destroy();
      throw new BinaryUpdateError('BINARY_DOWNLOAD_FAILED', 'The pinned yt-dlp release asset could not be downloaded.');
    }
    let received = 0;
    const limit = new Transform({
      transform(chunk, _, done) {
        received += chunk.length;
        if (received > maxBytes) done(new Error('Release size limit exceeded'));
        else done(null, chunk);
      },
    });
    await pipeline(response.stream, limit, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
    return;
  }
  throw new BinaryUpdateError('BINARY_REDIRECT_INVALID', 'The yt-dlp download exceeded the redirect limit.');
}

async function syncPath(path) {
  const file = await open(path, 'r');
  try { await file.sync(); } finally { await file.close(); }
}

async function withUpdateLock(directory, action) {
  await mkdir(directory, { recursive: true, mode: 0o755 });
  const path = join(directory, lockName);
  let lock;
  try {
    lock = await open(path, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') throw new BinaryUpdateError('BINARY_UPDATE_BUSY', 'A yt-dlp update or restore is already running.', 409);
    throw new BinaryUpdateError('BINARY_UPDATE_FAILED', 'The yt-dlp update lock could not be created.');
  }
  try {
    await lock.writeFile(String(process.pid) + '\n');
    await lock.sync();
    return await action();
  } catch (error) {
    if (error instanceof BinaryUpdateError) throw error;
    throw new BinaryUpdateError('BINARY_UPDATE_FAILED', 'The yt-dlp update failed. Check the installed version before retrying.');
  } finally {
    await lock.close();
    await rm(path, { force: true });
  }
}

export function withBinarySnapshotLock(action, directory = BIN_DIR) {
  return withUpdateLock(directory, () => action(join(directory, lockName)));
}

export function validateBinaryPins(manifest = pins) {
  if (!versionPattern.test(manifest.version) || !['unix', 'win32-x64', 'win32-arm64'].every(key => {
    const asset = manifest.assets[key];
    return asset && /^[\w.-]+$/.test(asset.name) && /^[a-f0-9]{64}$/.test(asset.sha256);
  })) {
    throw new BinaryUpdateError('BINARY_PIN_INVALID', 'The yt-dlp release pins are invalid.');
  }
}

async function activate(binary, previous, pending, backup, { replace, directory, platform }) {
  const working = await statFile(binary);
  if (working) {
    await copyFile(binary, backup);
    await chmod(backup, working.mode & 0o777);
    await syncPath(backup);
  }
  await replace(pending, binary);
  try {
    if (platform !== 'win32') await syncPath(directory);
    if (working) await replace(backup, previous);
  } catch (error) {
    try {
      if (working) await rename(backup, binary);
      else await rm(binary, { force: true });
    } catch {
      throw new BinaryUpdateError('BINARY_RESTORE_REQUIRED', 'The update could not restore the previous yt-dlp binary. Consult the operator guide.');
    }
    throw error;
  }

}

export async function installYtdlp({
  directory = BIN_DIR, platform = process.platform, arch = process.arch, manifest = pins,
  request = readResponse, smoke = smokeBinary, replace = rename,
} = {}) {
  const asset = manifest.assets[platform === 'win32' ? `${platform}-${arch}` : 'unix'];
  if (!asset || !/^[\w.-]+$/.test(asset.name) || !versionPattern.test(manifest.version) || !/^[a-f0-9]{64}$/.test(asset.sha256)) {
    throw new BinaryUpdateError('BINARY_PIN_MISSING', 'No trusted yt-dlp release pin is configured for this platform.');
  }
  return withUpdateLock(directory, async () => {
    const { binary, previous } = binaryPaths(directory, platform);
    if (await statFile(binary) && await sha256(binary) === asset.sha256) {
      if (await smoke(binary) !== manifest.version) throw new BinaryUpdateError('BINARY_VERSION_MISMATCH', 'The installed pinned yt-dlp version does not match the manifest.');
      return { changed: false, version: manifest.version };
    }
    const id = randomUUID();
    const pending = join(directory, `.yt-dlp-candidate-${id}${platform === 'win32' ? '.exe' : ''}`);
    const backup = join(directory, `.yt-dlp-backup-${id}`);
    let needsRestore = false;
    try {
      await download(new URL(`${releaseRoot}${manifest.version}/${asset.name}`), pending, request);
      if (await sha256(pending) !== asset.sha256) throw new BinaryUpdateError('BINARY_DIGEST_MISMATCH', 'The yt-dlp download failed SHA-256 verification.');
      if (platform !== 'win32') await chmod(pending, 0o755);
      if (await smoke(pending) !== manifest.version) throw new BinaryUpdateError('BINARY_VERSION_MISMATCH', 'The verified executable reported an unexpected yt-dlp version.');
      await syncPath(pending);
      await activate(binary, previous, pending, backup, { replace, directory, platform });
      return { changed: true, version: manifest.version };
    } catch (error) {
      needsRestore = error.code === 'BINARY_RESTORE_REQUIRED';
      throw error;
    } finally {
      await rm(pending, { force: true });
      if (!needsRestore) await rm(backup, { force: true });
    }
  });
}

export async function restoreYtdlp({ directory = BIN_DIR, platform = process.platform } = {}) {
  return withUpdateLock(directory, async () => {
    const { binary, previous } = binaryPaths(directory, platform);
    if (!await statFile(previous)) throw new BinaryUpdateError('BINARY_BACKUP_MISSING', 'No previous yt-dlp binary is available.', 409);
    const version = await smokeBinary(previous);
    await rename(previous, binary);
    if (platform !== 'win32') await syncPath(directory);
    return { changed: true, version };
  });
}

export async function inspectYtdlp({ directory = BIN_DIR, platform = process.platform } = {}) {
  const { binary, previous } = binaryPaths(directory, platform);
  const readVersion = async path => {
    try { return await smokeBinary(path); } catch { return null; }
  };
  const [version, previousVersion] = await Promise.all([readVersion(existsSync(binary) ? binary : ytdlpName(platform)), readVersion(previous)]);
  return { success: Boolean(version), version: version || 'Not installed or unavailable', previousVersion };
}
