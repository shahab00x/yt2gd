import { randomUUID } from 'node:crypto';
import {
  closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

const missing = Symbol('missing');
const writes = new Set();

export const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const isId = value => typeof value === 'string' && /^[\w-]+$/.test(value);

export function uniqueRecords(records, key = 'id', identify = isId) {
  return Array.isArray(records) &&
    records.every(record => isRecord(record) && identify(record[key])) &&
    new Set(records.map(record => record[key])).size === records.length;
}

export class StoreUnavailableError extends Error {
  constructor(store) {
    super(`Storage for ${store} is unavailable. Restore a validated backup before retrying.`);
    this.status = 503;
    this.statusCode = 503;
    this.code = 'STORE_UNAVAILABLE';
    this.details = { store };
  }
}

function readJson(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return missing;
    throw err;
  }
  return JSON.parse(text);
}

function syncDirectory(path) {
  if (process.platform === 'win32') return;
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } catch (err) {
    if (!['EINVAL', 'ENOTSUP', 'EOPNOTSUPP'].includes(err.code)) throw err;
  } finally {
    closeSync(fd);
  }
}

function writeAtomic(path, value, fault) {
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const temporary = join(parent, `.${basename(path)}.${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(value));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    fault('beforeRename', path);
    renameSync(temporary, path);
    fault('afterRename', path);
    syncDirectory(parent);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function createJsonRepository({ path, defaults, validate, version = 1, fault = () => {} }) {
  const name = basename(path);
  const manifestPath = join(dirname(path), '.astra-stores.json');
  const backupPath = join(dirname(path), '.astra-backups', name);

  function storage(action) {
    try {
      return action();
    } catch {
      throw new StoreUnavailableError(name);
    }
  }

  function manifest() {
    const value = readJson(manifestPath);
    if (value === missing) return { schemaVersion: 1, initialized: [] };
    if (value?.schemaVersion !== 1 || !Array.isArray(value.initialized) ||
        !value.initialized.every(file => typeof file === 'string' && basename(file) === file) ||
        new Set(value.initialized).size !== value.initialized.length) throw new Error();
    return value;
  }

  function verify(value) {
    if (!validate(value) || (Object.hasOwn(value, 'schemaVersion') &&
        (!Number.isInteger(value.schemaVersion) || value.schemaVersion < 1 || value.schemaVersion > version))) throw new Error();
    return value;
  }

  function current() {
    const initialized = manifest().initialized.includes(name);
    const value = readJson(path);
    if (value !== missing) return verify(value);
    if (initialized) throw new Error();
    return missing;
  }

  function register() {
    const value = manifest();
    if (!value.initialized.includes(name)) {
      value.initialized.push(name);
      writeAtomic(manifestPath, value, fault);
    }
  }

  function commit(previous, next) {
    verify(next);
    if (previous !== missing) writeAtomic(backupPath, previous, fault);
    writeAtomic(path, next, fault);
    register();
  }

  function mutate(change) {
    if (writes.has(path)) throw new StoreUnavailableError(name);
    writes.add(path);
    try {
      const previous = storage(current);
      const next = previous === missing ? defaults() : structuredClone(previous);
      const result = change(next);
      if (result && typeof result.then === 'function') throw new TypeError('Storage mutations must be synchronous.');
      if (result !== false) storage(() => commit(previous, next));
      return result;
    } finally {
      writes.delete(path);
    }
  }

  return {
    read: () => storage(() => {
      const value = current();
      return value === missing ? defaults() : value;
    }),
    readExisting: () => storage(() => {
      const value = current();
      return value === missing ? undefined : value;
    }),
    readLegacy: file => storage(() => {
      const value = readJson(file);
      return value === missing ? undefined : verify(value);
    }),
    prepare: () => storage(() => {
      const value = current();
      if (value === missing) return;
      if (readJson(backupPath) === missing) writeAtomic(backupPath, value, fault);
      register();
    }),
    replace: value => storage(() => commit(current(), value)),
    migrate: value => storage(() => {
      if (current() !== missing) return false;
      writeAtomic(backupPath, verify(value), fault);
      commit(missing, value);
      return true;
    }),
    mutate,
  };
}
