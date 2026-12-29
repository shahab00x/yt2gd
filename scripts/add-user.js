/**
 * Admin CLI — Add a user to settings.json
 * Usage: node scripts/add-user.js <username> <password>
 *
 * This is the ONLY way to add users. There is no self-registration.
 */
import bcrypt from 'bcryptjs';
import { DATA_DIR } from '../server/services/runtime-paths.js';
import { updateSettings } from '../server/services/settings.js';

const [,, username, password] = process.argv;

if (!username || !password) {
  console.error('Usage: node scripts/add-user.js <username> <password>');
  process.exit(1);
}

try {
  const passwordHash = await bcrypt.hash(password, 12);
  const added = updateSettings(settings => {
    settings.users ??= [];
    if (settings.users.some(user => user.username === username)) return false;
    settings.users.push({ username, passwordHash });
    return true;
  });
  if (added) {
    console.log(`User "${username}" added to settings in ${DATA_DIR}.`);
  } else {
    console.error(`User "${username}" already exists.`);
    process.exitCode = 1;
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
