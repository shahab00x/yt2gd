import { CookieProfileError, leaseProfile, updateProfileHealth } from './cookie-profiles.js';
import { loadSettings } from './settings.js';
import { syncDriveCookies } from './drive-cookie-sync.js';
import { redactTransportText } from './transport-text.js';

const cooldown = 30 * 60_000;
const driveCookieSyncTimeout = 5_000;
const sessionLimit = /session has been rate[- ]limited by YouTube/i;
const classification = [
  ['YTDLP_THROTTLED', sessionLimit, 'YouTube is limiting this session.'],
  ['COOKIE_EXPIRED', /(?:provided youtube account cookies are no longer valid|(?:youtube|account|session|authentication) cookies (?:have expired|are (?:expired|invalid)|are no longer valid)|youtube session (?:has expired|is invalid))/i, 'The YouTube session has expired. Replace the cookie profile.'],
  ['YTDLP_THROTTLED', /http error 429|too many requests/i, 'YouTube is limiting requests. Try again later.'],
  ['YTDLP_ACCESS', /http error (?:401|403)|sign in|login required|private video|forbidden/i, 'The source requires access or is restricted.'],
  ['YTDLP_TLS', /certificate.verify|certificate verification|tls error|ssl error/i, 'The source TLS certificate could not be verified.'],
  ['YTDLP_NETWORK', /timeout|timed out|connection reset|network is unreachable|http error 5\d{2}/i, 'The source did not respond. Try again later.'],
  ['YTDLP_STORAGE', /no space left|read.only file system|permission denied/i, 'The download could not write its local files.'],
  ['YTDLP_FORMAT', /requested format is not available|no video formats/i, 'The selected download format is unavailable.'],
];

export function isYouTubeUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.port &&
      (url.hostname === 'youtu.be' || url.hostname === 'youtube.com' || url.hostname.endsWith('.youtube.com'));
  } catch { return false; }
}

function sessionWait(delay) {
  const error = new CookieProfileError('YTDLP_THROTTLED', 'YouTube has rate-limited this session. Waiting before retrying.', 429);
  error.retryAfterMs = delay;
  return error;
}

function failureInfo(error) {
  const message = String(error.stderr || error.message || '');
  return classification.find(([, pattern]) => pattern.test(message)) ||
    ['YTDLP_FAILED', null, 'YouTube download or metadata lookup failed.'];
}

export const classifyYtdlpFailure = error => failureInfo(error)[0];

export function validateProfileOrder(ids) {
  if (ids === null) return null;
  const known = new Set((loadSettings().cookieProfiles || []).map(profile => profile.id));
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length || ids.some(id => !known.has(id))) {
    throw new CookieProfileError('PROFILE_SELECTION_INVALID', 'Select distinct, available cookie profiles in priority order.');
  }
  return ids.slice();
}

export async function withYoutubeCookies(url, {
  ids = null, preferred = null, signal, readOnly = false, now = Date.now, canRotate = () => true,
  syncDrive = syncDriveCookies, syncTimeoutMs = driveCookieSyncTimeout,
}, run) {
  signal?.throwIfAborted();
  if (!isYouTubeUrl(url) || (Array.isArray(ids) && ids.length === 0)) {
    return { value: await run({ cookiesPath: null, profileId: null }), profileId: null };
  }
  let syncTimer;
  try {
    await Promise.race([
      Promise.resolve().then(syncDrive),
      new Promise((_, reject) => {
        syncTimer = setTimeout(() => reject(new Error('Google Drive cookie check timed out.')), syncTimeoutMs);
      }),
    ]);
  } catch (error) {
    console.warn(`[Drive cookies] Could not check Google Drive; using available server cookie profiles: ${redactTransportText(error.message).slice(0, 500)}`);
  } finally {
    clearTimeout(syncTimer);
  }
  const settings = loadSettings();
  const configured = settings.cookieProfiles || [];
  const driveProfiles = configured.filter(profile => profile.source === 'drive' && profile.driveAvailable !== false);
  const selected = ids === null
    ? configured.filter(profile => profile.source !== 'drive' || profile.driveAvailable !== false).map(profile => profile.id)
    : ids.filter(id => {
        const profile = configured.find(item => item.id === id);
        return !profile || profile.source !== 'drive' || profile.driveAvailable !== false;
      });
  const ordered = [];
  const add = id => { if (!ordered.includes(id)) ordered.push(id); };
  for (const id of selected) {
    for (const profile of driveProfiles.filter(item => item.supersedesProfileId === id)) add(profile.id);
    add(id);
  }
  for (const profile of driveProfiles) add(profile.id);
  if (ids?.length && !ordered.length) {
    throw new CookieProfileError('COOKIES_UNAVAILABLE', 'No selected cookie profile is available. Review the selection in Settings.', 409);
  }
  if (!ordered.length) {
    if (settings.cookieMigrationError || settings.cookiesPath) {
      throw new CookieProfileError('COOKIES_UNAVAILABLE', 'Repair the legacy cookie profile in Settings or choose anonymous access.', 409);
    }
    return { value: await run({ cookiesPath: null, profileId: null }), profileId: null };
  }

  const candidates = [...new Set(ordered.includes(preferred) ? [preferred, ...ordered] : ordered)];
  let next = Infinity;
  for (const id of candidates) {
    signal?.throwIfAborted();
    const profile = (loadSettings().cookieProfiles || []).find(item => item.id === id);
    if (!profile) continue;
    const time = now();
    if (profile.cooldownUntil > time) {
      if (profile.errorCode === 'YTDLP_THROTTLED') throw sessionWait(profile.cooldownUntil - time);
      next = Math.min(next, profile.cooldownUntil);
      continue;
    }
    let lease;
    try { lease = leaseProfile(id); }
    catch (error) {
      if (!(error instanceof CookieProfileError) || error.code !== 'COOKIES_UNAVAILABLE') throw error;
      continue;
    }
    try {
      const value = await run({ cookiesPath: lease.path, profileId: id });
      signal?.throwIfAborted();
      if (!readOnly) {
        updateProfileHealth(lease, { status: 'available', lastSuccessAt: now(), cooldownUntil: null });
      }
      return { value, profileId: id, profileVersion: lease.version };
    } catch (error) {
      signal?.throwIfAborted();
      if (error.code === 'STORE_UNAVAILABLE') throw error;
      const [code, , message] = failureInfo(error);
      if (code === 'YTDLP_THROTTLED' && sessionLimit.test(error.stderr || error.message)) {
        const delay = Math.max(60 * 60_000, error.retryAfterMs || 0);
        if (!readOnly) updateProfileHealth(lease, { status: 'error', cooldownUntil: now() + delay, errorCode: code });
        throw sessionWait(delay);
      }
      if (code !== 'COOKIE_EXPIRED') throw new CookieProfileError(code, message, 422);
      const cooldownUntil = now() + cooldown;
      next = Math.min(next, cooldownUntil);
      if (!readOnly) updateProfileHealth(lease, { status: 'expired', cooldownUntil, errorCode: code });
      if (!canRotate()) throw new CookieProfileError(code, message, 422);
    } finally {
      lease.release();
    }
  }
  if (!Number.isFinite(next)) {
    throw new CookieProfileError('COOKIES_UNAVAILABLE', 'No selected cookie profile is available. Review the selection in Settings.', 409);
  }
  const error = new CookieProfileError('COOKIES_WAIT', 'All eligible cookie profiles are cooling down. Replace an expired session or wait to retry.', 503);
  error.retryAfterMs = Math.max(0, next - now());
  throw error;
}
