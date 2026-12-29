import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DATA_DIR, TMP_DIR } from './runtime-paths.js';
import { createJsonRepository, isRecord } from './json-repository.js';

export const RETAIN_DOWNLOAD_MS = 24 * 60 * 60_000;
const idFormat = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const terminal = new Set(['ready', 'terminal']);

export class TempJobError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const missing = () => new TempJobError('TEMP_NOT_FOUND', 'This temporary download is missing or has expired.', 404);
const unsafe = () => new TempJobError('TEMP_UNSAFE', 'The temporary file path could not be verified.', 409);

function descendant(path, root) {
  const name = relative(root, path);
  return Boolean(name) && name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name);
}

export function verifiedTemporaryPath(path, root, { allowRoot = false, tree = false } = {}) {
  const target = resolve(path);
  if ((!allowRoot || target !== root) && !descendant(target, root)) throw unsafe();
  try {
    if (realpathSync(root) !== root || realpathSync(target) !== target) throw unsafe();
    const stat = lstatSync(target);
    if (!stat.isFile() && !stat.isDirectory()) throw unsafe();
    if (tree && stat.isDirectory()) {
      for (const name of readdirSync(target)) verifiedTemporaryPath(join(target, name), root, { tree: true });
    }
    return stat;
  } catch (error) {
    if (error.code === 'ENOENT') throw missing();
    if (error instanceof TempJobError) throw error;
    throw unsafe();
  }
}

export function createTempJobs({
  directory = join(TMP_DIR, 'jobs'), manifest = join(DATA_DIR, 'temp-jobs.json'), now = Date.now,
  remove = path => rm(path, { recursive: true, force: true }),
} = {}) {
  const repo = createJsonRepository({
    path: manifest, defaults: () => ({ jobs: {} }),
    validate: value => isRecord(value) && isRecord(value.jobs) && Object.entries(value.jobs).every(([id, job]) =>
      idFormat.test(id) && isRecord(job) && id === job.id && typeof job.owner === 'string' &&
      typeof job.state === 'string' && Number.isFinite(job.expiresAt) &&
      (!job.artifact || (idFormat.test(job.artifact.id) && typeof job.artifact.relative === 'string'))),
  });
  const leases = new Map();
  const removing = new Set();
  const root = resolve(directory);
  function read(id) {
    return typeof id === 'string' && idFormat.test(id) ? repo.read().jobs[id] || null : null;
  }
  function pathFor(id) {
    if (!idFormat.test(id)) throw missing();
    return join(root, id);
  }
  function get(id) {
    const job = read(id);
    return job && { ...job, directory: pathFor(id) };
  }
  function configureRoot() {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (realpathSync(root) !== root) throw unsafe();
  }
  function create(owner, { kind = 'transfer', reference = null } = {}) {
    configureRoot();
    const id = randomUUID();
    const job = { id, owner, kind, reference, state: 'active', expiresAt: now() + RETAIN_DOWNLOAD_MS };
    repo.mutate(store => { store.jobs[id] = job; });
    mkdirSync(pathFor(id), { mode: 0o700 });
    return { ...job, directory: pathFor(id) };
  }
  function mark(id, state, details = {}) {
    return repo.mutate(store => {
      const job = store.jobs[id];
      if (!job) throw missing();
      const expiresAt = terminal.has(state) && job.state !== state ? now() + RETAIN_DOWNLOAD_MS : job.expiresAt;
      return Object.assign(job, details, { state, expiresAt });
    });
  }
  function take(id, exclusive = false) {
    const existing = leases.get(id);
    if (!read(id) || removing.has(id)) throw missing();
    const path = pathFor(id);
    if (!verifiedTemporaryPath(path, root).isDirectory()) throw unsafe();
    if (existing && (existing.exclusive || exclusive)) {
      throw new TempJobError('TEMP_BUSY', 'This temporary download is already in use.', 409);
    }
    const entry = existing || { count: 0, exclusive };
    entry.count++;
    leases.set(id, entry);
    let release = false;
    return () => {
      if (release) return;
      release = true;
      if (--entry.count === 0) leases.delete(id);
    };
  }
  function retain(id, path, name = basename(path)) {
    const job = get(id);
    if (!job) throw missing();
    const stat = verifiedTemporaryPath(path, job.directory, { tree: true });
    const artifact = {
      id: job.artifact?.id || randomUUID(), relative: relative(job.directory, path), name: basename(name),
      size: stat.size, isDir: stat.isDirectory(),
    };
    mark(id, 'ready', { artifact });
    return artifact;
  }
  function openArtifact(id, owner, { exclusive = false } = {}) {
    if (!idFormat.test(id)) throw missing();
    const job = Object.values(repo.read().jobs).find(item => item.owner === owner && item.artifact?.id === id);
    if (!job || job.state !== 'ready' || job.expiresAt <= now()) throw missing();
    const release = take(job.id, exclusive);
    try {
      const root = pathFor(job.id);
      const path = resolve(root, job.artifact.relative);
      verifiedTemporaryPath(path, root, { tree: exclusive });
      return { path, release, jobId: job.id, ...job.artifact };
    } catch (error) {
      release();
      throw error;
    }
  }
  function list(owner) {
    return Object.values(repo.read().jobs).filter(job =>
      job.owner === owner && job.state === 'ready' && job.artifact && job.expiresAt > now()
    ).map(job => {
      const { id, name, size, isDir } = job.artifact;
      return { id, name, size, isDir, expiresAt: job.expiresAt, downloadUrl: isDir ? null : '/api/transfer/file/' + id };
    });
  }
  function recover() {
    configureRoot();
    repo.prepare();
    repo.mutate(store => {
      let changed = false;
      for (const job of Object.values(store.jobs)) {
        if (job.state === 'active' && !leases.has(job.id)) {
          job.state = 'uncertain';
          changed = true;
        }
      }
      return changed;
    });
  }
  async function sweep() {
    configureRoot();
    const items = repo.read().jobs;
    const result = { removed: 0, protected: 0, failed: 0 };
    for (const name of readdirSync(root)) {
      const job = Object.hasOwn(items, name) ? items[name] : null;
      if (!job || !terminal.has(job.state) || job.expiresAt > now() || leases.has(name) || removing.has(name)) {
        result.protected++;
        continue;
      }
      removing.add(name);
      try {
        const target = pathFor(name);
        // Remove only the verified job root. Recursive removal unlinks child symlinks and never traverses them.
        const info = verifiedTemporaryPath(target, root);
        if (!info.isDirectory()) throw unsafe();
        await remove(target);
        repo.mutate(store => { delete store.jobs[name]; });
        result.removed++;
      } catch (error) {
        if (error.code === 'STORE_UNAVAILABLE') throw error;
        result.failed++;
      } finally {
        removing.delete(name);
      }
    }
    return result;
  }
  return { create, get, mark, take, retain, openArtifact, list, recover, sweep, validate: () => repo.read() };
}

export const tempJobs = createTempJobs();
