import { api } from '../api.js';
import { operationKey, watchDeployment } from './deployment-status.js';

export function renderSettings(username, onNavigate) {
  const app = document.getElementById('app');

  app.innerHTML = `
    <div class="app-layout">
      <!-- Sidebar -->
      <aside class="sidebar">
        <div class="sidebar-logo">
          <div class="logo-icon">⬆</div>
          <span>yt2gd</span>
        </div>
        <nav class="sidebar-nav">
          <button class="nav-item" id="nav-dashboard">
            <span class="nav-icon">🏠</span> Dashboard
          </button>
          <button class="nav-item" id="nav-bastyon">
            <span class="nav-icon">📤</span> Bastyon Uploader
          </button>
          <button class="nav-item" id="nav-bastyon-auto">
            <span class="nav-icon">🤖</span> Bastyon Auto
          </button>
          <button class="nav-item" id="nav-gdrive-auto">
            <span class="nav-icon">☁️</span> Google Drive Auto
          </button>
          <button class="nav-item active" id="nav-settings">
            <span class="nav-icon">⚙️</span> Settings
          </button>
        </nav>
        <div class="sidebar-footer">
          <button id="logout-btn" class="nav-item" style="color: var(--error);">
            <span class="nav-icon">🚪</span> Sign Out
          </button>
        </div>
      </aside>

      <!-- Content -->
      <main class="main-content">
        <div class="page-header fade-up">
          <h1>Settings</h1>
          <p>Configure your Google Drive OAuth credentials below. These are stored on the server.</p>
        </div>

        <!-- Google Drive Card -->
        <div class="card fade-up">
          <div class="card-title">☁️ Google Drive Configuration</div>

          <div id="settings-load-error" class="alert alert-error" style="display:none; margin-bottom:20px;"></div>

          <div class="settings-grid">
            <div class="form-group">
              <label for="clientId">Client ID</label>
              <input id="clientId" class="form-control" type="text"
                placeholder="xxxxxxxx.apps.googleusercontent.com" />
            </div>
            <div class="form-group">
              <label for="clientSecret">Client Secret</label>
              <input id="clientSecret" class="form-control" type="password"
                placeholder="Leave blank to keep existing" />
              <p class="hint">Leave blank to keep the existing secret.</p>
            </div>
            <div class="form-group">
              <label for="redirectUri">Redirect URI</label>
              <input id="redirectUri" class="form-control" type="text"
                placeholder="http://localhost" />
            </div>
            <div class="form-group">
              <label for="refreshToken">Refresh Token</label>
              <input id="refreshToken" class="form-control" type="password"
                placeholder="Leave blank to keep existing" />
              <p class="hint">Leave blank to keep the existing token.</p>
            </div>
            <div class="form-group">
              <label for="torrentBatchSizeGB">Torrent Batch Size (GB)</label>
              <input id="torrentBatchSizeGB" class="form-control" type="number" step="0.5" min="1"
                placeholder="12" />
              <p class="hint">Max space to use for torrent batches before uploading.</p>
            </div>
          </div>

          <div id="settings-result" style="margin-top:4px; display:none;"></div>

          <div class="divider"></div>

          <div style="display:flex; justify-content:flex-end;">
            <button id="save-settings-btn" class="btn btn-primary">
              Save Settings
            </button>
          </div>
        </div>

        <!-- yt-dlp Cookies Card -->
        <div class="card fade-up" style="animation-delay:0.1s;">
          <div class="card-title">🍪 yt-dlp Cookies</div>
          <p style="color:var(--text-secondary); font-size:0.9rem; margin-bottom:16px;">
            Upload a <code style="background:var(--bg-elevated);padding:2px 6px;border-radius:4px;">cookies.txt</code>
            file exported from your browser to allow yt-dlp to bypass age restrictions and bot checks on YouTube.
          </p>

          <div id="cookies-status-msg" style="margin-bottom:14px;"></div>

          <div style="display:flex; gap:12px; align-items:center; flex-wrap:wrap;">
            <input id="cookies-file-input" type="file" accept=".txt" style="display:none;" />
            <button id="cookies-upload-btn" class="btn btn-ghost">📂 Upload cookies.txt</button>
            <button id="cookies-remove-btn" class="btn btn-ghost" style="color:var(--error); display:none;">🗑 Remove Cookies</button>
          </div>

          <div id="cookies-result" style="margin-top:12px; display:none;"></div>
        </div>

        <!-- yt-dlp Engine Card -->
        <div class="card fade-up" style="animation-delay:0.2s;">
          <div class="card-title">🚀 yt-dlp Engine</div>
          <p style="color:var(--text-secondary); font-size:0.9rem; margin-bottom:16px;">
            View the currently installed yt-dlp version and trigger manual updates to the latest nightly build.
          </p>

          <div style="display:flex; gap:12px; align-items:center; flex-wrap:wrap; margin-bottom:16px;">
            <span style="font-weight:500; color:var(--text-secondary); font-size:0.9rem;">Installed Version:</span>
            <span id="ytdlp-version-badge" class="badge" style="background:var(--bg-elevated);color:var(--text-secondary);">Loading...</span>
          </div>

          <div style="display:flex; gap:12px; align-items:center; flex-wrap:wrap;">
            <button id="ytdlp-update-btn" class="btn btn-ghost">⚡ Update yt-dlp</button>
          </div>

          <div id="ytdlp-update-result" style="margin-top:12px; display:none;"></div>
        </div>

        <!-- System Management Card -->
        <div class="card fade-up" style="animation-delay:0.3s;">
          <div class="card-title">⚙️ System Management</div>
          <p style="color:var(--text-secondary); font-size:0.9rem; margin-bottom:16px;">
            Update from the configured release branch or roll back to an eligible commit.
          </p>

          <div style="font-weight:600; color:var(--text-primary); font-size:0.95rem; margin-bottom:12px;">Recent Commit History:</div>
          <div id="commits-list-container" style="margin-bottom:20px; display:flex; flex-direction:column; gap:8px;">
            <div style="color:var(--text-secondary); text-align:center; padding:12px;">Loading commit history...</div>
          </div>

          <div style="display:flex; justify-content:flex-start;">
            <button id="app-update-btn" class="btn btn-primary" disabled>
              Update Application
            </button>
          </div>
          <p id="app-operation-status" role="status"></p>
          <button id="app-status-retry" class="btn btn-ghost" type="button" hidden>Check Deployment Status</button>
        </div>

        <!-- How to get credentials -->
        <div class="card fade-up" style="animation-delay:0.4s;">
          <div class="card-title">📖 How to Get Google Drive Credentials</div>
          <ol style="padding-left: 20px; line-height: 2; color: var(--text-secondary); font-size:0.9rem;">
            <li>Go to <a href="https://console.cloud.google.com" target="_blank" rel="noopener" style="color:var(--accent-light);">Google Cloud Console</a> and create a project.</li>
            <li>Enable the <strong style="color:var(--text-primary);">Google Drive API</strong>.</li>
            <li>Create OAuth 2.0 credentials (Desktop or Web application).</li>
            <li>Use <a href="https://developers.google.com/oauthplayground" target="_blank" rel="noopener" style="color:var(--accent-light);">OAuth Playground</a> to generate a refresh token with the <code style="background:var(--bg-elevated);padding:2px 6px;border-radius:4px;">drive.file</code> scope.</li>
            <li>Paste the values above and click <strong style="color:var(--text-primary);">Save Settings</strong>.</li>
          </ol>
        </div>
      </main>
    </div>
  `;

  // Navigation
  document.getElementById('nav-dashboard').addEventListener('click', () => onNavigate('dashboard'));
  document.getElementById('nav-bastyon').addEventListener('click', () => onNavigate('bastyon'));
  document.getElementById('nav-bastyon-auto').addEventListener('click', () => onNavigate('bastyon-auto'));
  document.getElementById('nav-gdrive-auto').addEventListener('click', () => onNavigate('gdrive-auto'));
  document.getElementById('logout-btn').addEventListener('click', async () => {
    await api.logout();
    onNavigate('logout');
  });

  // Load existing settings
  api.getSettings().then(s => {
    if (s.clientId) document.getElementById('clientId').value = s.clientId;
    if (s.redirectUri) document.getElementById('redirectUri').value = s.redirectUri;
    if (s.clientSecret) document.getElementById('clientSecret').placeholder = 'Saved (hidden)';
    if (s.hasRefreshToken) document.getElementById('refreshToken').placeholder = 'Saved (hidden)';
    if (s.torrentBatchSizeGB) document.getElementById('torrentBatchSizeGB').value = s.torrentBatchSizeGB;
  }).catch(err => {
    const box = document.getElementById('settings-load-error');
    box.textContent = 'Could not load current settings: ' + err.message;
    box.style.display = 'flex';
  });

  // Save settings
  document.getElementById('save-settings-btn').addEventListener('click', async () => {
    const btn = document.getElementById('save-settings-btn');
    const resultBox = document.getElementById('settings-result');

    resultBox.style.display = 'none';
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span>';

    try {
      await api.saveSettings({
        clientId: document.getElementById('clientId').value.trim(),
        clientSecret: document.getElementById('clientSecret').value,
        redirectUri: document.getElementById('redirectUri').value.trim(),
        refreshToken: document.getElementById('refreshToken').value,
        torrentBatchSizeGB: parseFloat(document.getElementById('torrentBatchSizeGB').value)
      });

      resultBox.className = 'alert alert-success';
      resultBox.textContent = '✅ Settings saved successfully.';
      resultBox.style.display = 'flex';

      // Clear password fields after save
      document.getElementById('clientSecret').value = '';
      document.getElementById('refreshToken').value = '';
      document.getElementById('clientSecret').placeholder = 'Saved (hidden)';
      document.getElementById('refreshToken').placeholder = 'Saved (hidden)';

    } catch (err) {
      resultBox.className = 'alert alert-error';
      resultBox.textContent = '❌ ' + err.message;
      resultBox.style.display = 'flex';
    } finally {
      btn.disabled = false;
      btn.textContent = 'Save Settings';
    }
  });

  // --- Cookies section ---
  const cookiesStatusMsg = document.getElementById('cookies-status-msg');
  const cookiesResult = document.getElementById('cookies-result');
  const cookiesRemoveBtn = document.getElementById('cookies-remove-btn');
  const cookiesFileInput = document.getElementById('cookies-file-input');
  const cookiesUploadBtn = document.getElementById('cookies-upload-btn');

  function setCookiesStatus(hasCookies) {
    if (hasCookies) {
      cookiesStatusMsg.innerHTML = '<span class="badge badge-success">✅ cookies.txt is active</span>';
      cookiesRemoveBtn.style.display = 'inline-flex';
    } else {
      cookiesStatusMsg.innerHTML = '<span class="badge" style="background:var(--bg-elevated);color:var(--text-secondary);">No cookies uploaded</span>';
      cookiesRemoveBtn.style.display = 'none';
    }
  }

  api.getCookiesStatus().then(s => setCookiesStatus(s.hasCookies)).catch(() => {});

  cookiesUploadBtn.addEventListener('click', () => cookiesFileInput.click());

  cookiesFileInput.addEventListener('change', async () => {
    const file = cookiesFileInput.files[0];
    if (!file) return;

    cookiesUploadBtn.disabled = true;
    cookiesUploadBtn.innerHTML = '<span class="spinner"></span>';
    console.log('[SETTINGS] Cookie upload initiated for file:', file.name, 'size:', file.size);
    try {
      await api.uploadCookies(file);
      console.log('[SETTINGS] Cookie upload successful.');
      setCookiesStatus(true);
      cookiesResult.className = 'alert alert-success';
      cookiesResult.textContent = '✅ cookies.txt uploaded successfully.';
      cookiesResult.style.display = 'flex';
    } catch (err) {
      cookiesResult.className = 'alert alert-error';
      cookiesResult.textContent = '❌ ' + err.message;
      cookiesResult.style.display = 'flex';
    } finally {
      cookiesUploadBtn.disabled = false;
      cookiesUploadBtn.textContent = '📂 Upload cookies.txt';
      cookiesFileInput.value = '';
    }
  });

  cookiesRemoveBtn.addEventListener('click', async () => {
    cookiesRemoveBtn.disabled = true;
    try {
      await api.deleteCookies();
      setCookiesStatus(false);
      cookiesResult.className = 'alert alert-success';
      cookiesResult.textContent = '🗑 Cookies removed.';
      cookiesResult.style.display = 'flex';
    } catch (err) {
      cookiesResult.className = 'alert alert-error';
      cookiesResult.textContent = '❌ ' + err.message;
      cookiesResult.style.display = 'flex';
    } finally {
      cookiesRemoveBtn.disabled = false;
    }
  });

  // --- yt-dlp Engine section ---
  const ytdlpVersionBadge = document.getElementById('ytdlp-version-badge');
  const ytdlpUpdateBtn = document.getElementById('ytdlp-update-btn');
  const ytdlpUpdateResult = document.getElementById('ytdlp-update-result');

  async function loadYtdlpVersion() {
    try {
      const data = await api.getYtdlpVersion();
      if (data.success) {
        ytdlpVersionBadge.textContent = data.version;
        ytdlpVersionBadge.className = 'badge badge-success';
        ytdlpVersionBadge.style.background = '';
        ytdlpVersionBadge.style.color = '';
      } else {
        ytdlpVersionBadge.textContent = data.version || 'Not Installed / Error';
        ytdlpVersionBadge.className = 'badge badge-error';
        ytdlpVersionBadge.style.background = '';
        ytdlpVersionBadge.style.color = '';
      }
    } catch (err) {
      ytdlpVersionBadge.textContent = 'Error: ' + err.message;
      ytdlpVersionBadge.className = 'badge badge-error';
      ytdlpVersionBadge.style.background = '';
      ytdlpVersionBadge.style.color = '';
    }
  }

  loadYtdlpVersion();

  ytdlpUpdateBtn.addEventListener('click', async () => {
    ytdlpUpdateBtn.disabled = true;
    ytdlpUpdateBtn.innerHTML = '<span class="spinner"></span> Updating...';
    ytdlpUpdateResult.style.display = 'none';

    try {
      const data = await api.updateYtdlp();
      if (data.success) {
        ytdlpUpdateResult.className = 'alert alert-success';
        ytdlpUpdateResult.textContent = '✅ yt-dlp updated successfully.';
        ytdlpUpdateResult.style.display = 'flex';
        await loadYtdlpVersion();
      } else {
        throw new Error(data.error || 'Failed to update.');
      }
    } catch (err) {
      ytdlpUpdateResult.className = 'alert alert-error';
      ytdlpUpdateResult.textContent = '❌ ' + err.message;
      ytdlpUpdateResult.style.display = 'flex';
    } finally {
      ytdlpUpdateBtn.disabled = false;
      ytdlpUpdateBtn.textContent = '⚡ Update yt-dlp';
    }
  });

  const history = document.getElementById('commits-list-container');
  const update = document.getElementById('app-update-btn');
  const notice = document.getElementById('app-operation-status');
  const retry = document.getElementById('app-status-retry');
  const statuses = {
    preparing: 'Preparing the release',
    building: 'Building the release',
    draining: 'Waiting for active work to finish',
    restarting: 'Restarting the application',
    checking: 'Checking release health',
  };
  let permissions = false;
  let busy = true;
  let watching = false;
  let lastOperationId = null;
  let overlay;

  function setBusy(value) {
    busy = value;
    update.disabled = busy || !permissions;
    for (const button of history.querySelectorAll('button')) button.disabled = busy;
  }

  function showProgress(message) {
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'restart-overlay';
      overlay.setAttribute('role', 'status');
      overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;display:grid;place-items:center;background:rgba(13,13,18,.85);backdrop-filter:blur(8px)';
      const card = document.createElement('div');
      card.className = 'card';
      card.style.cssText = 'padding:32px 48px;text-align:center';
      card.innerHTML = '<span class="spinner"></span><h3></h3>';
      overlay.append(card);
      history.closest('.main-content').append(overlay);
    }
    overlay.querySelector('h3').textContent = message;
  }

  function hideProgress() {
    overlay?.remove();
    overlay = undefined;
  }

  async function loadCommits() {
    try {
      const data = await api.getCommits();
      permissions = data.canDeploy;
      const rows = [...data.commits];
      if (data.activeHash && !rows.some(row => row.isActive)) {
        rows.push({ shortHash: data.activeHash.slice(0, 12), isActive: true, subject: 'Running release outside the recent history' });
      }
      if (data.fallbackHash && data.fallbackHash !== data.activeHash) {
        rows.push({ shortHash: data.fallbackHash.slice(0, 12), subject: 'Previous working release' });
      }
      history.replaceChildren();
      if (data.reason) {
        const reason = document.createElement('p');
        reason.textContent = data.reason;
        history.append(reason);
      }
      for (const row of rows) {
        const item = document.createElement('div');
        item.className = 'commit-item';
        item.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;background:var(--bg-elevated);border:1px solid var(--border);border-radius:var(--radius-sm)';
        const details = document.createElement('div');
        const revision = document.createElement('code');
        revision.textContent = row.shortHash;
        details.append(revision);
        if (row.date) details.append(document.createTextNode(` · ${row.date}`));
        if (row.isActive) {
          const badge = document.createElement('strong');
          badge.className = 'badge badge-success';
          badge.textContent = 'Active';
          details.append(' ', badge);
        }
        const subject = document.createElement('div');
        subject.textContent = row.subject;
        details.append(subject);
        if (row.reason && !row.isActive) {
          const reason = document.createElement('small');
          reason.textContent = row.reason;
          details.append(reason);
        }
        item.append(details);
        if (row.canRollback) {
          const button = document.createElement('button');
          button.className = 'btn btn-ghost rollback-btn';
          button.textContent = 'Rollback';
          button.addEventListener('click', () => submit(
            `Roll back to commit ${row.shortHash}?`, () => api.rollbackApp(row.hash),
          ));
          item.append(button);
        }
        history.append(item);
      }
    } catch (err) {
      permissions = false;
      history.textContent = err.message;
    }
    setBusy(busy);
  }

  function requireLogin() {
    hideProgress();
    sessionStorage.setItem(operationKey, sessionStorage.getItem(operationKey) || 'pending');
    onNavigate('deployment-login');
  }

  async function poll() {
    if (watching) return;
    watching = true;
    const waitingFor = sessionStorage.getItem(operationKey);
    const previous = waitingFor?.startsWith('pending:') ? waitingFor.slice(8) : null;
    retry.hidden = true;
    setBusy(true);
    try {
      await watchDeployment({
        getStatus: api.getAppOperation,
        stopped: () => !history.isConnected,
        accept: operation => previous === null || Boolean(operation && operation.id !== previous),
        onPending(operation) {
          sessionStorage.setItem(operationKey, operation.id);
          showProgress(operation.message || statuses[operation.state] || 'Deployment in progress');
        },
        onLogin: requireLogin,
        onTimeout() {
          hideProgress();
          notice.textContent = 'The deployment status could not be confirmed. Check its status to continue.';
          retry.hidden = false;
        },
        onResult({ operation, activeHash }) {
          const expected = sessionStorage.getItem(operationKey);
          lastOperationId = operation?.id || null;
          sessionStorage.removeItem(operationKey);
          if (operation?.state === 'succeeded' && (expected === operation.id || previous !== null) &&
              activeHash === operation.targetHash && !operation.unchanged) {
            sessionStorage.setItem('yt2gd-return-to-settings', '1');
            window.location.reload();
            return;
          }
          hideProgress();
          if (operation?.message) notice.textContent = operation.message;
          if (operation?.recoveryRequired) retry.hidden = false;
          setBusy(Boolean(operation?.recoveryRequired));
          void loadCommits();
        },
      });
    } finally {
      watching = false;
    }
  }

  async function submit(question, action) {
    if (busy || !confirm(question)) return;
    setBusy(true);
    retry.hidden = true;
    notice.textContent = '';
    showProgress('Preparing the release');
    sessionStorage.setItem(operationKey, `pending:${lastOperationId || ''}`);
    try {
      const outcome = await action();
      if (outcome.operationId) sessionStorage.setItem(operationKey, outcome.operationId);
    } catch (err) {
      if (err.status === 401) {
        requireLogin();
        return;
      }
      if (err.status && err.code !== 'DEPLOYMENT_BUSY') {
        sessionStorage.removeItem(operationKey);
        hideProgress();
        notice.textContent = err.message;
        setBusy(false);
        void loadCommits();
        return;
      }
      // A lost POST response can still mean the operation was accepted. Only poll status.
    }
    await poll();
  }

  update.addEventListener('click', () => submit('Update to the latest upstream release?', api.updateApp));
  retry.addEventListener('click', poll);
  if (sessionStorage.getItem(operationKey)) showProgress('Checking deployment status');
  void poll();
}
