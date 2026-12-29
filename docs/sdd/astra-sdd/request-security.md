# Production browser and proxy configuration

Set `NODE_ENV=production` and a private, randomly generated `SESSION_SECRET` in the PM2 environment. Use a stable secret for the installation. Keep it outside the release checkout. Set `APP_ORIGINS` to the comma-separated list of HTTP origins used to open the browser app. For example, enter `https://yt2gd.example.com` without a trailing slash or path. Serve production browser traffic over HTTPS.

When a reverse proxy terminates TLS, set `APP_TRUST_PROXY` to the proxy's actual IP address or narrow subnet. For a proxy on the same host connecting over loopback, use `loopback` and keep the backend port private. Configure the proxy to overwrite forwarded headers and set `X-Forwarded-Proto` to the original request scheme. Use a single application process. Sessions are held by that process, so users sign in again after a restart. [Express proxy configuration](https://expressjs.com/en/guide/behind-proxies/), [Express session options](https://expressjs.com/en/resources/middleware/session/)

For local development, the default allowlist accepts loopback origins on ports 3000 and 5173 and on the configured server port. Vite can continue proxying `/api` over loopback. If you set `APP_ORIGINS` explicitly, include any development origins you use.

API clients obtain a token from `GET /api/auth/csrf` and keep the accompanying session cookie. Send the token in `X-CSRF-Token` on every state-changing request, including login and multipart upload. Login returns a new session cookie and token. After a token error, obtain the current token before retrying an action. Event streams use the authenticated cookie and a GET request.

Managed yt-dlp commands skip user and system yt-dlp configuration files so that local overrides cannot turn off certificate verification. Supply cookies through the application Settings. [yt-dlp configuration](https://github.com/yt-dlp/yt-dlp#configuration)
