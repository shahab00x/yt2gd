import { api } from '../api.js';

const HISTORY_KEY = 'yt2gd_history';

function loadHistory() {
  try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); } catch { return []; }
}
function saveHistory(h) {
  localStorage.setItem(HISTORY_KEY, JSON.stringify(h.slice(0, 50)));
}

function getFileIcon(name = '') {
  const ext = name.split('.').pop().toLowerCase();
  const map = { mp4: '🎬', mkv: '🎬', avi: '🎬', mov: '🎬', webm: '🎬',
    mp3: '🎵', wav: '🎵', aac: '🎵', ogg: '🎵', m4a: '🎵',
    pdf: '📄', zip: '🗜', rar: '🗜', jpg: '🖼', jpeg: '🖼', png: '🖼', gif: '🖼',
    exe: '⚙️', msi: '⚙️', dmg: '💿' };
  return map[ext] || '📁';
}

function renderHistory(list) {
  if (!list.length) {
    return `<p class="hint" style="text-align:center; padding: 24px 0;">No transfers yet. Submit a URL above to get started.</p>`;
  }
  return `<div class="history-list">
    ${list.map(item => `
      <div class="history-item">
        <span class="file-icon">${getFileIcon(item.fileName)}</span>
        <div class="file-info">
          <div class="file-name">${item.fileName || 'Unknown file'}</div>
          <div class="file-meta">${item.folder || 'yt2gd'} · ${item.time}</div>
        </div>
        ${item.webViewLink ? `<a href="${item.webViewLink}" target="_blank" class="btn btn-ghost" style="padding:6px 14px;font-size:0.8rem;">View ↗</a>` : ''}
        <span class="badge ${item.success ? 'badge-success' : 'badge-error'}">${item.success ? 'Done' : 'Failed'}</span>
      </div>
    `).join('')}
  </div>`;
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
            <span>Server&nbsp;<code>v${serverVersion}</code></span>
            <span>Client&nbsp;<code>v${clientVersion}</code></span>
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
          <p>Today's uploads will go to <strong>yt2gd / ${today}</strong> on your Google Drive.</p>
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
          <div id="system-status-container">
            <div class="file-meta">Loading...</div>
          </div>
        </div>

        <!-- History Card -->
        <div class="card fade-up" style="animation-delay: 0.1s">
          <div class="card-title">📋 Recent Transfers</div>
          <div id="history-container">${renderHistory(loadHistory())}</div>
        </div>
      </main>
    </div>
  `;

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
      activeContainer.innerHTML = ids.map(id => {
        const t = transfers[id];
        let statusLabel = t.status;
        let badgeClass = '';
        if (t.status === 'downloading') badgeClass = 'badge-success';
        if (t.status === 'uploading') badgeClass = 'badge-success';
        if (t.status === 'paused_quota') {
           statusLabel = 'Paused (Disk/Drive Full)';
           badgeClass = 'badge-error';
        }
        if (t.status === 'paused_user') {
           statusLabel = 'Paused (Waiting for User)';
           badgeClass = 'badge-error';
        }

        const batchInfo = t.batch ? `<div class="file-meta">Batch ${t.batch} of ${t.totalBatches}</div>` : '';

        return `
          <div class="history-item" style="padding: 12px 0; border-bottom: 1px solid var(--border-color);">
            <div class="file-info">
              <div class="file-name" style="font-size:0.95rem;">${t.name || t.url || 'Active Transfer'}</div>
              <div class="file-meta">${statusLabel} · Started ${new Date(t.updatedAt).toLocaleTimeString()}</div>
              ${batchInfo}
            </div>
            <div style="display:flex; gap:8px;">
              ${t.status === 'paused_quota' || t.status === 'paused_user' ? `<button class="btn btn-primary resume-btn" data-id="${id}" data-url="${t.url}" data-batch="${t.nextBatchIndex || 0}" data-torrent-mode="${t.torrentMode || ''}" style="padding:6px 12px; font-size:0.75rem;">Resume</button>` : ''}
              <button class="btn btn-ghost cancel-active-btn" data-id="${id}" style="padding:6px 12px; font-size:0.75rem; color:var(--error);">Cancel</button>
            </div>
          </div>
        `;
      }).join('');

      // Add listeners to new buttons
      activeContainer.querySelectorAll('.resume-btn').forEach(btn => {
         btn.onclick = () => {
            const url = btn.dataset.url;
            const batch = btn.dataset.batch;
            const torrentMode = btn.dataset.torrentMode;
            document.getElementById('file-url').value = url;
            document.getElementById('file-url').dataset.startBatch = batch;
            // Restore torrentMode so the resumed transfer uses the correct mode
            const torrentModeEl = document.getElementById('torrent-mode');
            if (torrentModeEl && torrentMode) torrentModeEl.value = torrentMode;
            document.getElementById('file-url').dispatchEvent(new Event('input'));
            document.getElementById('transfer-btn').click();
         };
      });
      activeContainer.querySelectorAll('.cancel-active-btn').forEach(btn => {
         btn.onclick = async () => {
            const transferId = btn.dataset.id;
            await api.cancelTransfer(transferId);
         };
      });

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
      const diskPercent = data.disk.total > 0 ? ((data.disk.used / data.disk.total) * 100).toFixed(0) : 0;
      const diskColor = diskPercent > 90 ? 'var(--error)' : diskPercent > 70 ? '#f0ad4e' : 'var(--success)';

      let tmpItems = '';
      if (data.tmp.contents.length > 0) {
        tmpItems = `<div style="display:flex; flex-direction:column; gap:8px; margin-top:12px;">` + 
          data.tmp.contents.map(f => `
            <div class="history-item" style="padding: 10px 14px; display: flex; justify-content: space-between; align-items: center;">
              <div class="file-info" style="display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1;">
                <span class="file-icon" style="font-size: 1.2rem;">${f.isDir ? '📁' : '📄'}</span>
                <div style="min-width: 0; flex: 1;">
                  <div class="file-name" style="font-size:0.85rem; font-weight: 500; text-overflow: ellipsis; overflow: hidden; white-space: nowrap;">${f.name}</div>
                  <div class="file-meta" style="font-size:0.75rem; margin-top:0;">${fmtSize(f.size)}</div>
                </div>
              </div>
              <button class="btn btn-primary manual-upload-btn" data-name="${f.name}" style="padding: 6px 12px; font-size: 0.75rem; white-space: nowrap;">Upload</button>
            </div>
          `).join('') + `</div>`;
      } else {
        tmpItems = '<div class="file-meta" style="padding:8px 0; color:var(--text-muted);">(empty)</div>';
      }

      systemContainer.innerHTML = `
        <div style="margin-bottom:8px;">
          <div class="file-meta" style="margin-bottom:4px;">Disk: ${fmtSize(data.disk.used)} / ${fmtSize(data.disk.total)} (${diskPercent}% used)</div>
          <div style="background:var(--bg-elevated); border-radius:4px; height:8px; overflow:hidden;">
            <div style="background:${diskColor}; height:100%; width:${diskPercent}%; transition:width 0.3s;"></div>
          </div>
        </div>
        <div>
          <div class="file-meta" style="margin-bottom:2px;">Tmp folder: ${fmtSize(data.tmp.size)}</div>
          ${tmpItems}
        </div>
      `;

      // Attach click listeners to the dynamic upload buttons
      systemContainer.querySelectorAll('.manual-upload-btn').forEach(btn => {
        btn.onclick = async () => {
          const targetName = btn.dataset.name;
          btn.disabled = true;
          btn.textContent = 'Uploading...';
          try {
            const res = await api.uploadFiles(targetName);
            alert(`✅ ${res.message || 'Upload complete!'}`);
            await refreshSystemStatus();
          } catch (err) {
            console.error('Manual upload failed:', err);
            alert(`❌ Upload failed: ${err.message}`);
            btn.disabled = false;
            btn.textContent = 'Upload';
          }
        };
      });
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
      await api.clearTmp();
      await refreshSystemStatus();
    } catch (err) {
      console.error('Failed to clear tmp:', err);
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
      resultBox.className = 'alert alert-success';
      
      if (uploadToDrive) {
        resultBox.innerHTML = `✅ <span><strong>${data.fileName}</strong> uploaded to <em>${data.folder}</em>${data.webViewLink ? ` &nbsp;<a href="${data.webViewLink}" target="_blank" style="color:var(--success);">View on Drive ↗</a>` : ''}</span>`;
      } else {
        resultBox.innerHTML = `✅ <span><strong>${data.fileName}</strong> download initiated successfully!</span>`;
        // Trigger browser-level direct download
        if (data.downloadUrl) {
          const a = document.createElement('a');
          a.href = data.downloadUrl;
          a.download = data.fileName;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
        }
      }
      resultBox.style.display = 'flex';

      const history = loadHistory();
      history.unshift({ 
        fileName: data.fileName, 
        folder: uploadToDrive ? data.folder : 'Browser (Direct)', 
        webViewLink: uploadToDrive ? data.webViewLink : null, 
        time: new Date().toLocaleString(), 
        success: true 
      });
      saveHistory(history);
      document.getElementById('history-container').innerHTML = renderHistory(history);
      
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
      resultBox.innerHTML = isCancelled ? `🛑 ${msg}` : `❌ ${msg}`;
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
      await api.transfer(url, format, quality, isLive, torrentMode, startBatchIndex, uploadToDrive, audioLanguage);
    } catch (err) {
      if (!transferComplete) {
        activeTransfer = false;
        evtSource.close();
        progressSection.style.display = 'none';
        
        const isCancelled = err.message.toLowerCase().includes('cancel');
        resultBox.className = 'alert alert-error';
        resultBox.innerHTML = isCancelled ? `🛑 ${err.message}` : `❌ ${err.message}`;
        resultBox.style.display = 'flex';

        if (!isCancelled) {
          const history = loadHistory();
          history.unshift({ fileName: url.split('/').pop().split('?')[0] || 'unknown', folder: uploadToDrive ? 'yt2gd' : 'Browser', time: new Date().toLocaleString(), success: false });
          saveHistory(history);
          document.getElementById('history-container').innerHTML = renderHistory(history);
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
