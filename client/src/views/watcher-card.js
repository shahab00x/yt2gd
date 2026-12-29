import { element, externalLink } from '../dom.js';

export const watcherMeta = text => element('div', { className: 'file-meta', text });

export function watcherBadge(status) {
  switch (status) {
    case 'ok':
      return element('span', { className: 'badge badge-success', text: '✅ Healthy' });
    case 'error':
      return element('span', { className: 'badge badge-error', text: '❌ Error' });
    case 'mixed':
      return element('span', { className: 'badge', style: 'background:var(--warning-bg);color:var(--warning)', text: 'Mixed results' });
    case 'review':
      return element('span', { className: 'badge', style: 'background:var(--warning-bg);color:var(--warning)', text: 'Needs review' });
    case 'skipped_locked':
      return element('span', { className: 'badge', style: 'background:var(--warning-bg);color:var(--warning)', text: '⏸ Paused — vault locked' });
    default:
      return element('span', { className: 'badge', style: 'background:var(--bg-elevated);color:var(--text-secondary)', text: '🆕 Never checked' });
  }
}

export function watcherCard(watcher, { checking, details, onAction, extraActions = {} }) {
  const row = element('div', { className: 'history-item', style: 'margin-bottom:10px' });
  const header = element('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap' });
  const title = element('div');
  title.append(element('strong', { text: watcher.name }), element('span', {
    className: 'badge', style: 'background:var(--bg-elevated);color:var(--text-secondary);margin-left:8px',
    text: watcher.type === 'channel' ? '📺 Channel' : '📋 Playlist',
  }));
  if (!watcher.enabled) {
    title.append(element('span', {
      className: 'badge', style: 'background:var(--bg-elevated);color:var(--text-secondary);margin-left:4px', text: 'Disabled',
    }));
  }
  header.append(title, watcherBadge(watcher.lastStatus));
  const source = element('div', { className: 'file-meta', style: 'margin-top:6px;word-break:break-all' });
  source.append(externalLink(watcher.sourceUrl, watcher.sourceUrl, { style: 'color:var(--accent-light)' }) || String(watcher.sourceUrl ?? ''));
  row.append(header, source, ...details);

  if (watcher.lastError) {
    row.append(element('div', { className: 'file-meta', style: 'color:var(--warning)', text: `⚠️ ${String(watcher.lastError).slice(0, 220)}` }));
  }
  for (const error of (watcher.recentErrors || []).slice(0, 3)) {
    row.append(element('div', {
      className: 'file-meta', style: 'color:var(--error)', text: `❌ ${error.videoId || ''}: ${String(error.error ?? '').slice(0, 180)}`,
    }));
  }
  const actions = element('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin-top:10px' });
  const labels = {
    preview: 'Preview',
    check: checking ? '⏳ Checking…' : '🔍 Check now',
    toggle: watcher.enabled ? '⏸ Disable' : '▶ Enable',
    edit: '✏️ Edit',
    jobs: 'Delivery jobs',
    ...extraActions,
    reset: '⟲ Reset baseline',
    delete: '🗑 Delete',
  };
  for (const [action, label] of Object.entries(labels)) {
    const button = element('button', { className: 'btn btn-ghost', style: 'padding:4px 12px;font-size:0.75rem', text: label });
    button.dataset.action = action;
    button.dataset.id = watcher.id;
    if (action === 'delete') button.style.color = 'var(--error)';
    if (action === 'check' || action === 'preview') button.disabled = checking;
    button.addEventListener('click', () => onAction(action, watcher.id));
    actions.append(button);
  }
  row.append(actions);
  return row;
}
