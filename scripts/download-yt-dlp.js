#!/usr/bin/env node
import { installYtdlp, restoreYtdlp } from '../server/services/binary-updater.js';

const restore = process.argv.includes('--restore');
try {
  const result = await (restore ? restoreYtdlp() : installYtdlp());
  console.log(`[yt-dlp] ${result.version}${result.changed ? ' active.' : ' already installed.'}`);
} catch (error) {
  console.error(`[yt-dlp] ${error.message}`);
  process.exitCode = restore || process.argv.includes('--force') ? 1 : 0;
}
