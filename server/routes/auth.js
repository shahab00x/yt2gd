import { Router } from 'express';
import bcrypt from 'bcryptjs';
import multer from 'multer';
import { existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { readFile } from 'fs/promises';
import { newCsrfToken } from '../services/request-security.js';
import { DATA_DIR } from '../services/runtime-paths.js';
import { trackWork } from '../services/deployment/drain.js';
import { loadSettings, updateGdriveSettings, updateCookiesPath } from '../services/settings.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Cookies file upload — store in data/ directory to avoid triggering file watchers
const cookiesStorage = multer.diskStorage({
  destination: DATA_DIR,
  filename: (req, file, cb) => cb(null, 'cookies.txt'),
});
const uploadCookies = multer({ storage: cookiesStorage });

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

/**
 * POST /api/auth/cookies
 * Accepts a cookies.txt file upload and stores it in the project root.
 */
router.post('/cookies', requireAuth, trackWork(async (req, res) => {
  loadSettings();
  mkdirSync(DATA_DIR, { recursive: true });
  await new Promise((resolve, reject) => {
    uploadCookies.single('cookies')(req, res, err => err ? reject(err) : resolve());
  });
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded.' });
  }
  const cookiesPath = req.file.path;
  updateCookiesPath(cookiesPath);
  res.json({ success: true, message: 'cookies.txt saved.' });
}));

/**
 * DELETE /api/auth/cookies
 * Removes the stored cookies.txt reference from settings.
 */
router.delete('/cookies', requireAuth, (req, res) => {
  updateCookiesPath(null);
  res.json({ success: true, message: 'Cookies removed.' });
});

/**
 * GET /api/auth/cookies/status
 * Returns whether a cookies.txt is currently saved.
 */
router.get('/cookies/status', requireAuth, (req, res) => {
  const settings = loadSettings();
  const hasCookies = !!(settings.cookiesPath && existsSync(settings.cookiesPath));
  res.json({ hasCookies });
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
