import { DATA_DIR } from '../runtime-paths.js';
/**
 * Bastyon account store — name + encrypted WIF in data/bastyon-accounts.json.
 *
 * The plaintext WIF never touches disk, is never returned by an API, and is
 * never logged. Accounts are stored as AES-256-GCM ciphertext (see vault.js);
 * the master passphrase is held only in server memory.
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Account, InvalidKeyError, hexToWif } from './crypto.js';
import * as vault from './vault.js';
import { createJsonRepository, isRecord, uniqueRecords } from '../json-repository.js';

const repository = createJsonRepository({
  path: join(DATA_DIR, 'bastyon-accounts.json'),
  defaults: () => ({ salt: '', accounts: [] }),
  validate: value => isRecord(value) && typeof value.salt === 'string' &&
    uniqueRecords(value.accounts) && value.accounts.every(account =>
      typeof account.name === 'string' && isRecord(account.encryptedWif) &&
      ['iv', 'tag', 'ciphertext'].every(field => typeof account.encryptedWif[field] === 'string'),
    ),
});

export class AccountStoreError extends Error {}
export class DuplicateAccountError extends Error {}

export const loadStore = repository.read;
export const prepareAccounts = repository.prepare;

/** Public listing — id, name, timestamps only; never the WIF (or ciphertext). */
export function listAccounts() {
  return loadStore().accounts.map((a) => ({
    id: a.id,
    name: a.name,
    createdAt: a.createdAt,
  }));
}

/** Raw account record by id, or null. */
export function getAccountById(id) {
  return loadStore().accounts.find((a) => a.id === id) || null;
}

/** Decrypt an account's WIF (requires an unlocked vault). */
export function decryptAccountWif(account) {
  return vault.decryptWif(account.encryptedWif);
}

/**
 * Accept a private key as either a WIF string or a 64-character hex key
 * (converted to WIF server-side, ported from hex_to_wif.py). Returns WIF.
 */
export function normalizePrivateKey(input) {
  const clean = String(input || '').trim();
  if (/^[0-9a-fA-F]{64}$/.test(clean)) {
    return hexToWif(clean); // throws CryptoError on malformed hex
  }
  if (/^[0-9a-fA-F]+$/.test(clean)) {
    throw new AccountStoreError(`Hex private key must be exactly 64 hex characters (got ${clean.length}).`);
  }
  return clean; // assume WIF; Account.fromWif validates checksum/prefix/length
}

/**
 * Create an account: validate the key (WIF or hex), derive the address,
 * encrypt, persist. Requires an unlocked vault.
 */
export function createAccount({ name, wif }) {
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new AccountStoreError('Account name is required.');
  if (!wif) throw new AccountStoreError('Private key is required (WIF or 64-char hex).');

  return repository.mutate(store => {
    if (store.accounts.some(account => account.name.toLowerCase() === cleanName.toLowerCase())) {
      throw new DuplicateAccountError(`An account named "${cleanName}" already exists.`);
    }
    const wifKey = normalizePrivateKey(wif);
    const account = Account.fromWif(wifKey);
    const record = {
      id: `acc_${Date.now()}_${randomUUID().slice(0, 8)}`,
      name: cleanName,
      encryptedWif: vault.encryptWif(wifKey),
      address: account.address,
      network: account.network.name,
      createdAt: Date.now(),
    };
    store.accounts.push(record);
    return { id: record.id, name: record.name, createdAt: record.createdAt };
  });
}

/** Remove an account by id (no decryption needed). Returns true if removed. */
export function deleteAccount(id) {
  return repository.mutate(store => {
    const index = store.accounts.findIndex(account => account.id === id);
    if (index === -1) return false;
    store.accounts.splice(index, 1);
    return true;
  });
}

/** Persist the raw store (used by synchronous passphrase rotation). */
export const saveStoreExposed = repository.replace;

export { InvalidKeyError };
