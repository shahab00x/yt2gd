import { watcherCookieOptions } from './cookie-profiles.js';
import { showWatcherJobs } from './delivery-jobs.js';
import { api } from '../api.js';
import { fillOptions } from '../dom.js';
import { watcherCard, watcherMeta } from './watcher-card.js';
import { confirmWatcherCheck, confirmWatcherReset, saveWatcherEdit, watcherStateLabel } from './watcher-controls.js';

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

const SAMPLE_METADATA = {
  title: 'Sample video',
  description: 'This description is copied from the sample video.\nIt can already contain a source link.',
  videoId: 'example0001',
  tags: ['sample', 'video'],
};

const state = {
  watchers: [],
  accounts: [],
  unlocked: false,
  editingId: null,
  checking: {},
  busy: false,
};

function timeAgo(ts) {
  if (!ts) return 'never';
  const diff = Date.now() - ts;
  if (diff < 60 * 1000) return 'just now';
  if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} min ago`;
  if (diff < 24 * 60 * 60 * 1000) return `${Math.floor(diff / 3600000)} h ago`;
  return new Date(ts).toLocaleString();
}

function fillAccountOptions(select, selectedId = '') {
  fillOptions(select, [
    { value: '', label: '— Select account —' },
    ...state.accounts.map(account => ({ value: account.id, label: account.name })),
  ], selectedId);
}


export function renderBastyonAuto(username, onNavigate) {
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
          <button class="nav-item active" id="nav-bastyon-auto">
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
          <button id="logout-btn" class="nav-item" style="color: var(--error);">
            <span class="nav-icon">🚪</span> Sign Out
          </button>
        </div>
      </aside>

      <main class="main-content">
        <div class="page-header fade-up">
          <h1>🤖 Bastyon Auto-Upload</h1>
          <p>Watch a YouTube channel or playlist and auto-publish new videos to Bastyon.</p>
        </div>

        <div id="vault-banner"></div>

        <!-- Watchers list -->
        <div class="card fade-up">
          <div class="card-title" style="display:flex; justify-content:space-between; align-items:center;">
            <span>👀 Watchers</span>
            <span id="watchers-count" class="badge" style="background:var(--bg-elevated); color:var(--text-secondary); font-size:0.7rem;"></span>
          </div>
          <div id="watchers-list-container"><p class="hint" style="padding:12px 0;">Loading watchers…</p></div>
        </div>

        <!-- Add / Edit form -->
        <div class="card fade-up" style="animation-delay:0.05s;">
          <div class="card-title" id="watcher-form-title">＋ Add Watcher</div>
          <div id="no-accounts-hint" class="alert alert-error" style="display:none; margin-bottom:16px;">
            No Bastyon accounts yet — <a href="#" id="goto-bastyon-link" style="color:inherit; font-weight:bold;">add one in Bastyon Uploader first</a>.
          </div>
          <div class="settings-grid">
            <div class="form-group">
              <label for="watcher-name">Name</label>
              <input id="watcher-name" class="form-control" type="text" placeholder="e.g. Daily tech news" />
            </div>
            <div class="form-group">
              <label for="watcher-type">Source type</label>
              <select id="watcher-type" class="form-control">
                <option value="channel">📺 YouTube channel (new uploads + finished streams)</option>
                <option value="playlist">📋 YouTube playlist (newly added videos)</option>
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
              <input id="watcher-url" class="form-control" type="url" placeholder="https://www.youtube.com/@somechannel/videos  or  …/playlist?list=PL…" />
              <p class="hint" id="watcher-url-hint">Channel: @handle, /channel/…, /c/… or /user/… URL (bare URLs automatically use the Videos tab for a stable listing). Live videos are skipped; finished livestreams are uploaded.</p>
            </div>
            <div class="form-group">
              <label for="watcher-account">Bastyon account</label>
              <select id="watcher-account" class="form-control"></select>
            </div>
            <div class="form-group">
              <label for="watcher-format">Format</label>
              <select id="watcher-format" class="form-control">
                <option value="video">🎬 Video</option>
                <option value="audio">🎵 Audio only</option>
              </select>
            </div>
            <div class="form-group">
              <label for="watcher-quality">Quality</label>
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
              <label for="watcher-limit">Max uploads (1–50)</label>
              <input id="watcher-limit" class="form-control" type="number" min="1" max="50" value="5" />
            </div>
            <div class="form-group">
              <label for="watcher-window">Per hours (1–168)</label>
              <input id="watcher-window" class="form-control" type="number" min="1" max="168" value="24" />
              <p class="hint" style="margin:4px 0 0;">E.g. 1 per 12 hours ≈ 2 videos/day at even intervals.</p>
            </div>
            <div class="form-group" style="grid-column: 1 / -1;">
              <label for="watcher-tags">Default tags (comma separated)</label>
              <input id="watcher-tags" class="form-control" type="text" placeholder="crypto, vlog, tech" />
              <p class="hint" style="margin:4px 0 0;">Added first. Each post can have up to 15 tags.</p>
            </div>
          </div>
          <fieldset style="margin-top:16px">
            <legend>Post text and tags</legend>
            <div class="settings-grid">
              <label><input id="watcher-include-description" type="checkbox" checked /> Copy the video description</label>
              <label><input id="watcher-include-tags" type="checkbox" checked /> Import video tags and hashtags</label>
              <label><input id="watcher-include-origin" type="checkbox" checked /> Add generated attribution</label>
              <div class="form-group">
                <label for="watcher-origin-position">Attribution position</label>
                <select id="watcher-origin-position" class="form-control">
                  <option value="after">After the description</option>
                  <option value="before">Before the description</option>
                </select>
              </div>
              <div class="form-group" style="grid-column:1 / -1">
                <label for="watcher-origin-template">Attribution template</label>
                <textarea id="watcher-origin-template" class="form-control" rows="2" aria-describedby="watcher-origin-help"></textarea>
                <p id="watcher-origin-help" class="hint">Use {url}, {title} or {videoId}. Links in a copied description stay in that description.</p>
              </div>
            </div>
            <div aria-live="polite">
              <p class="hint">Preview with sample video information</p>
              <p id="watcher-post-message" style="white-space:pre-wrap;overflow-wrap:anywhere"></p>
              <p class="hint" id="watcher-post-tags"></p>
              <p class="hint" id="watcher-post-size"></p>
            </div>
          </fieldset>
          <p class="hint" id="watcher-mode-hint">Channel mode: uploads videos posted <strong>after creation</strong> — the archive is never backfilled. Oldest untouched videos first, up to the watcher quota. Videos that can't download yet (e.g. still live) retry automatically.</p>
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

        <!-- How it works -->
        <div class="card fade-up" style="animation-delay:0.1s;">
          <div class="card-title">ℹ️ How it works</div>
          <ul style="color:var(--text-secondary); font-size:0.9rem; line-height:1.7; margin:0; padding-left:20px;">
            <li>Every minute the server checks watchers whose interval has elapsed (one at a time).</li>
            <li>Pointing a watcher at a channel with hundreds of videos is safe: existing videos are remembered and <strong>skipped</strong> — only videos posted after creation upload, oldest first, up to the upload quota (e.g. 1 per 12 hours for ~2 videos/day at even intervals).</li>
            <li>Each available slot goes to the oldest untouched video first. Videos seen only in the listing stay untouched. Failed attempts use a slot. Retries can reuse their slot until it expires.</li>
            <li>Channel watchers additionally skip anything published before creation (per-video date check). Playlist watchers have no date rule: anything you add uploads.</li>
            <li>Suspiciously thin polls (throttled/truncated listings) abort the check instead of uploading, and per-video publish dates backstop the creation-date rule.</li>
            <li>Channels: currently-live and upcoming streams are skipped; finished livestreams upload like normal videos. A stream that is still live when checked is retried on later checks.</li>
            <li>Use <strong>Delivery jobs</strong> to review a receipt or retry a safe step. Saved drafts are editable in Bastyon Uploader before broadcast.</li>
            <li>While the vault is <strong>locked</strong>, discovery continues at the configured interval. Unlock it in Bastyon Uploader to resume delivery.</li>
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
  direction.value = 'end';
  syncDirection();

  document.getElementById('nav-dashboard').addEventListener('click', () => onNavigate('dashboard'));
  document.getElementById('nav-bastyon').addEventListener('click', () => onNavigate('bastyon'));
  document.getElementById('nav-gdrive-auto').addEventListener('click', () => onNavigate('gdrive-auto'));
  document.getElementById('nav-settings').addEventListener('click', () => onNavigate('settings'));
  document.getElementById('logout-btn').addEventListener('click', async () => {
    await api.logout();
    onNavigate('logout');
  });
  document.getElementById('goto-bastyon-link')?.addEventListener('click', (e) => {
    e.preventDefault();
    onNavigate('bastyon');
  });

  // ---------------- Data loading ----------------
  async function loadWatchers() {
    try {
      const data = await api.bastyon.watchers.list();
      if (!watcherList.isConnected) return;
      state.watchers = data.watchers || [];
      renderWatchersList();
    } catch (e) { console.error('Failed to load watchers:', e); }
  }

  async function loadAccounts() {
    try {
      const data = await api.bastyon.getAccounts();
      if (!watcherList.isConnected) return;
      state.accounts = data.accounts || [];
      const sel = document.getElementById('watcher-account');
      if (sel && !state.editingId) fillAccountOptions(sel);
      document.getElementById('no-accounts-hint').style.display = state.accounts.length ? 'none' : 'flex';
    } catch (e) { console.error('Failed to load accounts:', e); }
  }

  async function loadVault() {
    try {
      const data = await api.bastyon.vaultStatus();
      if (!watcherList.isConnected) return;
      state.unlocked = !!data.unlocked;
      renderVaultBanner();
    } catch (e) { console.error('Failed to load vault status:', e); }
  }

  function renderVaultBanner() {
    const banner = document.getElementById('vault-banner');
    if (state.unlocked) {
      banner.innerHTML = `
        <div class="alert alert-success fade-up" style="display:flex; margin-bottom:20px;">
          🔓 Vault unlocked — auto-uploads are running.
        </div>`;
    } else {
      banner.innerHTML = `
        <div class="alert alert-error fade-up" style="display:flex; margin-bottom:20px;">
          🔒 Vault locked. Watchers can discover and queue videos. Unlock in Bastyon Uploader to resume delivery.
        </div>`;
    }
  }

  function renderWatchersList() {
    const container = watcherList;
    document.getElementById('watchers-count').textContent = `${state.watchers.length} watcher${state.watchers.length === 1 ? '' : 's'}`;
    if (!state.watchers.length) {
      container.innerHTML = '<p class="hint" style="padding:12px 0;">No watchers yet — add one below to start auto-uploading.</p>';
      return;
    }
    container.replaceChildren(...state.watchers.map(w => {
      const tags = w.defaultTags || [];
      const tagsLabel = tags.length ? tags.slice(0, 5).join(', ') : 'none';
      const more = tags.length > 5 ? ` +${tags.length - 5} more` : '';
      const observed = w.maxEntriesSeen ? ` · saw ${w.lastEntryCount} videos (usual ~${w.maxEntriesSeen})` : '';
      const details = [
        watcherMeta(`👤 ${w.accountName || '—'} · 🎞 ${w.quality} ${w.format} · 🔁 every ${w.checkIntervalMinutes} min · 📤 ${w.uploadsInWindow ?? 0}/${w.dailyLimit} per ${w.limitWindowHours ?? 24}h · 🕒 checked ${timeAgo(w.lastCheckAt)}`),
        watcherMeta(`📦 ${w.seenCount || 0} video(s) remembered · Watching since ${w.createdAt ? new Date(w.createdAt).toLocaleDateString() : '—'} · 🏷 ${tagsLabel}${more}${observed}`),
      ];
      details.push(watcherMeta(watcherStateLabel(w)));
      return watcherCard(w, { checking: Boolean(state.checking[w.id]), details, onAction: handleWatcherAction });
    }));
  }

  async function handleWatcherAction(action, id) {
    const watcher = state.watchers.find(item => item.id === id);
    if (!watcher) return;
    if (action === 'edit') return startEdit(id);
    const watcherApi = api.bastyon.watchers;
    try {
      if (action === 'jobs') {
        await showWatcherJobs(watcherApi, watcher, 'bastyon');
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
      else alert(`Checked ${result.checked || 0} video(s). Delivered ${result.uploaded?.length || 0}. Failed ${result.failed?.length || 0}.`);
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
  const MODE_HINTS = {
    channel: 'Channel mode: uploads videos posted <strong>after creation</strong> — the archive is never backfilled. Oldest untouched videos first, up to the watcher quota. Videos that can\'t download yet (e.g. still live) retry automatically.',
    playlist: 'Playlist mode: uploads <strong>newly added</strong> videos — existing items are remembered and skipped. Any video you add uploads, however old it is (playlists ignore video age). Oldest untouched videos first, up to the watcher quota.',
  };
  document.getElementById('watcher-type').addEventListener('change', (e) => {
    const isPlaylist = e.target.value === 'playlist';
    syncDirection();
    document.getElementById('watcher-url-hint').textContent = isPlaylist
      ? 'Playlist: any public playlist URL containing "list=". Only newly added videos upload, each once.'
      : 'Channel: @handle, /channel/…, /c/… or /user/… URL (bare URLs automatically use the Videos tab for a stable listing). Live videos are skipped; finished livestreams are uploaded.';
    document.getElementById('watcher-mode-hint').innerHTML = isPlaylist ? MODE_HINTS.playlist : MODE_HINTS.channel;
  });

  document.getElementById('watcher-save-btn').addEventListener('click', saveWatcher);
  document.getElementById('watcher-cancel-btn').addEventListener('click', resetForm);

  const descriptionToggle = document.getElementById('watcher-include-description');
  const tagsToggle = document.getElementById('watcher-include-tags');
  const originToggle = document.getElementById('watcher-include-origin');
  const originPosition = document.getElementById('watcher-origin-position');
  const originTemplate = document.getElementById('watcher-origin-template');
  const defaultTags = document.getElementById('watcher-tags');
  const postMessage = document.getElementById('watcher-post-message');
  const postTags = document.getElementById('watcher-post-tags');
  const postSize = document.getElementById('watcher-post-size');
  let previewTimer;
  let previewRevision = 0;

  function readPostOptions() {
    return {
      includeDescription: descriptionToggle.checked,
      includeVideoTags: tagsToggle.checked,
      includeOrigin: originToggle.checked,
      originPosition: originPosition.value,
      originTemplate: originTemplate.value,
      defaultTags: defaultTags.value,
    };
  }

  function queuePostPreview() {
    originPosition.disabled = originTemplate.disabled = !originToggle.checked;
    clearTimeout(previewTimer);
    const revision = ++previewRevision;
    postMessage.textContent = '';
    postTags.textContent = '';
    postSize.textContent = 'Updating preview…';
    previewTimer = setTimeout(async () => {
      try {
        const result = await api.bastyon.watchers.previewText(readPostOptions(), SAMPLE_METADATA);
        if (revision !== previewRevision || !postMessage.isConnected) return;
        postMessage.textContent = result.message;
        postTags.textContent = result.tags.length ? `Tags · ${result.tags.join(', ')}` : 'No tags';
        postSize.textContent = `Estimated payload · ${result.bytes.toLocaleString()} / ${result.limit.toLocaleString()} bytes. ${result.warnings.join(' ')}`;
      } catch (error) {
        if (revision === previewRevision && postMessage.isConnected) postSize.textContent = error.message;
      }
    }, 200);
  }

  function fillPostOptions(watcher = {}) {
    descriptionToggle.checked = watcher.includeDescription ?? true;
    tagsToggle.checked = watcher.includeVideoTags ?? true;
    originToggle.checked = watcher.includeOrigin ?? true;
    originPosition.value = watcher.originPosition ?? 'after';
    originTemplate.value = watcher.originTemplate ?? '🔗 Original: {url}';
    defaultTags.value = (watcher.defaultTags || []).join(', ');
    queuePostPreview();
  }

  for (const input of [descriptionToggle, tagsToggle, originToggle, originPosition, originTemplate, defaultTags]) {
    input.addEventListener('input', queuePostPreview);
  }

  const cookies = watcherCookieOptions(document.getElementById('watcher-cookie-profiles'), api.cookieProfiles);

  function readForm() {
    return {
      name: document.getElementById('watcher-name').value.trim(),
      type: document.getElementById('watcher-type').value,
      sourceUrl: document.getElementById('watcher-url').value.trim(),
      accountId: document.getElementById('watcher-account').value,
      format: document.getElementById('watcher-format').value,
      quality: document.getElementById('watcher-quality').value,
      audioLanguage: document.getElementById('watcher-audio').value,
      playlistAddAt: direction.value,
      cookieProfileIds: cookies.read(),
      checkIntervalMinutes: Number(document.getElementById('watcher-interval').value),
      dailyLimit: Number(document.getElementById('watcher-limit').value),
      limitWindowHours: Number(document.getElementById('watcher-window').value),
      ...readPostOptions(),
    };
  }

  function showFormMsg(kind, text) {
    const box = document.getElementById('watcher-form-msg');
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
      if (state.editingId) {
        const current = state.watchers.find(item => item.id === state.editingId);
        if (!current) throw new Error('The watcher is no longer available.');
        const res = await saveWatcherEdit(api.bastyon.watchers, current, payload);
        if (!res) return;
        watcher = res.watcher;
        showFormMsg('ok', `✅ Watcher "${watcher.name}" updated.`);
      } else {
        const res = await api.bastyon.watchers.create(payload);
        watcher = res.watcher;
        showFormMsg('ok', `✅ Watcher "${watcher.name}" added. Future-only monitoring starts when the baseline is accepted.`);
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
    if (!w) return;
    state.editingId = id;
    cookies.fill(w);
    document.getElementById('watcher-form-title').textContent = `✏️ Edit Watcher — ${w.name}`;
    document.getElementById('watcher-name').value = w.name || '';
    document.getElementById('watcher-type').value = w.type || 'channel';
    direction.value = w.playlistAddAt || 'end';
    syncDirection();
    document.getElementById('watcher-mode-hint').innerHTML = (w.type === 'playlist') ? MODE_HINTS.playlist : MODE_HINTS.channel;
    document.getElementById('watcher-url').value = w.sourceUrl || '';
    fillAccountOptions(document.getElementById('watcher-account'), w.accountId);
    document.getElementById('watcher-format').value = w.format || 'video';
    document.getElementById('watcher-quality').value = w.quality || 'best';
    document.getElementById('watcher-audio').value = w.audioLanguage || 'original';
    document.getElementById('watcher-interval').value = w.checkIntervalMinutes ?? 15;
    document.getElementById('watcher-limit').value = w.dailyLimit ?? 5;
    document.getElementById('watcher-window').value = w.limitWindowHours ?? 24;
    fillPostOptions(w);
    document.getElementById('watcher-cancel-btn').style.display = '';
    document.getElementById('watcher-form-msg').style.display = 'none';
    window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
  }

  function resetForm({ keepMsg = false } = {}) {
    state.editingId = null;
    cookies.fill();
    document.getElementById('watcher-form-title').textContent = '＋ Add Watcher';
    document.getElementById('watcher-name').value = '';
    document.getElementById('watcher-type').value = 'channel';
    direction.value = 'end';
    syncDirection();
    document.getElementById('watcher-mode-hint').innerHTML = MODE_HINTS.channel;
    document.getElementById('watcher-url').value = '';
    fillAccountOptions(document.getElementById('watcher-account'));
    document.getElementById('watcher-format').value = 'video';
    document.getElementById('watcher-quality').value = 'best';
    document.getElementById('watcher-audio').value = 'original';
    document.getElementById('watcher-interval').value = 15;
    document.getElementById('watcher-limit').value = 5;
    document.getElementById('watcher-window').value = 24;
    fillPostOptions();
    document.getElementById('watcher-cancel-btn').style.display = 'none';
    if (!keepMsg) document.getElementById('watcher-form-msg').style.display = 'none';
  }

  // ---------------- Boot + polling + cleanup ----------------
  async function refreshAll() {
    await loadAccounts();
    await loadWatchers();
    await loadVault();
  }

  fillPostOptions();
  refreshAll();
  const pollInterval = setInterval(async () => {
    await loadWatchers();
    await loadVault();
  }, 15000);

  const originalOnNavigate = onNavigate;
  onNavigate = (target) => {
    clearInterval(pollInterval);
    clearTimeout(previewTimer);
    previewRevision++;
    originalOnNavigate(target);
  };
}
