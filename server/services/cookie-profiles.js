import {
  chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, statSync,
  realpathSync, readdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { DATA_DIR } from './runtime-paths.js';
import { loadSettings, updateSettings } from './settings.js';

export const MAX_COOKIE_BYTES = 5 * 1024 * 1024;
const root = join(DATA_DIR, 'cookie-profiles');
const leaseRoot = join(root, 'leases');
const domainSuffixes = ['youtube.com', 'google.com', 'googlevideo.com', 'youtube-nocookie.com'];
const uuid = '[0-9a-f-]{36}';
const versionName = new RegExp(`^${uuid}\\.${uuid}\\.txt$`);
const leaseName = new RegExp(`^([1-9][0-9]*)\\.${uuid}\\.txt$`);
const leases = new Map();

export class CookieProfileError extends Error {
  constructor(code, message, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

function sameFileName(left, right) {
  return typeof left === 'string' && typeof right === 'string' &&
    left.toLowerCase() === right.toLowerCase();
}

const invalid = () => new CookieProfileError('COOKIES_INVALID', 'Upload a valid Netscape cookies.txt file.');
const unavailable = () => new CookieProfileError('COOKIES_UNAVAILABLE', 'The selected cookie profile is unavailable. Replace or remove it in Settings.', 409);
const tooLarge = () => new CookieProfileError('COOKIES_TOO_LARGE', 'Cookie files must be 5 MiB or smaller.', 413);
const profilesOf = settings => settings.cookieProfiles || [];

export function parseCookieFile(content) {
  if (typeof content !== 'string' && !Buffer.isBuffer(content)) throw invalid();
  if (Buffer.byteLength(content) > MAX_COOKIE_BYTES) throw tooLarge();
  const text = Buffer.isBuffer(content) ? new TextDecoder('utf-8', { fatal: true }).decode(content) : content;
  const accepted = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || (line.startsWith('#') && !line.startsWith('#HttpOnly_'))) continue;
    const fields = line.split('\t');
    const [host, subdomains, path, secure, expires, name] = fields;
    const domain = host.replace(/^#HttpOnly_/, '').replace(/^\./, '').toLowerCase();
    if (fields.length !== 7 || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(domain) ||
        !['TRUE', 'FALSE'].includes(subdomains) || !path.startsWith('/') ||
        !['TRUE', 'FALSE'].includes(secure) || !/^\d+$/.test(expires) || !name ||
        /[\u0000-\u0008\u000a-\u001f\u007f]/.test(line)) throw invalid();
    if (domainSuffixes.some(suffix => domain === suffix || domain.endsWith('.' + suffix))) accepted.push(line);
  }
  if (!accepted.length) throw new CookieProfileError('COOKIES_EMPTY', 'The file contains no supported YouTube or Google cookies.');
  return '# Netscape HTTP Cookie File\n' + accepted.join('\n') + '\n';
}

function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw unavailable();
  chmodSync(path, 0o700);
}

function privateWrite(path, content) {
  let fd;
  try {
    fd = openSync(path, 'wx', 0o600);
    writeFileSync(fd, content);
    fsyncSync(fd);
  } catch {
    if (fd !== undefined) unlinkQuietly(path);
    throw unavailable();
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function unlinkQuietly(path) {
  try { unlinkSync(path); } catch { /* Keep the reference or retry at the next sweep. */ }
}

export function versionPath(profile) {
  const name = `${profile.id}.${profile.version}.txt`;
  if (!versionName.test(name)) throw unavailable();
  return join(root, name);
}

function sweepVersions(settings = loadSettings()) {
  const used = new Set(profilesOf(settings).map(versionPath));
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    if (versionName.test(name) && !used.has(path) && !leases.has(path)) unlinkQuietly(path);
  }
}

function privateProfileFile(path) {
  const stat = lstatSync(path);
  return stat.isFile() && stat.size <= MAX_COOKIE_BYTES &&
    (process.platform === 'win32' || !(stat.mode & 0o077)) && realpathSync(root) === root;
}

function availableProfile(profile) {
  try { return privateProfileFile(versionPath(profile)); } catch { return false; }
}

function publicProfile(profile, index) {
  const { id, name, source = 'upload', driveAvailable = true, status = 'untested', lastSuccessAt = null, cooldownUntil = null, errorCode = null } = profile;
  return { id, name, source, driveAvailable, order: index, status, lastSuccessAt, cooldownUntil, errorCode };
}

export function listProfiles(settings = loadSettings()) {
  return profilesOf(settings).map((profile, index) => publicProfile(availableProfile(profile) ? profile : {
    ...profile, status: 'unavailable', errorCode: 'COOKIES_UNAVAILABLE', cooldownUntil: null,
  }, index));
}

function cleanName(name, list, id) {
  const value = typeof name === 'string' ? name.trim() : '';
  if (!value || [...value].length > 80 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new CookieProfileError('PROFILE_NAME_INVALID', 'Enter a profile name up to 80 characters.');
  }
  if (list.some(profile => profile.id !== id && profile.name.toLowerCase() === value.toLowerCase())) {
    throw new CookieProfileError('PROFILE_NAME_EXISTS', 'That cookie profile name is already in use.', 409);
  }
  return value;
}

function validateText(content) {
  try {
    return parseCookieFile(content);
  } catch (error) {
    if (error instanceof CookieProfileError) throw error;
    throw invalid();
  }
}

export function saveProfile({
  id, name, text, legacy = false, source = 'upload', sourceFileName,
  driveFileId, driveModifiedTime, uploadedAt, supersedesProfileId,
}) {
  const content = validateText(text);
  privateDirectory(root);
  const settings = loadSettings();
  id ||= legacy ? settings.legacyCookieProfileId : null;
  const current = profilesOf(settings).find(profile => profile.id === id);
  if (id && !current) throw new CookieProfileError('PROFILE_NOT_FOUND', 'Cookie profile not found.', 404);
  const savedFileName = sourceFileName ? basename(sourceFileName) : current?.sourceFileName ?? null;
  const profile = {
    id: id || randomUUID(), version: randomUUID(),
    name: cleanName(name ?? current?.name ?? (legacy ? 'Default' : ''), profilesOf(settings), id),
    source,
    sourceFileName: savedFileName,
    uploadedAt: source === 'drive' ? (uploadedAt ?? current?.uploadedAt ?? null) : Date.now(),
    driveFileId: source === 'drive' ? driveFileId : (current && sameFileName(current.sourceFileName, savedFileName) ? current.driveFileId ?? null : null),
    driveModifiedTime: source === 'drive' ? driveModifiedTime : (current && sameFileName(current.sourceFileName, savedFileName) ? current.driveModifiedTime ?? null : null),
    supersedesProfileId: source === 'drive' ? supersedesProfileId ?? current?.supersedesProfileId ?? null : null,
    status: 'untested', lastSuccessAt: null, cooldownUntil: null, errorCode: null,
  };
  const path = versionPath(profile);
  privateWrite(path, content);
  // Leave the new file in place if committing the reference reports a durability error.
  updateSettings(saved => {
    const currentProfiles = profilesOf(saved);
    const index = currentProfiles.findIndex(item => item.id === profile.id);
    if (index < 0) currentProfiles.push(profile);
    else currentProfiles[index] = profile;
    if (source !== 'drive' && savedFileName) {
      for (const currentProfile of currentProfiles) {
        if (currentProfile.source === 'drive' && sameFileName(currentProfile.sourceFileName, savedFileName)) {
          currentProfile.driveAvailable = false;
        }
      }
    }
    saved.cookieProfiles = currentProfiles;
    saved.cookieMigrationError = null;
    if (legacy) saved.legacyCookieProfileId = profile.id;
    if (saved.legacyCookieProfileId === profile.id) {
      saved.cookiesPath = path;
      saved.cookieMigrationError = null;
    }
  });
  sweepVersions();
  return listProfiles().find(item => item.id === profile.id);
}

export function syncDriveCookieProfile({ fileId, fileName, modifiedTime, text }) {
  const settings = loadSettings();
  const profiles = profilesOf(settings);
  const normalizedFileName = basename(fileName);
  const stem = normalizedFileName.replace(/\.txt$/i, '').slice(0, 70);
  const current = profiles.find(profile => profile.source === 'drive' &&
    (profile.driveFileId === fileId || sameFileName(profile.sourceFileName, normalizedFileName)));
  const uploadedMatches = profiles.filter(profile => profile.source !== 'drive' &&
    (sameFileName(profile.sourceFileName, normalizedFileName) ||
      (!profile.sourceFileName && sameFileName(profile.name, stem)) ||
      (!profile.sourceFileName && profile.id === settings.legacyCookieProfileId && stem.toLowerCase() === 'cookies')));
  const uploaded = uploadedMatches
    .map(profile => ({ profile, time: profile.uploadedAt ?? statSync(versionPath(profile)).mtimeMs }))
    .sort((left, right) => right.time - left.time)[0];
  const driveTime = Date.parse(modifiedTime);
  if (!Number.isFinite(driveTime)) return null;
  const uploadedTime = uploaded?.time || 0;
  if (driveTime <= (uploadedTime || 0)) return null;
  if (current && driveTime <= (current.driveModifiedTime || 0)) return current.id;
  return saveProfile({
    id: current?.id, name: current?.name || `${stem} (Google Drive)`, text,
    source: 'drive', sourceFileName: normalizedFileName,
    driveFileId: fileId, driveModifiedTime: driveTime, supersedesProfileId: uploaded?.profile.id || null,
  }).id;
}

export function markDriveProfilesAvailable(fileIds) {
  const available = new Set(fileIds);
  updateSettings(saved => {
    let changed = false;
    for (const profile of profilesOf(saved)) {
      if (profile.source !== 'drive') continue;
      const next = available.has(profile.id);
      if (profile.driveAvailable !== next) {
        profile.driveAvailable = next;
        changed = true;
      }
    }
    return changed;
  });
}

export function orderProfiles(ids) {
  updateSettings(saved => {
    const list = profilesOf(saved);
    const byId = new Map(list.map(profile => [profile.id, profile]));
    if (!Array.isArray(ids) || ids.length !== list.length ||
        new Set(ids).size !== ids.length || ids.some(id => !byId.has(id))) {
      throw new CookieProfileError('PROFILE_ORDER_INVALID', 'Order must contain every current profile exactly once.');
    }
    saved.cookieProfiles = ids.map(id => byId.get(id));
  });
  return listProfiles();
}

export function deleteProfile(id) {
  privateDirectory(root);
  updateSettings(saved => {
    saved.cookieProfiles = profilesOf(saved).filter(profile => profile.id !== id);
    if (saved.legacyCookieProfileId === id) {
      saved.cookiesPath = null;
      saved.legacyCookieProfileId = null;
      saved.cookieMigrationError = null;
    }
  });
  sweepVersions();
}

export function leaseProfile(id) {
  const settings = loadSettings();
  const profile = profilesOf(settings).find(item => item.id === id);
  if (!profile) throw unavailable();
  privateDirectory(root);
  privateDirectory(leaseRoot);
  const source = versionPath(profile);
  const path = join(leaseRoot, `${process.pid}.${randomUUID()}.txt`);
  try {
    if (!privateProfileFile(source)) throw unavailable();
    privateWrite(path, validateText(readFileSync(source)));
  } catch {
    throw unavailable();
  }
  leases.set(source, (leases.get(source) || 0) + 1);
  let released = false;
  return {
    path, id, version: profile.version,
    release() {
      if (released) return;
      released = true;
      unlinkQuietly(path);
      const count = leases.get(source) - 1;
      if (count) leases.set(source, count);
      else leases.delete(source);
      try { sweepVersions(); } catch { /* A later startup sweep can finish the retirement. */ }
    },
  };
}

export function updateProfileHealth(lease, { status, lastSuccessAt, cooldownUntil, errorCode }) {
  updateSettings(saved => {
    const profile = profilesOf(saved).find(item => item.id === lease.id && item.version === lease.version);
    if (!profile) return false;
    Object.assign(profile, { status, errorCode: errorCode || null });
    if (lastSuccessAt !== undefined) profile.lastSuccessAt = lastSuccessAt;
    if (cooldownUntil !== undefined) profile.cooldownUntil = cooldownUntil;
  });
  return listProfiles().find(item => item.id === lease.id);
}

export function prepareCookieProfiles() {
  privateDirectory(root);
  privateDirectory(leaseRoot);
  const settings = loadSettings();
  if (settings.cookieProfiles === undefined && settings.cookiesPath) {
    const legacyPath = settings.cookiesPath;
    let buffer;
    let errorCode;
    try {
      if (lstatSync(legacyPath).size > MAX_COOKIE_BYTES) throw tooLarge();
      buffer = readFileSync(legacyPath);
      validateText(buffer);
    } catch (error) {
      errorCode = error instanceof CookieProfileError ? error.code : 'COOKIES_UNAVAILABLE';
    }
    if (errorCode) {
      updateSettings(saved => {
        saved.cookieProfiles = [];
        saved.cookieMigrationError = errorCode;
        saved.cookiesPath = null;
      });
    } else {
      const backup = join(root, 'legacy-backup.txt');
      try {
        if (!lstatSync(backup).isFile()) throw unavailable();
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        privateWrite(backup, buffer);
      }
      saveProfile({ text: buffer, legacy: true });
      if (legacyPath === join(DATA_DIR, 'cookies.txt')) unlinkQuietly(legacyPath);
      unlinkQuietly(join(DATA_DIR, 'cookies_filtered.txt'));
    }
  }
  for (const name of readdirSync(leaseRoot)) {
    const match = name.match(leaseName);
    if (!match) continue;
    try { process.kill(Number(match[1]), 0); }
    catch (error) { if (error.code === 'ESRCH') unlinkQuietly(join(leaseRoot, name)); }
  }
  sweepVersions();
}
