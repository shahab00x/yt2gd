import express from 'express';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import authRoutes from './routes/auth.js';
import transferRoutes from './routes/transfer.js';
import systemRoutes from './routes/system.js';
import bastyonRoutes from './routes/bastyon.js';
import bastyonWatchersRoutes from './routes/bastyon-watchers.js';
import gdriveWatchersRoutes from './routes/gdrive-watchers.js';
import { installRequestSecurity } from './services/request-security.js';
import { CODE_ROOT } from './services/runtime-paths.js';
import { WatcherRunError } from './services/watchers/runner.js';
import { StoreUnavailableError } from './services/json-repository.js';
import { busyResponse, work } from './services/deployment/drain.js';

export function createApp({ deployment, updateBinary, serveClient = true, log = console, env = process.env } = {}) {
  const app = express();
  app.locals.deployment = deployment;
  app.locals.updateBinary = updateBinary;

  // Global request logger for debugging
  app.use((req, res, next) => {
    log.info(`[SERVER] Incoming request: ${req.method} ${req.path}`);
    next();
  });

  installRequestSecurity(app, env);
  app.use(express.json({ limit: '20mb' }));
  app.use(express.urlencoded({ extended: true, limit: '20mb' }));

  // Hold writes during a release switch. Logins and deployment status remain available.
  app.use('/api', (req, res, next) => {
    if (req.path === '/auth/login' || req.path === '/auth/logout') return next();
    if (!work.paused || req.method === 'OPTIONS') return next();
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (['/auth/me', '/auth/info', '/auth/settings', '/auth/cookies/status', '/system/commits',
        '/system/app-operation', '/system/status', '/system/ytdlp-version'].includes(req.path)) return next();
    }
    return busyResponse(res);
  });

  // API Routes
  app.use('/api/auth', authRoutes);
  app.use('/api/transfer', transferRoutes);
  app.use('/api/system', systemRoutes);
  app.use('/api/bastyon', bastyonRoutes);
  app.use('/api/bastyon/watchers', bastyonWatchersRoutes);
  app.use('/api/gdrive/watchers', gdriveWatchersRoutes);

  // Serve the Vite production build (when running in production)
  const clientDistPath = join(CODE_ROOT, 'client/dist');
  if (serveClient && existsSync(clientDistPath)) {
    app.use(express.static(clientDistPath));
    app.get('*', (req, res) => {
      res.sendFile(join(clientDistPath, 'index.html'));
    });
  }

  // Global error handler
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof WatcherRunError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    if (err instanceof StoreUnavailableError) {
      return res.status(503).json({ error: err.message, code: err.code, details: err.details });
    }
    const status = Number.isInteger(err.status) && err.status >= 400 && err.status <= 599 ? err.status : 500;
    log.error(`[SERVER ERROR] ${req.method} ${req.path} ${status}`);
    res.status(status).json({ error: status < 500 ? 'The request could not be processed.' : 'Internal server error.' });
  });

  return app;
}
