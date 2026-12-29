import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import format from './contract.json' with { type: 'json' };

export const contract = Object.freeze(format);
export const fullHash = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const terminal = new Set(['succeeded', 'failed', 'restored']);

export function compatible(value) {
  return value?.launcher === contract.launcher && value?.storage === contract.storage;
}

export function releaseEligible(value) {
  return compatible(value) && value.delivery === contract.delivery;
}

export function openJournal(home) {
  const file = join(home, 'state.json');
  function requirePrivateHome() {
    const info = lstatSync(home);
    if (!info.isDirectory() || (process.platform !== 'win32' && (info.mode & 0o077))) {
      throw new Error('The deployment directory must be private.');
    }
  }

  function read() {
    try {
      requirePrivateHome();
      const state = JSON.parse(readFileSync(file, 'utf8'));
      if (!compatible(state.contract) || !fullHash.test(state.active?.hash)) throw new Error();
      return state;
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw new Error('Deployment journal is unreadable. Check the private deployment directory.');
    }
  }

  function write(state) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    requirePrivateHome();
    const temporary = join(home, `.state-${randomUUID()}`);
    try {
      const fd = openSync(temporary, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify(state));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, file);
      // A replacement must survive a restart, including loss of power after rename.
      if (process.platform !== 'win32') {
        const directory = openSync(home, 'r');
        try { fsyncSync(directory); } finally { closeSync(directory); }
      }
    } finally {
      rmSync(temporary, { force: true });
    }
    return state;
  }

  return {
    home,
    read,
    initialize: hash => read() || write({ contract, active: { hash, directory: null }, previous: null, operation: null }),
    update: change => write(change(read())),
  };
}
