import { api } from '../api.js';
import { diskUsage, element, externalLink, safeDownloadUrl } from '../dom.js';

const HISTORY_KEY = 'yt2gd_history';

function loadHistory() {
  try {
    const list = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
    return Array.isArray(list) ? list.filter(item => item && typeof item === 'object') : [];
  } catch { return []; }
}
function saveHistory(h) {
  localStorage.setItem(HISTORY_KEY, JSON.stringify(h.slice(0, 50)));
}

function getFileIcon(name = '') {
  const ext = String(name ?? '').split('.').pop().toLowerCase();
  const map = { mp4: '🎬', mkv: '🎬', avi: '🎬', mov: '🎬', webm: '🎬',
    mp3: '🎵', wav: '🎵', aac: '🎵', ogg: '🎵', m4a: '🎵',
    pdf: '📄', zip: '🗜', rar: '🗜', jpg: '🖼', jpeg: '🖼', png: '🖼', gif: '🖼',
    exe: '⚙️', msi: '⚙️', dmg: '💿' };
  return Object.hasOwn(map, ext) ? map[ext] : '📁';
}

export function renderHistory(list) {
  if (!list.length) {
    return element('p', {
      className: 'hint', style: 'text-align:center;padding:24px 0',
      text: 'No transfers yet. Submit a URL above to get started.',
    });
  }
  const history = element('div', { className: 'history-list' });
  for (const item of list) {
    const row = element('div', { className: 'history-item' });
    const info = element('div', { className: 'file-info' });
    info.append(
      element('div', { className: 'file-name', text: item.fileName || 'Unknown file' }),
      element('div', { className: 'file-meta', text: `${item.folder || 'yt2gd'} · ${item.time ?? ''}` }),
    );
    row.append(element('span', { className: 'file-icon', text: getFileIcon(item.fileName) }), info);
    const link = externalLink(item.webViewLink, 'View ↗', { className: 'btn btn-ghost', style: 'padding:6px 14px;font-size:0.8rem' });
    if (link) row.append(link);
    row.append(element('span', {
      className: item.success ? 'badge badge-success' : 'badge badge-error',
      text: item.success ? 'Done' : 'Failed',
    }));
    history.append(row);
  }
  return history;
}

function isYouTubeUrl(url) {
  try {
    const { hostname } = new URL(url);
    return hostname.includes('youtube.com') || hostname.includes('youtu.be');
  } catch { return false; }
}

function isMagnetUrl(url) {
  return typeof url === 'string' && url.startsWith('magnet:?');
}

