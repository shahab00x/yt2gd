import { Router } from 'express';
import bcrypt from 'bcryptjs';
import multer from 'multer';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { readFile } from 'fs/promises';
import { newCsrfToken } from '../services/request-security.js';
import { trackWork } from '../services/deployment/drain.js';
import { loadSettings, updateGdriveSettings } from '../services/settings.js';
import {
  CookieProfileError, MAX_COOKIE_BYTES, deleteProfile, leaseProfile, listProfiles, orderProfiles, saveProfile,
  updateProfileHealth,
} from '../services/cookie-profiles.js';
import { listWatchers as bastyonWatchers } from '../services/bastyon/watchers.js';
import { listWatchers as driveWatchers } from '../services/gdrive-auto/watchers.js';
import { testCookieProfile } from '../services/cookie-test.js';
import { invalidateDriveCookieSync } from '../services/drive-cookie-sync.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const uploadCookies = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_COOKIE_BYTES, files: 1, fields: 1, fieldSize: 1024, parts: 3 },
}).single('cookies');

const router = Router();

router.get('/csrf', (req, res) => {
  req.session.csrfToken ??= newCsrfToken();
  res.set('Cache-Control', 'no-store').json({ csrfToken: req.session.csrfToken });
});

/**
 * POST /api/auth/login
 * Body: { username, password }
 * Validates against admin-defined users in settings.json
 */
router.post('/login', async (req, res, next) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required.' });
    }

    const settings = loadSettings();
    const user = (settings.users || []).find(u => u.username === username);

    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials.' });
    }

    const match = await bcrypt.compare(password, user.passwordHash);
    if (!match) {
      return res.status(401).json({ error: 'Invalid credentials.' });
    }

    await new Promise((resolve, reject) => req.session.regenerate(err => err ? reject(err) : resolve()));
    req.session.user = { username: user.username };
    req.session.csrfToken = newCsrfToken();
    await new Promise((resolve, reject) => req.session.save(err => err ? reject(err) : resolve()));
    res.set('Cache-Control', 'no-store').json({ success: true, username: user.username, csrfToken: req.session.csrfToken });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/auth/logout
 */
router.post('/logout', (req, res, next) => {
  const { secure, httpOnly, sameSite } = req.session.cookie;
  req.session.destroy(err => {
    if (err) return next(err);
    res.clearCookie('connect.sid', { secure, httpOnly, sameSite });
    res.json({ success: true });
  });
});

/**
 * GET /api/auth/me
 * Returns current session user, or 401 if not logged in.
 */
router.get('/me', (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated.' });
  }
  res.json({ username: req.session.user.username });
});

/**
 * GET /api/auth/settings
 * Returns current Google Drive settings (secrets masked for safety).
 */
router.get('/settings', requireAuth, (req, res) => {
  const settings = loadSettings();
  const gd = settings.googleDrive || {};
  res.json({
    clientId: gd.clientId || '',
    clientSecret: gd.clientSecret ? '••••••••' : '',
    redirectUri: gd.redirectUri || '',
    hasRefreshToken: !!gd.refreshToken,
    torrentBatchSizeGB: settings.torrentBatchSizeGB || 12
  });
});

/**
 * POST /api/auth/settings
 * Saves Google Drive credentials. Only updates provided fields.
 */
router.post('/settings', requireAuth, (req, res) => {
  const { clientId, clientSecret, redirectUri, refreshToken } = req.body;
  const current = loadSettings().googleDrive || {};

  updateGdriveSettings({
    clientId: clientId || current.clientId,
    clientSecret: clientSecret && clientSecret !== '••••••••' ? clientSecret : current.clientSecret,
    redirectUri: redirectUri || current.redirectUri,
    refreshToken: refreshToken || current.refreshToken
  }, req.body.torrentBatchSizeGB);

  res.json({ success: true });
});

function profileRequest(action) {
  return trackWork(async (req, res) => {
    try {
      return await action(req, res);
    } catch (error) {
      if (error instanceof CookieProfileError) {
        return res.status(error.statusCode).json({ code: error.code, error: error.message, ...(error.details || {}) });
      }
      if (error instanceof multer.MulterError) {
        const tooLarge = error.code === 'LIMIT_FILE_SIZE';
        return res.status(tooLarge ? 413 : 400).json({
          code: tooLarge ? 'COOKIES_TOO_LARGE' : 'COOKIES_INVALID',
          error: tooLarge ? 'Cookie files must be 5 MiB or smaller.' : 'Provide a name and one cookie file.',
        });
      }
      throw error;
    }
  });
}

