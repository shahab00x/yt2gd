import { existsSync, readdirSync, statSync, statfsSync } from 'fs';
import { join } from 'path';
import { TMP_DIR, RUNTIME_ROOT } from './runtime-paths.js';

/**
 * Get disk usage for the partition where TMP_DIR resides.
 */
export function getDiskUsage() {
  try {
    const { bsize, blocks, bavail } = statfsSync(existsSync(TMP_DIR) ? TMP_DIR : RUNTIME_ROOT);
    const total = blocks * bsize;
    const free = Math.max(0, bavail * bsize);
    return { total, free, used: total - free };
  } catch (err) {
    console.warn('⚠️ Failed to get disk usage:', err.message);
    return { total: 0, free: 0, used: 0 };
  }
}

/**
 * Recursively calculate directory size in bytes.
 */
export function getDirSize(dirPath) {
  if (!existsSync(dirPath)) return 0;
  let total = 0;
  try {
    const entries = readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += getDirSize(fullPath);
      } else if (entry.isFile()) {
        try { total += statSync(fullPath).size; } catch (_) {}
      }
    }
  } catch (_) {}
  return total;
}