export async function renderDashboard(username, onNavigate) {
  const today = new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric' });
  const app = document.getElementById('app');

  // Fetch server version
  let serverVersion = '…';
  try {
    const info = await api.getInfo();
    serverVersion = info.version || 'unknown';
  } catch { serverVersion = 'unavailable'; }

  // Client version from Vite env (set in vite.config.js)
  const clientVersion = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'dev';

  app.innerHTML = `
    <div class="app-layout">
      <!-- Sidebar -->
      <aside class="sidebar">
        <div class="sidebar-logo">
          <div class="logo-icon">⬆</div>
          <span>yt2gd</span>
        </div>
        <nav class="sidebar-nav">
          <button class="nav-item active" id="nav-dashboard">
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
          <button class="nav-item" id="nav-settings">
            <span class="nav-icon">⚙️</span> Settings
          </button>
        </nav>
        <div class="sidebar-footer">
          <div class="version-info">
            <span>Server&nbsp;<code><span id="server-version"></span></code></span>
            <span>Client&nbsp;<code><span id="client-version"></span></code></span>
          </div>
          <button id="logout-btn" class="nav-item" style="color: var(--error);">
            <span class="nav-icon">🚪</span> Sign Out
          </button>
        </div>
      </aside>

      <!-- Content -->
      <main class="main-content">
        <div class="page-header fade-up">
          <h1>Transfer a File</h1>
          <p>Today's uploads will go to <strong>yt2gd / <span id="dashboard-date"></span></strong> on your Google Drive.</p>
        </div>

        <!-- Transfer Card -->
        <div class="card fade-up">
          <div class="card-title">🔗 File URL</div>
          <div class="url-input-wrap">
            <input id="file-url" class="form-control" type="url"
              placeholder="https://youtube.com/watch?v=… or a direct file URL" />
            <button id="transfer-btn" class="btn btn-primary" style="white-space:nowrap;">
              Upload to Drive
            </button>
            <button id="download-btn" class="btn btn-ghost" style="white-space:nowrap;">
              Download
            </button>
          </div>

          <!-- YouTube options (hidden until YouTube URL is detected) -->
          <div id="yt-options" style="display:none; margin-top:16px;">
            <div style="display:flex; gap:12px; flex-wrap:wrap; align-items:center;">
              <div class="form-group" style="margin:0; flex:1; min-width:140px;">
                <label for="yt-format" style="font-size:0.82rem;">Format</label>
                <select id="yt-format" class="form-control" style="padding:8px 10px;">
                  <option value="video">🎬 Video</option>
                  <option value="audio">🎵 Audio only</option>
                </select>
              </div>
              <div class="form-group" style="margin:0; flex:1; min-width:140px;">
                <label for="yt-quality" style="font-size:0.82rem;">Quality</label>
                <select id="yt-quality" class="form-control" style="padding:8px 10px;">
                  <option value="best">Best available</option>
                  <option value="1080">1080p</option>
                  <option value="720">720p</option>
                  <option value="480">480p</option>
                  <option value="360">360p</option>
                  <option value="worst">Lowest</option>
                </select>
              </div>
              <div class="form-group" style="margin:0; flex:1; min-width:140px;">
                <label for="yt-audio-language" style="font-size:0.82rem;">Audio Track</label>
                <select id="yt-audio-language" class="form-control" style="padding:8px 10px;">
                  <option value="original">Original (default)</option>
                  <option value="en">English</option>
                  <option value="fa">Farsi</option>
                  <option value="ar">Arabic</option>
                  <option value="tr">Turkish</option>
                  <option value="fr">French</option>
                  <option value="de">German</option>
                  <option value="es">Spanish</option>
                  <option value="pt">Portuguese</option>
                  <option value="ru">Russian</option>
                  <option value="hi">Hindi</option>
                  <option value="ja">Japanese</option>
                  <option value="ko">Korean</option>
                </select>
              </div>
              <div class="form-group" style="margin:0; display:flex; align-items:center; gap:8px; padding-top:20px;">
                <input type="checkbox" id="yt-live" style="width:18px; height:18px; cursor:pointer;" />
                <label for="yt-live" style="font-size:0.82rem; cursor:pointer; user-select:none; margin-bottom:0;">Live Mode</label>
              </div>
            </div>
            <p class="hint" style="margin-top:8px;">🍪 Cookies will be used automatically if uploaded in Settings.</p>
          </div>

          <!-- Torrent options (hidden until magnet URL is detected) -->
          <div id="torrent-options" style="display:none; margin-top:16px;">
            <div style="display:flex; gap:12px; flex-wrap:wrap; align-items:center;">
              <div class="form-group" style="margin:0; flex:1; min-width:140px;">
                <label for="torrent-mode" style="font-size:0.82rem;">Upload Mode</label>
                <select id="torrent-mode" class="form-control" style="padding:8px 10px;">
                  <option value="zip">🗜️ ZIP (single file)</option>
                  <option value="folder">📁 Folder (saves disk space)</option>
                </select>
              </div>
              <div id="batch-selection-group" class="form-group" style="margin:0; flex:1; min-width:140px; display:none;">
                <label for="torrent-start-batch" style="font-size:0.82rem;">Start from Batch</label>
                <input id="torrent-start-batch" class="form-control" type="number" min="1" value="1" style="padding:8px 10px;" />
              </div>
            </div>
            <p class="hint" style="margin-top:8px;">💡 Folder mode uploads files directly to Drive without zipping. You can start from a specific batch if needed.</p>
          </div>

          <p class="hint" id="url-hint" style="margin-top:8px;">Paste a YouTube link or a direct file URL.</p>

          <!-- Progress section -->
          <div id="progress-section" style="display:none; margin-top: 24px;">
            <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px;">
              <div class="progress-label" style="margin-top: 0; display: inline-flex; align-items: center; gap: 10px;">
                <span id="progress-step">Connecting…</span>
                <span id="progress-detail" style="font-size:0.8rem; color:var(--text-secondary);"></span>
              </div>
              <button id="cancel-btn" class="btn btn-ghost" style="padding: 4px 10px; font-size: 0.75rem; color: var(--error); border-color: var(--error-bg);">Stop</button>
            </div>
            <div class="progress-wrap" style="margin-top: 0;">
              <div class="progress-bar-bg">
                <div class="progress-bar-fill" id="progress-fill" style="width: 0%;"></div>
              </div>
            </div>
          </div>

          <div id="transfer-result" style="margin-top:20px; display:none;"></div>
        </div>

        <!-- Active Transfers (Persisted) -->
        <div id="active-transfers-section" style="display:none; margin-bottom: 24px;">
           <div class="card fade-up">
              <div class="card-title" style="display:flex; justify-content:space-between; align-items:center;">
                <span>⏳ Active Transfers</span>
                <span class="badge" style="background:var(--bg-elevated); color:var(--text-secondary); font-size:0.7rem;">Persisted</span>
              </div>
              <div id="active-transfers-container"></div>
           </div>
        </div>

        <!-- System Status -->
        <div class="card fade-up" style="animation-delay: 0.05s">
          <div class="card-title" style="display:flex; justify-content:space-between; align-items:center;">
            <span>💾 System Status</span>
            <button id="clear-tmp-btn" class="btn btn-ghost" style="padding:4px 10px; font-size:0.75rem; color:var(--error);">Clear Tmp</button>
          </div>
          <p id="tmp-cleanup-result" class="hint" role="status"></p>
          <div id="system-status-container">
            <div class="file-meta">Loading...</div>
          </div>
        </div>

        <!-- History Card -->
        <div class="card fade-up" style="animation-delay: 0.1s">
          <div class="card-title" id="history-title">📋 Recent Transfers</div>
          <div id="history-container" class="scrollable-history" role="region" aria-labelledby="history-title" tabindex="0"></div>
        </div>
      </main>
    </div>
  `;

  document.getElementById('server-version').textContent = `v${serverVersion}`;
  document.getElementById('client-version').textContent = `v${clientVersion}`;
  document.getElementById('dashboard-date').textContent = today;
  const historyContainer = document.getElementById('history-container');
  historyContainer.replaceChildren(renderHistory(loadHistory()));

  // Navigation
  document.getElementById('nav-bastyon').addEventListener('click', () => onNavigate('bastyon'));
  document.getElementById('nav-bastyon-auto').addEventListener('click', () => onNavigate('bastyon-auto'));
  document.getElementById('nav-gdrive-auto').addEventListener('click', () => onNavigate('gdrive-auto'));
  document.getElementById('nav-settings').addEventListener('click', () => onNavigate('settings'));
  document.getElementById('logout-btn').addEventListener('click', async () => {
    await api.logout();
    onNavigate('logout');
  });

  // Active Transfers Polling
  const activeContainer = document.getElementById('active-transfers-container');
  const activeSection = document.getElementById('active-transfers-section');

  async function refreshActiveTransfers() {
    try {
      const transfers = await api.getTransferList();
      const ids = Object.keys(transfers);
      
      if (ids.length === 0) {
        activeSection.style.display = 'none';
        return;
      }
      
      activeSection.style.display = 'block';
      const rows = ids.map(id => {
        const transfer = transfers[id];
        const paused = transfer.status === 'paused_quota' || transfer.status === 'paused_user';
        const status = transfer.status === 'paused_quota' ? 'Paused (Disk/Drive Full)'
          : transfer.status === 'paused_user' ? 'Paused (Waiting for User)' : transfer.status;
        const row = element('div', { className: 'history-item', style: 'padding:12px 0;border-bottom:1px solid var(--border-color)' });
        const info = element('div', { className: 'file-info' });
        info.append(
          element('div', { className: 'file-name', style: 'font-size:0.95rem', text: transfer.name || transfer.url || 'Active Transfer' }),
          element('div', { className: 'file-meta', text: `${status} · Started ${new Date(transfer.updatedAt).toLocaleTimeString()}` }),
        );
        if (transfer.batch) info.append(element('div', { className: 'file-meta', text: `Batch ${transfer.batch} of ${transfer.totalBatches}` }));
        const actions = element('div', { style: 'display:flex;gap:8px' });
        if (paused) {
          const resume = element('button', { className: 'btn btn-primary resume-btn', style: 'padding:6px 12px;font-size:0.75rem', text: 'Resume' });
          resume.addEventListener('click', () => {
            const field = document.getElementById('file-url');
            field.value = transfer.url || '';
            field.dataset.resumeId = id;
            field.dataset.startBatch = transfer.nextBatchIndex || 0;
            const mode = document.getElementById('torrent-mode');
            if (mode && transfer.torrentMode) mode.value = transfer.torrentMode;
            field.dispatchEvent(new Event('input'));
            document.getElementById('transfer-btn').click();
          });
          actions.append(resume);
        }
        const cancel = element('button', {
          className: 'btn btn-ghost cancel-active-btn', style: 'padding:6px 12px;font-size:0.75rem;color:var(--error)', text: 'Cancel',
        });
        cancel.addEventListener('click', () => api.cancelTransfer(id));
        actions.append(cancel);
        row.append(info, actions);
        return row;
      });
      activeContainer.replaceChildren(...rows);

    } catch (err) { console.error('Failed to fetch transfers:', err); }
  }

  refreshActiveTransfers();
  const pollInterval = setInterval(refreshActiveTransfers, 5000);

  // --- System Status Widget ---
  const systemContainer = document.getElementById('system-status-container');

  function fmtSize(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
    return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  }

  async function refreshSystemStatus() {
    try {
      const data = await api.getSystemStatus();
      const heading = element('div', { className: 'file-meta', text: `Available downloads · ${fmtSize(data.tmp.size)}` });
      const items = element('div', { style: 'display:flex;flex-direction:column;gap:8px;margin-top:12px' });
      if (!data.tmp.contents.length) {
        items.append(element('div', { className: 'file-meta', style: 'color:var(--text-muted)', text: '(empty)' }));
      }
      for (const file of data.tmp.contents) {
        const row = element('div', { className: 'history-item', style: 'padding:10px 14px;display:flex;justify-content:space-between;align-items:center' });
        const info = element('div', { className: 'file-info', style: 'display:flex;align-items:center;gap:10px;min-width:0;flex:1' });
        const details = element('div', { style: 'min-width:0;flex:1' });
        details.append(
          element('div', { className: 'file-name', style: 'font-size:0.85rem;font-weight:500;text-overflow:ellipsis;overflow:hidden;white-space:nowrap', text: file.name }),
          element('div', { className: 'file-meta', style: 'font-size:0.75rem;margin-top:0', text: fmtSize(file.size) }),
        );
        info.append(element('span', { className: 'file-icon', text: file.isDir ? '📁' : '📄' }), details);
        const upload = element('button', { className: 'btn btn-primary manual-upload-btn', style: 'padding:6px 12px;font-size:0.75rem;white-space:nowrap', text: 'Upload' });
        upload.addEventListener('click', async () => {
          upload.disabled = true;
          upload.textContent = 'Uploading...';
          try {
            const res = await api.uploadFiles(file.id);
            alert(`✅ ${res.message || 'Upload complete!'}`);
            await refreshSystemStatus();
          } catch (err) {
            alert(`❌ Upload failed: ${err.message}`);
            upload.disabled = false;
            upload.textContent = 'Upload';
          }
        });
        const fileActions = element('div', { style: 'display:flex;gap:8px' });
        const href = safeDownloadUrl(file.downloadUrl);
        if (href) {
          const link = element('a', { className: 'btn btn-ghost', text: 'Download' });
          link.href = href;
          link.download = '';
          fileActions.append(link);
        }
        if (file.id) fileActions.append(upload);
        row.append(info, fileActions);
        items.append(row);
      }
      systemContainer.replaceChildren(diskUsage(data.disk, fmtSize), heading, items);
    } catch (err) {
      systemContainer.innerHTML = `<div class="file-meta" style="color:var(--error);">Failed to load system status</div>`;
    }
  }

  refreshSystemStatus();
  const systemPoll = setInterval(refreshSystemStatus, 10000);

  document.getElementById('clear-tmp-btn').addEventListener('click', async () => {
    const btn = document.getElementById('clear-tmp-btn');
    btn.disabled = true;
    btn.textContent = 'Clearing...';
    try {
      const cleanup = await api.clearTmp();
      document.getElementById('tmp-cleanup-result').textContent =
        `Removed ${cleanup.removed} · Protected ${cleanup.protected} · Failed ${cleanup.failed}`;
      await refreshSystemStatus();
    } catch (err) {
      document.getElementById('tmp-cleanup-result').textContent = err.message;
    }
    btn.disabled = false;
    btn.textContent = 'Clear Tmp';
  });
  
  // Clean up intervals on navigation
  const originalOnNavigate = onNavigate;
  onNavigate = (target) => {
    clearInterval(pollInterval);
    clearInterval(systemPoll);
    originalOnNavigate(target);
  };

  // Show/hide YouTube/torrent options based on URL input
  const fileUrlInput = document.getElementById('file-url');
  const ytOptions = document.getElementById('yt-options');
  const torrentOptions = document.getElementById('torrent-options');

  fileUrlInput.addEventListener('input', () => {
    const url = fileUrlInput.value.trim();
    const urlHint = document.getElementById('url-hint');
    
    if (isYouTubeUrl(url)) {
      ytOptions.style.display = 'block';
      torrentOptions.style.display = 'none';
      urlHint.innerHTML = '✨ YouTube link detected. Select quality and format.';
    } else if (isMagnetUrl(url)) {
      ytOptions.style.display = 'none';
      torrentOptions.style.display = 'block';
      urlHint.innerHTML = '🧲 Magnet link detected. Choose upload mode.';
      // Trigger mode change logic to show/hide batch input
      document.getElementById('torrent-mode').dispatchEvent(new Event('change'));
    } else {
      ytOptions.style.display = 'none';
      torrentOptions.style.display = 'none';
      urlHint.innerHTML = 'Paste a YouTube link, a Magnet link, or a direct file URL.';
    }
  });

  document.getElementById('torrent-mode').addEventListener('change', (e) => {
    const group = document.getElementById('batch-selection-group');
    if (e.target.value === 'folder') {
      group.style.display = 'block';
    } else {
      group.style.display = 'none';
    }
  });

  // Transfer
  const transferBtn = document.getElementById('transfer-btn');
  const cancelBtn = document.getElementById('cancel-btn');
  const progressSection = document.getElementById('progress-section');
  const progressFill = document.getElementById('progress-fill');
  const progressStep = document.getElementById('progress-step');
  const progressDetail = document.getElementById('progress-detail');
  const resultBox = document.getElementById('transfer-result');

  let activeTransfer = false;

  cancelBtn.addEventListener('click', async () => {
    if (!activeTransfer) return;
    cancelBtn.disabled = true;
    cancelBtn.textContent = 'Stopping…';
    try {
      await api.cancelTransfer();
    } catch (err) {
      console.error('Cancel failed:', err);
    }
  });

  async function startTransfer(uploadToDrive = true) {
    const url = fileUrlInput.value.trim();
    if (!url) { fileUrlInput.focus(); return; }

    const format = document.getElementById('yt-format')?.value || 'video';
    const quality = document.getElementById('yt-quality')?.value || 'best';
    const isLive = document.getElementById('yt-live')?.checked || false;
    const torrentMode = document.getElementById('torrent-mode')?.value || null;
    const audioLanguage = document.getElementById('yt-audio-language')?.value || 'original';
    
    let startBatchIndex = parseInt(fileUrlInput.dataset.startBatch || '0', 10);
    if (!startBatchIndex && torrentMode === 'folder') {
      const manualBatch = parseInt(document.getElementById('torrent-start-batch')?.value || '1', 10);
      startBatchIndex = Math.max(0, manualBatch - 1);
    }
    const resumeId = fileUrlInput.dataset.resumeId;
    delete fileUrlInput.dataset.resumeId;
    delete fileUrlInput.dataset.startBatch;

    // Reset UI
    activeTransfer = true;
    resultBox.style.display = 'none';
    progressSection.style.display = 'block';
    progressFill.style.width = '5%';
    progressStep.textContent = 'Connecting…';
    progressDetail.textContent = '';
    
    // Disable both buttons and show spinner on the clicked one
    transferBtn.disabled = true;
    const downloadBtn = document.getElementById('download-btn');
    if (downloadBtn) downloadBtn.disabled = true;

    if (uploadToDrive) {
      transferBtn.innerHTML = '<span class="spinner"></span>';
    } else {
      if (downloadBtn) downloadBtn.innerHTML = '<span class="spinner"></span>';
    }
    cancelBtn.disabled = false;
    cancelBtn.textContent = 'Stop';

    // Open SSE stream BEFORE posting the transfer request
    const evtSource = api.openProgressStream();
    let transferComplete = false;

    evtSource.addEventListener('status', (e) => {
      const data = JSON.parse(e.data);
      if (data.phase === 'download') {
        progressStep.textContent = 'Downloading…';
        progressFill.style.width = '10%';
      } else if (data.phase === 'upload') {
        progressStep.textContent = uploadToDrive ? 'Uploading to Drive…' : 'Packaging / Preparing ZIP…';
        progressFill.style.width = '55%';
      }
    });

    evtSource.addEventListener('progress', (e) => {
      const data = JSON.parse(e.data);
      if (data.phase === 'download') {
        let percent = data.percent;
        if (percent === undefined && data.line) {
          const m = data.line.match(/(\d+(?:\.\d+)?)%/);
          if (m) percent = parseFloat(m[1]);
        }
        if (percent !== undefined) progressFill.style.width = `${Math.min(percent * 0.5, 50)}%`;
        progressDetail.textContent = data.label || (data.line ? data.line.substring(0, 100) : '');
      } else if (data.phase === 'upload') {
        if (data.percent) progressFill.style.width = `${50 + Math.min(data.percent * 0.45, 45)}%`;
        progressDetail.textContent = data.label || '';
      }
    });

    evtSource.addEventListener('done', (e) => {
      transferComplete = true;
      activeTransfer = false;
      evtSource.close();
      progressFill.style.width = '100%';
      progressStep.textContent = 'Complete!';
      progressDetail.textContent = '';

      const data = JSON.parse(e.data);
      const downloadUrl = uploadToDrive ? null : safeDownloadUrl(data.downloadUrl);
      const success = uploadToDrive || Boolean(downloadUrl);
      resultBox.className = success ? 'alert alert-success' : 'alert alert-error';
      const label = element('span');
      label.append(element('strong', { text: data.fileName }));
      resultBox.replaceChildren(success ? '✅ ' : '❌ ', label);

      if (uploadToDrive) {
        label.append(' uploaded to ', element('em', { text: data.folder }));
        const link = externalLink(data.webViewLink, 'View on Drive ↗', { style: 'color:var(--success)' });
        if (link) label.append(' ', link);
      } else if (downloadUrl) {
        label.append(' download initiated successfully!');
        const anchor = element('a');
        anchor.href = downloadUrl;
        anchor.download = String(data.fileName ?? '');
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
      } else {
        label.append(' could not be downloaded from this application.');
      }
      resultBox.style.display = 'flex';

      const history = loadHistory();
      history.unshift({ 
        fileName: data.fileName, 
        folder: uploadToDrive ? data.folder : 'Browser (Direct)', 
        webViewLink: uploadToDrive ? data.webViewLink : null, 
        time: new Date().toLocaleString(), 
        success,
      });
      saveHistory(history);
      historyContainer.replaceChildren(renderHistory(history));
      
      fileUrlInput.value = '';
      ytOptions.style.display = 'none';
      torrentOptions.style.display = 'none';
      
      transferBtn.disabled = false;
      transferBtn.textContent = 'Upload to Drive';
      if (downloadBtn) {
        downloadBtn.disabled = false;
        downloadBtn.textContent = 'Download';
      }
      setTimeout(() => { progressSection.style.display = 'none'; }, 2000);
    });

    evtSource.addEventListener('error', (e) => {
      if (transferComplete) return;
      activeTransfer = false;
      evtSource.close();
      let msg = 'Transfer failed.';
      try { msg = JSON.parse(e.data).message || msg; } catch {}
      
      const isCancelled = msg.toLowerCase().includes('cancel');
      
      progressSection.style.display = 'none';
      resultBox.className = 'alert alert-error';
      resultBox.textContent = isCancelled ? `🛑 ${msg}` : `❌ ${msg}`;
      resultBox.style.display = 'flex';
      
      transferBtn.disabled = false;
      transferBtn.textContent = 'Upload to Drive';
      if (downloadBtn) {
        downloadBtn.disabled = false;
        downloadBtn.textContent = 'Download';
      }
    });

    // Now fire the actual request (non-blocking — progress comes through SSE)
    try {
      await api.transfer(url, format, quality, isLive, torrentMode, startBatchIndex, uploadToDrive, audioLanguage, resumeId);
    } catch (err) {
      if (!transferComplete) {
        activeTransfer = false;
        evtSource.close();
        progressSection.style.display = 'none';
        
        const isCancelled = err.message.toLowerCase().includes('cancel');
        resultBox.className = 'alert alert-error';
        resultBox.textContent = isCancelled ? `🛑 ${err.message}` : `❌ ${err.message}`;
        resultBox.style.display = 'flex';

        if (!isCancelled) {
          const history = loadHistory();
          history.unshift({ fileName: url.split('/').pop().split('?')[0] || 'unknown', folder: uploadToDrive ? 'yt2gd' : 'Browser', time: new Date().toLocaleString(), success: false });
          saveHistory(history);
          historyContainer.replaceChildren(renderHistory(history));
        }
        transferBtn.disabled = false;
        transferBtn.textContent = 'Upload to Drive';
        if (downloadBtn) {
          downloadBtn.disabled = false;
          downloadBtn.textContent = 'Download';
        }
      }
    }
  }

  transferBtn.addEventListener('click', () => startTransfer(true));
  
  const downloadBtn = document.getElementById('download-btn');
  if (downloadBtn) {
    downloadBtn.addEventListener('click', () => startTransfer(false));
  }

  // Allow Enter key to trigger default upload to Drive
  fileUrlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') startTransfer(true);
  });
}
