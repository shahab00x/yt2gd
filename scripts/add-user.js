/**
 * Admin CLI — Add a user to settings.json
 * Usage: node scripts/add-user.js <username> <password>
 *
 * This is the ONLY way to add users. There is no self-registration.
 */
import bcrypt from 'bcryptjs';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { join } from 'path';
import { DATA_DIR, LEGACY_SETTINGS_PATH } from '../server/services/runtime-paths.js';

const SETTINGS_PATH = join(DATA_DIR, 'settings.json');

const [,, username, password] = process.argv;

if (!username || !password) {
  console.error('Usage: node scripts/add-user.js <username> <password>');
  process.exit(1);
}

let settings = { users: [], googleDrive: { clientId: '', clientSecret: '', redirectUri: '', refreshToken: '' } };
const currentPath = existsSync(SETTINGS_PATH) ? SETTINGS_PATH : LEGACY_SETTINGS_PATH;
if (existsSync(currentPath)) {
  settings = JSON.parse(readFileSync(currentPath, 'utf-8'));
}

if (!settings.users) settings.users = [];

if (settings.users.find(u => u.username === username)) {
  console.error(`❌ User "${username}" already exists.`);
  process.exit(1);
}

const SALT_ROUNDS = 12;
const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);

settings.users.push({ username, passwordHash });
mkdirSync(DATA_DIR, { recursive: true });
writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2), { mode: 0o600 });

console.log(`✅ User "${username}" added successfully.`);
