import { api } from '../api.js';

const AUDIO_TRACKS = [
  { value: 'original', label: 'Original (default)' },
  { value: 'en', label: 'English' },
  { value: 'fa', label: 'Farsi' },
  { value: 'ar', label: 'Arabic' },
  { value: 'tr', label: 'Turkish' },
  { value: 'fr', label: 'French' },
  { value: 'de', label: 'German' },
  { value: 'es', label: 'Spanish' },
  { value: 'pt', label: 'Portuguese' },
  { value: 'ru', label: 'Russian' },
  { value: 'hi', label: 'Hindi' },
  { value: 'ja', label: 'Japanese' },
  { value: 'ko', label: 'Korean' },
];

const state = {
  watchers: [],
  editingId: null,
  checking: {},
  busy: false,
  driveConfigured: false,
  nameTouched: false,
};

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function timeAgo(ts) {
  if (!ts) return 'never';
  const diff = Date.now() - ts;
  if (diff < 60 * 1000) return 'just now';
  if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} min ago`;
  if (diff < 24 * 60 * 60 * 1000) return `${Math.floor(diff / 3600000)} h ago`;
  return new Date(ts).toLocaleString();
}

function statusBadge(w) {
  if (w.lastStatus === 'ok') return '<span class="badge badge-success">✅ Healthy</span>';
  if (w.lastStatus === 'error') return '<span class="badge badge-error">❌ Error</span>';
  return '<span class="badge" style="background:var(--bg-elevated);color:var(--text-secondary);">🆕 Never checked</span>';
}

function sanitizeFolderPreview(name) {
  let s = String(name || '').replace(/[\\/]+/g, '-');
  s = s.replace(/[\u0000-\u001f\u007f]/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/^[. ]+|[. ]+$/g, '');
  if (!s || s === '.' || s === '..') return '';
  return s.slice(0, 120).trim();
}

function audioTrackOptions(selected = 'original') {
  return AUDIO_TRACKS.map((t) => `<option value="${t.value}" ${t.value === selected ? 'selected' : ''}>${esc(t.label)}</option>`).join('');
}

function suggestNameFromUrl(raw) {
  try {
    const u = new URL(raw);
    const segs = u.pathname.split('/').filter(Boolean);
    const tabs = ['videos', 'streams', 'shorts', 'live'];
    const last = (segs[segs.length - 1] || '').toLowerCase();
    const tab = tabs.includes(last) ? last : 'videos';
    let channel = '';
    if (segs[0] && segs[0].startsWith('@')) channel = segs[0].slice(1);
    else if (['channel', 'c', 'user'].includes((segs[0] || '').toLowerCase()) && segs[1]) channel = segs[1];
    if (channel) return `${channel}-${tab}`;
    const list = u.searchParams.get('list');
    if (list) return `playlist-${list.slice(0, 14)}`;
  } catch { /* not a URL yet */ }
  return '';
}

export function renderGdriveAuto(username, onNavigate) {
  const app = document.getElementById('app');

  app.innerHTML = `
    <div class="app-layout">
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
          <button class="nav-item active" id="nav-gdrive-auto">
            <span class="nav-icon">☁️</span> Google Drive Auto
          </button>
          <button class="nav-item" id="nav-settings">
            <span class="nav-icon">⚙️</span> Settings
          </button>
        </nav>
        <div class="sidebar-footer">
          <button id="logout-btn" class="nav-item" style="color: var(--error);">
            <span class="nav-icon">🚪</span> Sign Out
          </button>
        </div>
      </aside>

      <main class="main-content">
        <div class="page-header fade-up">
          <h1>☁️ Google Drive Auto</h1>
          <p>Watch a YouTube channel tab or playlist and upload new videos to a dedicated Google Drive folder.</p>
        </div>

        <div id="drive-banner"></div>

        <div class="card fade-up">
          <div class="card-title" style="display:flex; justify-content:space-between; align-items:center;">
            <span>👀 Watchers</span>
            <span id="watchers-count" class="badge" style="background:var(--bg-elevated); color:var(--text-secondary); font-size:0.7rem;"></span>
          </div>
          <div id="watchers-list-container"><p class="hint" style="padding:12px 0;">Loading watchers…</p></div>
        </div>

        <div class="card fade-up" style="animation-delay:0.05s;">
          <div class="card-title" id="watcher-form-title">＋ Add Watcher</div>
          <div class="settings-grid">
            <div class="form-group">
              <label for="watcher-name">Name / Drive folder</label>
              <input id="watcher-name" class="form-control" type="text" maxlength="120" placeholder="e.g. mojtabavahedi43-streams" />
              <p class="hint" style="margin:4px 0 0;" id="folder-preview">Folder: yt2gd / auto-uploaded / …</p>
            </div>
            <div class="form-group">
              <label for="watcher-type">Source type</label>
              <select id="watcher-type" class="form-control">
                <option value="channel">📺 YouTube channel tab</option>
                <option value="playlist">📋 YouTube playlist</option>
              </select>
            </div>
            <div class="form-group" style="grid-column: 1 / -1;">
              <label for="watcher-url">Source URL</label>
              <input id="watcher-url" class="form-control" type="url" placeholder="https://www.youtube.com/@somechannel/videos or …/streams" />
              <p class="hint" id="watcher-url-hint">Channel: @handle, /channel/…, /c/… or /user/… URL. Use /videos or /streams to watch that exact tab. Live/upcoming streams are skipped; finished streams upload.</p>
            </div>
            <div class="form-group">
              <label for="watcher-format">Format</label>
              <select id="watcher-format" class="form-control">
                <option value="video">🎬 Video</option>
                <option value="audio">🎵 Audio only</option>
              </select>
            </div>
            <div class="form-group">
              <label for="watcher-quality">Video quality</label>
              <select id="watcher-quality" class="form-control">
                <option value="best">Best available</option>
                <option value="1080">1080p</option>
                <option value="720">720p</option>
                <option value="480">480p</option>
                <option value="360">360p</option>
                <option value="worst">Lowest</option>
              </select>
            </div>
            <div class="form-group">
              <label for="watcher-audio">Audio track</label>
              <select id="watcher-audio" class="form-control">${audioTrackOptions()}</select>
            </div>
            <div class="form-group">
              <label for="watcher-interval">Check every (minutes, 5–1440)</label>
              <input id="watcher-interval" class="form-control" type="number" min="5" max="1440" value="15" />
            </div>
            <div class="form-group">
              <label for="watcher-keep">Keep files (1–50)</label>
              <input id="watcher-keep" class="form-control" type="number" min="1" max="50" value="3" />
              <p class="hint" style="margin:4px 0 0;">After each new upload the oldest files beyond this count are deleted from the watcher's Drive folder.</p>
            </div>
            <div class="form-group" style="grid-column: 1 / -1;">
              <label style="display:flex; align-items:center; gap:8px; cursor:pointer;">
                <input id="watcher-first-latest" type="checkbox" checked />
                Upload the newest existing video on the first check
              </label>
              <p class="hint" style="margin:4px 0 0;">Unchecked: remember existing videos and upload only videos that appear after the watcher is created. Applies on the first check and after "Reset history".</p>
            </div>
          </div>
          <p class="hint">Newest-first backlog: if more videos appeared than <strong>keep files</strong>, only the newest <strong>keep files</strong> are downloaded — older ones would be pruned immediately anyway.</p>
          <div style="display:flex; gap:10px; flex-wrap:wrap; align-items:center; margin-top:12px;">
            <button id="watcher-save-btn" class="btn btn-primary">💾 Save Watcher</button>
            <button id="watcher-cancel-btn" class="btn btn-ghost" style="display:none;">Cancel</button>
          </div>
          <div id="watcher-form-msg" style="margin-top:12px; display:none;"></div>
        </div>

        <div class="card fade-up" style="animation-delay:0.1s;">
          <div class="card-title">ℹ️ How it works</div>
          <ul style="color:var(--text-secondary); font-size:0.9rem; line-height:1.7; margin:0; padding-left:20px;">
            <li>Every minute the server checks watchers whose interval has elapsed (one at a time).</li>
            <li>Videos are stored in <strong>yt2gd / auto-uploaded / &lt;watcher-name&gt;</strong> on Google Drive — not in the normal date folders.</li>
            <li>Only the newest <strong>keep files</strong> remain in the folder; older files are permanently deleted after a successful upload.</li>
            <li>Uploaded file names start with the YouTube video id, so a restart cannot upload the same video twice.</li>
            <li>Renaming a watcher renames its Drive folder but never deletes its files. Deleting a watcher leaves the folder untouched.</li>
            <li>No vault is involved: checks run automatically as soon as the server and Google Drive are configured.</li>
          </ul>
        </div>
      </main>
    </div>
  `;

  // ---------------- Navigation ----------------
  document.getElementById('nav-dashboard').addEventListener('click', () => onNavigate('dashboard'));
  document.getElementById('nav-bastyon').addEventListener('click', () => onNavigate('bastyon'));
  document.getElementById('nav-bastyon-auto').addEventListener('click', () => onNavigate('bastyon-auto'));
  document.getElementById('nav-settings').addEventListener('click', () => onNavigate('settings'));
  document.getElementById('logout-btn').addEventListener('click', async () => {
    await api.logout();
    onNavigate('logout');
  });
  document.getElementById('goto-settings-link')?.addEventListener('click', (e) => {
    e.preventDefault();
    onNavigate('settings');
  });

  // ---------------- Data loading ----------------
  async function loadWatchers() {
    try {
      const data = await api.gdriveAuto.watchers.list();
      state.watchers = data.watchers || [];
      renderWatchersList();
    } catch (e) { console.error('Failed to load Drive watchers:', e); }
  }

  async function loadDriveSettings() {
    try {
      const s = await api.getSettings();
      state.driveConfigured = !!(s.clientId && s.clientSecret && s.hasRefreshToken);
      renderDriveBanner();
    } catch (e) { console.error('Failed to load Drive settings:', e); }
  }

  function renderDriveBanner() {
    const banner = document.getElementById('drive-banner');
    if (!banner) return;
    if (state.driveConfigured) {
      banner.innerHTML = '';
      return;
    }
    banner.innerHTML = `
      <div class="alert alert-error fade-up" style="display:flex; margin-bottom:20px;">
        ⚠️ Google Drive credentials are not configured yet —
        <a href="#" id="goto-settings-link" style="color:inherit; font-weight:bold; margin-left:4px;">configure them in Settings</a>.
      </div>`;
    document.getElementById('goto-settings-link')?.addEventListener('click', (e) => {
      e.preventDefault();
      onNavigate('settings');
    });
  }

  function renderWatchersList() {
    const container = document.getElementById('watchers-list-container');
    if (!container) return;
    const countEl = document.getElementById('watchers-count');
    if (countEl) countEl.textContent = `${state.watchers.length} watcher${state.watchers.length === 1 ? '' : 's'}`;
    if (!state.watchers.length) {
      container.innerHTML = '<p class="hint" style="padding:12px 0;">No watchers yet — add one below to start auto-uploading to Drive.</p>';
      return;
    }

    container.innerHTML = state.watchers.map((w) => {
      const checking = !!state.checking[w.id];
      const errors = (w.recentErrors || []).slice(0, 3).map((e) => `
        <div class="file-meta" style="color:var(--error);">❌ ${esc(e.videoId || '')}: ${esc((e.error || '').slice(0, 180))}</div>
      `).join('');
      const folderPath = `yt2gd / auto-uploaded / ${w.folderName || w.name}`;
      const folderLabel = w.driveFolderUrl
        ? `<a href="${esc(w.driveFolderUrl)}" target="_blank" rel="noopener" style="color:var(--accent-light);">${esc(folderPath)}</a>`
        : esc(folderPath);
      return `
      <div class="history-item" style="margin-bottom:10px;">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap;">
          <div>
            <strong>${esc(w.name)}</strong>
            <span class="badge" style="background:var(--bg-elevated); color:var(--text-secondary); margin-left:8px;">${w.type === 'channel' ? '📺 Channel' : '📋 Playlist'}</span>
            ${w.enabled ? '' : '<span class="badge" style="background:var(--bg-elevated); color:var(--text-secondary); margin-left:4px;">Disabled</span>'}
          </div>
          <div>${statusBadge(w)}</div>
        </div>
        <div class="file-meta" style="margin-top:6px;">
          <a href="${esc(w.sourceUrl)}" target="_blank" rel="noopener" style="color:var(--accent-light); word-break:break-all;">${esc(w.sourceUrl)}</a>
        </div>
        <div class="file-meta">📁 ${folderLabel}</div>
        <div class="file-meta">
          🎞 ${esc(w.quality)} ${esc(w.format)} · 🔊 ${esc(w.audioLanguage)} · 🔁 every ${esc(w.checkIntervalMinutes)} min · 📦 keep ${esc(w.keepFiles)} · 🗂 ${esc(w.driveFileCount ?? 0)} file(s) on Drive
        </div>
        <div class="file-meta">
          🕒 checked ${esc(timeAgo(w.lastCheckAt))} · 📤 ${esc(w.uploadsCount || 0)} upload(s)${w.lastUploadAt ? ` · last ${esc(timeAgo(w.lastUploadAt))}` : ''} · 📦 ${esc(w.seenCount || 0)} video(s) remembered
        </div>
        ${w.lastError ? `<div class="file-meta" style="color:var(--warning);">⚠️ ${esc(w.lastError.slice(0, 220))}</div>` : ''}
        ${errors}
        <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:10px;">
          <button class="btn btn-ghost" style="padding:4px 12px; font-size:0.75rem;" data-action="check" data-id="${esc(w.id)}" ${checking ? 'disabled' : ''}>${checking ? '⏳ Checking…' : '🔍 Check now'}</button>
          <button class="btn btn-ghost" style="padding:4px 12px; font-size:0.75rem;" data-action="toggle" data-id="${esc(w.id)}">${w.enabled ? '⏸ Disable' : '▶ Enable'}</button>
          <button class="btn btn-ghost" style="padding:4px 12px; font-size:0.75rem;" data-action="edit" data-id="${esc(w.id)}">✏️ Edit</button>
          <button class="btn btn-ghost" style="padding:4px 12px; font-size:0.75rem;" data-action="reset" data-id="${esc(w.id)}">⟲ Reset history</button>
          <button class="btn btn-ghost" style="padding:4px 12px; font-size:0.75rem; color:var(--error);" data-action="delete" data-id="${esc(w.id)}">🗑 Delete</button>
        </div>
      </div>`;
    }).join('');

    container.querySelectorAll('button[data-action]').forEach((btn) => {
      btn.addEventListener('click', () => handleWatcherAction(btn.dataset.action, btn.dataset.id));
    });
  }

  async function handleWatcherAction(action, id) {
    if (action === 'edit') return startEdit(id);

    if (action === 'reset') {
      const w = state.watchers.find((x) => x.id === id);
      if (!confirm(`Reset history for "${w?.name || id}"? Seen videos, upload log and errors are cleared (settings and Drive files are kept). The next check re-learns existing videos without re-uploading files already on Drive.`)) return;
      try {
        await api.gdriveAuto.watchers.reset(id);
        await loadWatchers();
      } catch (e) { alert(`❌ ${e.message}`); }
      return;
    }

    if (action === 'delete') {
      const w = state.watchers.find((x) => x.id === id);
      if (!confirm(`Delete watcher "${w?.name || id}"? Its Drive folder and files are left untouched.`)) return;
      try {
        await api.gdriveAuto.watchers.remove(id);
        if (state.editingId === id) resetForm();
        await loadWatchers();
      } catch (e) { alert(`❌ ${e.message}`); }
      return;
    }

    if (action === 'toggle') {
      const w = state.watchers.find((x) => x.id === id);
      try {
        await api.gdriveAuto.watchers.update(id, { enabled: !w.enabled });
        await loadWatchers();
        if (!w.enabled) {
          await handleWatcherAction('check', id);
        }
      } catch (e) { alert(`❌ ${e.message}`); }
      return;
    }

    if (action === 'check') {
      state.checking[id] = true;
      renderWatchersList();
      try {
        const res = await api.gdriveAuto.watchers.checkNow(id);
        const r = res.result || {};
        if (r.skipped) {
          alert('Check skipped.');
        } else if (r.setupError) {
          alert(`❌ Check failed: ${r.setupError}`);
        } else if (r.abortedUnstable) {
          alert(`⚠️ ${r.warnings?.[0] || 'Listing looked truncated; nothing was uploaded.'}`);
        } else if (r.seeded) {
          alert(`✅ First check complete — remembered ${r.discovered} existing video(s). Only future videos will upload.`);
        } else {
          const parts = [
            `${r.uploaded?.length || 0} uploaded`,
            `${r.failed?.length || 0} failed`,
          ];
          if (r.skippedExisting) parts.push(`${r.skippedExisting} already on Drive`);
          if (r.skippedByDate) parts.push(`${r.skippedByDate} old (before creation)`);
          if (r.skippedBacklog) parts.push(`${r.skippedBacklog} older backlog skipped`);
          if (r.pruned) parts.push(`${r.pruned} old file(s) deleted`);
          const warning = r.warnings?.length ? ` ⚠️ ${r.warnings[0]}` : '';
          alert(`✅ Checked ${r.checked || 0} video(s): ${parts.join(', ')}.${warning}`);
        }
      } catch (e) { alert(`❌ ${e.message}`); }
      finally {
        delete state.checking[id];
        renderWatchersList();
        await loadWatchers();
      }
    }
  }

  // ---------------- Form ----------------
  const urlInput = document.getElementById('watcher-url');
  const nameInput = document.getElementById('watcher-name');
  const formatInput = document.getElementById('watcher-format');
  const qualityInput = document.getElementById('watcher-quality');

  function updateFolderPreview() {
    const folder = sanitizeFolderPreview(nameInput.value);
    const el = document.getElementById('folder-preview');
    if (!el) return;
    el.textContent = folder ? `Folder: yt2gd / auto-uploaded / ${folder}` : 'Folder: yt2gd / auto-uploaded / …';
  }

  function syncFormatUi() {
    const audio = formatInput.value === 'audio';
    qualityInput.disabled = audio;
    qualityInput.style.opacity = audio ? '0.5' : '1';
  }

  function syncTypeHint() {
    const typeEl = document.getElementById('watcher-type');
    const hintEl = document.getElementById('watcher-url-hint');
    if (!typeEl || !hintEl) return;
    const isPlaylist = typeEl.value === 'playlist';
    hintEl.textContent = isPlaylist
      ? 'Playlist: any public playlist URL containing "list=" or "/playlist". Any newly added video uploads, each once.'
      : 'Channel: @handle, /channel/…, /c/… or /user/… URL. Use /videos or /streams to watch that exact tab. Live/upcoming streams are skipped; finished streams upload.';
  }

  nameInput.addEventListener('input', () => {
    state.nameTouched = true;
    updateFolderPreview();
  });

  urlInput.addEventListener('input', () => {
    if (state.editingId || state.nameTouched) return;
    const suggestion = suggestNameFromUrl(urlInput.value.trim());
    if (suggestion) {
      nameInput.value = suggestion;
      updateFolderPreview();
    }
  });

  document.getElementById('watcher-type').addEventListener('change', () => syncTypeHint());

  formatInput.addEventListener('change', syncFormatUi);
  document.getElementById('watcher-save-btn').addEventListener('click', saveWatcher);
  document.getElementById('watcher-cancel-btn').addEventListener('click', resetForm);

  function readForm() {
    return {
      name: document.getElementById('watcher-name').value.trim(),
      type: document.getElementById('watcher-type').value,
      sourceUrl: document.getElementById('watcher-url').value.trim(),
      format: document.getElementById('watcher-format').value,
      quality: document.getElementById('watcher-quality').value,
      audioLanguage: document.getElementById('watcher-audio').value,
      checkIntervalMinutes: Number(document.getElementById('watcher-interval').value),
      keepFiles: Number(document.getElementById('watcher-keep').value),
      initialMode: document.getElementById('watcher-first-latest').checked ? 'latest' : 'future',
    };
  }

  function showFormMsg(kind, text) {
    const box = document.getElementById('watcher-form-msg');
    if (!box) return;
    box.className = kind === 'ok' ? 'alert alert-success' : 'alert alert-error';
    box.textContent = text;
    box.style.display = 'flex';
  }

  async function saveWatcher() {
    if (state.busy) return;
    state.busy = true;
    try {
      const payload = readForm();
      let watcher;
      let warning = '';
      if (state.editingId) {
        const res = await api.gdriveAuto.watchers.update(state.editingId, payload);
        watcher = res.watcher;
        warning = res.warning || '';
        showFormMsg('ok', `✅ Watcher "${watcher.name}" updated.${warning ? ` ${warning}` : ''}`);
      } else {
        const res = await api.gdriveAuto.watchers.create(payload);
        watcher = res.watcher;
        showFormMsg(
          'ok',
          `✅ Watcher "${watcher.name}" added. ${payload.initialMode === 'latest'
            ? 'The first check will upload the newest existing video.'
            : 'The first check will remember existing videos; only future uploads will go to Drive.'}`,
        );
      }
      resetForm({ keepMsg: true });
      await loadWatchers();
    } catch (e) {
      showFormMsg('error', `❌ ${e.message}`);
    } finally {
      state.busy = false;
    }
  }

  function startEdit(id) {
    const w = state.watchers.find((x) => x.id === id);
    if (!w || !document.getElementById('watcher-name')) return;
    state.editingId = id;
    state.nameTouched = true;
    document.getElementById('watcher-form-title').textContent = `✏️ Edit Watcher — ${w.name}`;
    document.getElementById('watcher-name').value = w.name || '';
    document.getElementById('watcher-type').value = w.type || 'channel';
    document.getElementById('watcher-url').value = w.sourceUrl || '';
    document.getElementById('watcher-format').value = w.format || 'video';
    document.getElementById('watcher-quality').value = w.quality || 'best';
    document.getElementById('watcher-audio').value = w.audioLanguage || 'original';
    document.getElementById('watcher-interval').value = w.checkIntervalMinutes ?? 15;
    document.getElementById('watcher-keep').value = w.keepFiles ?? 3;
    document.getElementById('watcher-first-latest').checked = (w.initialMode || 'latest') === 'latest';
    document.getElementById('watcher-cancel-btn').style.display = '';
    document.getElementById('watcher-form-msg').style.display = 'none';
    syncFormatUi();
    syncTypeHint();
    updateFolderPreview();
    window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
  }

  function resetForm({ keepMsg = false } = {}) {
    if (!document.getElementById('watcher-name')) return;
    state.editingId = null;
    state.nameTouched = false;
    document.getElementById('watcher-form-title').textContent = '＋ Add Watcher';
    document.getElementById('watcher-name').value = '';
    document.getElementById('watcher-type').value = 'channel';
    document.getElementById('watcher-url').value = '';
    document.getElementById('watcher-format').value = 'video';
    document.getElementById('watcher-quality').value = 'best';
    document.getElementById('watcher-audio').value = 'original';
    document.getElementById('watcher-interval').value = 15;
    document.getElementById('watcher-keep').value = 3;
    document.getElementById('watcher-first-latest').checked = true;
    document.getElementById('watcher-cancel-btn').style.display = 'none';
    if (!keepMsg) document.getElementById('watcher-form-msg').style.display = 'none';
    syncFormatUi();
    syncTypeHint();
    updateFolderPreview();
  }

  // ---------------- Boot + polling + cleanup ----------------
  async function refreshAll() {
    await loadDriveSettings();
    await loadWatchers();
  }

  syncFormatUi();
  syncTypeHint();
  updateFolderPreview();
  refreshAll();
  const pollInterval = setInterval(loadWatchers, 15000);

  const originalOnNavigate = onNavigate;
  onNavigate = (target) => {
    clearInterval(pollInterval);
    originalOnNavigate(target);
  };
}
