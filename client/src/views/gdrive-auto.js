import { watcherCookieOptions } from './cookie-profiles.js';
import { showWatcherJobs } from './delivery-jobs.js';
import { api } from '../api.js';
import { fillOptions, externalLink } from '../dom.js';
import { watcherCard, watcherMeta } from './watcher-card.js';
import { confirmDriveAdoption, confirmWatcherCheck, confirmWatcherReset, saveWatcherEdit, watcherStateLabel } from './watcher-controls.js';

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

function timeAgo(ts) {
  if (!ts) return 'never';
  const diff = Date.now() - ts;
  if (diff < 60 * 1000) return 'just now';
  if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} min ago`;
  if (diff < 24 * 60 * 60 * 1000) return `${Math.floor(diff / 3600000)} h ago`;
  return new Date(ts).toLocaleString();
}

function sanitizeFolderPreview(name) {
  let s = String(name || '').replace(/[\\/]+/g, '-');
  s = s.replace(/[\u0000-\u001f\u007f]/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/^[. ]+|[. ]+$/g, '');
  if (!s || s === '.' || s === '..') return '';
  return s.slice(0, 120).trim();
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
            <div id="watcher-direction-group" class="form-group" hidden>
              <label for="watcher-direction">New playlist videos appear at the</label>
              <select id="watcher-direction" class="form-control">
                <option value="start">Start of the playlist</option>
                <option value="end">End of the playlist</option>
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
              <select id="watcher-audio" class="form-control"></select>
            </div>
            <div class="form-group">
              <label for="watcher-interval">Check every (minutes, 5–1440)</label>
              <input id="watcher-interval" class="form-control" type="number" min="5" max="1440" value="15" />
            </div>
            <div class="form-group">
              <label for="watcher-keep">Keep managed files (1–50)</label>
              <input id="watcher-keep" class="form-control" type="number" min="1" max="50" value="3" />
              <p class="hint" style="margin:4px 0 0;">The watcher can move verified older managed files to Drive trash. Lowering this limit requires a preview and confirmation.</p>
            </div>
            <div class="form-group" style="grid-column: 1 / -1;">
              <label style="display:flex; align-items:center; gap:8px; cursor:pointer;">
                <input id="watcher-first-latest" type="checkbox" checked />
                Upload the newest existing video on the first check
              </label>
              <p class="hint" style="margin:4px 0 0;">Unchecked: remember existing videos and upload only videos that appear after the watcher is created. Applies on the first check and after "Reset history".</p>
            </div>
          </div>
          <p class="hint">The watcher prioritizes newer eligible videos. Files without verified ownership stay outside retention.</p>
          <fieldset style="margin-top:12px">
            <legend>YouTube cookie profiles</legend>
            <div id="watcher-cookie-profiles"></div>
          </fieldset>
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
            <li>Only verified excess files move to trash.</li>
            <li>Uploaded file names start with the YouTube video id, so a restart cannot upload the same video twice.</li>
            <li>Renaming a watcher renames its Drive folder but never deletes its files. Deleting a watcher leaves the folder untouched.</li>
            <li>No vault is involved: checks run automatically as soon as the server and Google Drive are configured.</li>
          </ul>
        </div>
      </main>
    </div>
  `;

  const watcherList = app.querySelector('#watchers-list-container');

  // ---------------- Navigation ----------------
  fillOptions(document.getElementById('watcher-audio'), AUDIO_TRACKS, 'original');
  const direction = document.getElementById('watcher-direction');
  const directionGroup = document.getElementById('watcher-direction-group');
  const syncDirection = () => { directionGroup.hidden = document.getElementById('watcher-type').value !== 'playlist'; };
  direction.value = 'start';
  syncDirection();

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
      if (!watcherList.isConnected) return;
      state.watchers = data.watchers || [];
      renderWatchersList();
    } catch (e) { console.error('Failed to load Drive watchers:', e); }
  }

  async function loadDriveSettings() {
    try {
      const s = await api.getSettings();
      if (!watcherList.isConnected) return;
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
    const container = watcherList;
    if (!container) return;
    const countEl = document.getElementById('watchers-count');
    if (countEl) countEl.textContent = `${state.watchers.length} watcher${state.watchers.length === 1 ? '' : 's'}`;
    if (!state.watchers.length) {
      container.innerHTML = '<p class="hint" style="padding:12px 0;">No watchers yet — add one below to start auto-uploading to Drive.</p>';
      return;
    }

    container.replaceChildren(...state.watchers.map(w => {
      const folderPath = `yt2gd / auto-uploaded / ${w.folderName || w.name}`;
      const folder = watcherMeta('📁 ');
      folder.append(externalLink(w.driveFolderUrl, folderPath, { style: 'color:var(--accent-light)' }) || folderPath);
      const lastUpload = w.lastUploadAt ? ` · last ${timeAgo(w.lastUploadAt)}` : '';
      const details = [
        folder,
        watcherMeta(`🎞 ${w.quality} ${w.format} · 🔊 ${w.audioLanguage} · 🔁 every ${w.checkIntervalMinutes} min · 📦 keep ${w.keepFiles} managed files · 🗂 ${w.driveFileCount ?? 0} file(s) in the Drive folder`),
        watcherMeta(`🕒 checked ${timeAgo(w.lastCheckAt)} · 📤 ${w.uploadsCount || 0} upload(s)${lastUpload} · 📦 ${w.seenCount || 0} video(s) remembered`),
      ];
      details.push(watcherMeta(watcherStateLabel(w)));
      if (w.retentionWarning) details.push(watcherMeta(w.retentionWarning));
      if (w.ownedFileCount != null) {
        details.push(watcherMeta(`${w.ownedFileCount} managed · ${w.unmanagedFileCount} unmanaged · ${w.ownershipConflictCount} ownership conflicts`));
      }
      const extraActions = w.driveFolderId ? { ownership: 'Drive files', destination: 'Choose new folder' }
        : w.destinationNeedsReview ? { destination: 'Choose new folder' } : {};
      return watcherCard(w, { checking: Boolean(state.checking[w.id]), details, onAction: handleWatcherAction, extraActions });
    }));
  }

  async function handleWatcherAction(action, id) {
    const watcher = state.watchers.find(item => item.id === id);
    if (!watcher) return;
    if (action === 'edit') return startEdit(id);
    const watcherApi = api.gdriveAuto.watchers;
    try {
      if (action === 'jobs') {
        await showWatcherJobs(watcherApi, watcher, 'drive');
        await loadWatchers();
        return;
      }
      if (action === 'ownership') {
        const outcome = await confirmDriveAdoption(watcherApi, watcher);
        if (outcome) {
          alert(`Adopted ${outcome.adopted?.length || 0} file(s). ${outcome.warnings?.length || 0} need review.`);
          await loadWatchers();
        }
        return;
      }
      if (action === 'destination') {
        if (!confirm(`Create a distinct Drive folder for "${watcher.name}"? Files in the existing folder will remain there.`)) return;
        await watcherApi.createDestination(watcher.id, watcher.configVersion);
        await loadWatchers();
        return;
      }
      if (action === 'reset') {
        if (await confirmWatcherReset(watcherApi, watcher)) await loadWatchers();
        return;
      }
      if (action === 'delete') {
        if (!confirm(`Delete watcher "${watcher.name}"? Previous deliveries remain available at their destination.`)) return;
        await watcherApi.remove(id);
        if (state.editingId === id) resetForm();
        await loadWatchers();
        return;
      }
      if (action === 'toggle') {
        await watcherApi.update(id, { enabled: !watcher.enabled, configVersion: watcher.configVersion });
        await loadWatchers();
        return;
      }
      if (state.checking[id]) return;
      state.checking[id] = true;
      renderWatchersList();
      const approved = action === 'preview' || !watcher.enabled || watcher.baselineStatus === 'review';
      const response = approved
        ? await confirmWatcherCheck(watcherApi, watcher)
        : await watcherApi.checkNow(id, { configVersion: watcher.configVersion });
      const result = response?.result;
      if (!result) return;
      if (result.review) alert('The listing needs review. Open Preview to see the proposed changes.');
      else if (result.setupError) alert(result.setupError);
      else if (result.reason === 'vault_locked') alert('Discovery is saved. Unlock the Bastyon vault when you are ready to deliver.');
      else if (result.skipped) alert('The check stopped because the watcher or worker state changed.');
      else alert(`Checked ${result.checked || 0} video(s). Delivered ${result.uploaded?.length || 0}. Failed ${result.failed?.length || 0}.${result.pruned ? ` Moved ${result.pruned} to Drive trash.` : ''}${result.warnings?.[0] ? ` ${result.warnings[0]}` : ''}`);
    } catch (err) {
      alert(err.message);
    } finally {
      if (action === 'preview' || action === 'check') {
        delete state.checking[id];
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

  document.getElementById('watcher-type').addEventListener('change', () => {
    syncTypeHint();
    syncDirection();
  });

  formatInput.addEventListener('change', syncFormatUi);
  document.getElementById('watcher-save-btn').addEventListener('click', saveWatcher);
  document.getElementById('watcher-cancel-btn').addEventListener('click', resetForm);

  const cookies = watcherCookieOptions(document.getElementById('watcher-cookie-profiles'), api.cookieProfiles);

  function readForm() {
    return {
      name: document.getElementById('watcher-name').value.trim(),
      type: document.getElementById('watcher-type').value,
      sourceUrl: document.getElementById('watcher-url').value.trim(),
      format: document.getElementById('watcher-format').value,
      quality: document.getElementById('watcher-quality').value,
      audioLanguage: document.getElementById('watcher-audio').value,
      playlistAddAt: direction.value,
      cookieProfileIds: cookies.read(),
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
        const current = state.watchers.find(item => item.id === state.editingId);
        if (!current) throw new Error('The watcher is no longer available.');
        const res = await saveWatcherEdit(api.gdriveAuto.watchers, current, payload);
        if (!res) return;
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
            : 'Future-only monitoring starts when the baseline is accepted.'}`,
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
    cookies.fill(w);
    state.nameTouched = true;
    document.getElementById('watcher-form-title').textContent = `✏️ Edit Watcher — ${w.name}`;
    document.getElementById('watcher-name').value = w.name || '';
    document.getElementById('watcher-type').value = w.type || 'channel';
    direction.value = w.playlistAddAt || 'start';
    syncDirection();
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
    cookies.fill();
    state.nameTouched = false;
    document.getElementById('watcher-form-title').textContent = '＋ Add Watcher';
    document.getElementById('watcher-name').value = '';
    document.getElementById('watcher-type').value = 'channel';
    direction.value = 'start';
    syncDirection();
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