async function saveUpload(req, legacy = false) {
  await new Promise((resolve, reject) => {
    uploadCookies(req, req.res, error => error ? reject(error) : resolve());
  });
  if (!req.file) throw new CookieProfileError('COOKIE_FILE_REQUIRED', 'Choose a cookies.txt file.');
  const profile = saveProfile({
    id: req.params.id, name: req.body?.name, text: req.file.buffer, legacy,
    sourceFileName: req.file.originalname,
  });
  invalidateDriveCookieSync();
  return profile;
}

function removeProfile(id) {
  if (loadSettings().cookieProfiles?.some(profile => profile.id === id && profile.source === 'drive')) {
    throw new CookieProfileError('DRIVE_COOKIE_MANAGED', 'This cookie profile is managed by Google Drive. Remove its file from yt2gd/cookies instead.', 409);
  }
  const names = [...bastyonWatchers({ summaries: false }), ...driveWatchers({ summaries: false })]
    .filter(watcher => watcher.cookieProfileIds?.includes(id)).map(watcher => watcher.name);
  if (names.length) {
    const error = new CookieProfileError('PROFILE_IN_USE', 'Remove the profile from these watchers before deleting it.', 409);
    error.details = { watchers: names };
    throw error;
  }
  deleteProfile(id);
}

router.get('/cookie-profiles', requireAuth, profileRequest((req, res) => {
  const settings = loadSettings();
  res.set('Cache-Control', 'no-store').json({ profiles: listProfiles(settings), repairCode: settings.cookieMigrationError || null });
}));
router.post('/cookie-profiles', requireAuth, profileRequest(async (req, res) => {
  res.status(201).json({ profile: await saveUpload(req) });
}));
router.put('/cookie-profiles/order', requireAuth, profileRequest((req, res) => {
  res.json({ profiles: orderProfiles(req.body?.ids) });
}));
router.put('/cookie-profiles/:id', requireAuth, profileRequest(async (req, res) => {
  if (loadSettings().cookieProfiles?.some(profile => profile.id === req.params.id && profile.source === 'drive')) {
    throw new CookieProfileError('DRIVE_COOKIE_MANAGED', 'This cookie profile is managed by Google Drive. Update its file in yt2gd/cookies instead.', 409);
  }
  res.json({ profile: await saveUpload(req) });
}));
router.delete('/cookie-profiles/:id', requireAuth, profileRequest((req, res) => {
  removeProfile(req.params.id);
  res.json({ success: true });
}));
router.post('/cookie-profiles/:id/test', requireAuth, profileRequest(async (req, res) => {
  const lease = leaseProfile(req.params.id);
  try {
    const test = req.app.locals.testCookieProfile || testCookieProfile;
    const status = await test({ cookiesPath: lease.path });
    const profile = updateProfileHealth(lease, {
      status: status === 'verified' ? 'verified' : 'unverified',
      ...(status === 'verified' ? { lastSuccessAt: Date.now(), cooldownUntil: null } : {}),
    });
    if (!profile) throw new CookieProfileError('PROFILE_NOT_FOUND', 'Cookie profile not found.', 404);
    res.json({ profile });
  } catch (error) {
    if (error instanceof CookieProfileError && error.code === 'PROFILE_NOT_FOUND') throw error;
    const profile = updateProfileHealth(lease, { status: 'error', errorCode: 'COOKIE_TEST_FAILED' });
    res.status(422).json({ code: 'COOKIE_TEST_FAILED', error: 'The cookie test could not verify access.', profile });
  } finally {
    lease.release();
  }
}));

router.post('/cookies', requireAuth, profileRequest(async (req, res) => {
  await saveUpload(req, true);
  res.json({ success: true, message: 'Default cookie profile saved.' });
}));
router.delete('/cookies', requireAuth, profileRequest((req, res) => {
  const id = loadSettings().legacyCookieProfileId;
  if (id) removeProfile(id);
  res.json({ success: true, message: 'Default cookie profile removed.' });
}));
router.get('/cookies/status', requireAuth, (req, res) => {
  const settings = loadSettings();
  res.set('Cache-Control', 'no-store').json({
    hasCookies: Boolean(settings.legacyCookieProfileId && listProfiles(settings).some(profile => profile.id === settings.legacyCookieProfileId)),
    repairCode: settings.cookieMigrationError || null,
  });
});

/**
 * GET /api/info
 * Returns server version from package.json.
 */
router.get('/info', async (req, res) => {
  try {
    const pkgPath = join(__dirname, '../../package.json');
    const pkg = JSON.parse(await readFile(pkgPath, 'utf-8'));
    res.json({ version: pkg.version, name: pkg.name });
  } catch {
    res.json({ version: 'unknown' });
  }
});

// Middleware: require authenticated session
export function requireAuth(req, res, next) {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated.' });
  }
  next();
}

export default router;
