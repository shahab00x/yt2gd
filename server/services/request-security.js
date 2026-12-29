import { randomBytes, timingSafeEqual } from 'node:crypto';
import cors from 'cors';
import session from 'express-session';

const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
const tokenFormat = /^[a-f0-9]{64}$/;

export const newCsrfToken = () => randomBytes(32).toString('hex');

function configuredOrigins(env, production) {
  const port = env.PORT || '3000';
  const defaults = ['localhost', '127.0.0.1', '[::1]'].flatMap(host => [port, '5173'].map(p => `http://${host}:${p}`));
  const configured = env.APP_ORIGINS?.split(',').map(origin => origin.trim()).filter(Boolean);
  if (production && !configured?.length) throw new Error('APP_ORIGINS is required in production.');
  const origins = configured ?? defaults;
  for (const origin of origins) {
    try {
      const url = new URL(origin);
      if (url.origin !== origin || !['http:', 'https:'].includes(url.protocol)) throw new Error();
    } catch {
      throw new Error('APP_ORIGINS must contain exact HTTP or HTTPS origins.');
    }
  }
  return new Set(origins);
}

export function installRequestSecurity(app, env) {
  const production = env.NODE_ENV === 'production';
  const secret = env.SESSION_SECRET;
  if (production && !secret?.trim()) throw new Error('SESSION_SECRET is required in production.');
  const allowed = configuredOrigins(env, production);
  const trustedProxy = env.APP_TRUST_PROXY?.trim();
  if (trustedProxy) app.set('trust proxy', trustedProxy);

  app.use((req, res, next) => {
    const origin = req.get('Origin');
    if (origin !== undefined && !allowed.has(origin)) {
      res.vary('Origin');
      return res.status(403).json({ error: 'This browser origin is not allowed.', code: 'ORIGIN_FORBIDDEN' });
    }
    next();
  });
  app.use(cors({ origin: (origin, callback) => callback(null, allowed.has(origin)), credentials: true }));
  app.use(session({
    secret: secret || newCsrfToken(),
    resave: false,
    saveUninitialized: false,
    cookie: { secure: production, httpOnly: true, sameSite: 'lax', maxAge: 24 * 60 * 60 * 1000 },
  }));
  app.use('/api', (req, res, next) => {
    if (safeMethods.has(req.method)) return next();
    const token = req.get('X-CSRF-Token');
    const expected = req.session.csrfToken;
    if (!expected || !tokenFormat.test(token || '') ||
        !timingSafeEqual(Buffer.from(token, 'hex'), Buffer.from(expected, 'hex'))) {
      return res.status(403).json({ error: 'The security token expired or is missing. Try the action again.', code: 'CSRF_INVALID' });
    }
    next();
  });
}
