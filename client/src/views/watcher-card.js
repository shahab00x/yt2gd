import { element, externalLink } from '../dom.js';

export const watcherMeta = text => element('div', { className: 'file-meta', text });

export function watcherStatus(watcher) {
  if (!watcher.enabled) return 'disabled';
  if (watcher.lastStatus !== 'ok') return watcher.lastStatus;
  if (watcher.failedCount || watcher.reviewCount || watcher.baselineStatus === 'review') return 'review';
  if (watcher.availableQuota === 0 && watcher.pendingCount) return 'quota';
  if (watcher.retryCount || watcher.nextAttemptAt) return 'retry';
  return watcher.pendingCount ? 'pending' : 'ok';
}

export function watcherBadge(status) {
  switch (status) {
    case 'disabled':
    case 'pending':
    case 'quota':
    case 'retry':
      return element('span', {
        className: 'badge', style: 'background:var(--bg-glass);color:var(--text-primary)',
        text: { disabled: 'Disabled', pending: 'Pending', quota: 'Quota full', retry: 'Retry pending' }[status],
      });
    case 'ok':
      return element('span', { className: 'badge badge-success', text: 'Check passed' });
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
  const row = element('div', { className: 'history-item watcher-card' });
  const header = element('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap' });
  const title = element('div');
  title.append(element('strong', { text: watcher.name }), element('span', {
    className: 'badge', style: 'background:var(--bg-elevated);color:var(--text-secondary);margin-left:8px',
    text: watcher.type === 'channel' ? '📺 Channel' : '📋 Playlist',
  }));
  header.append(title, watcherBadge(watcherStatus(watcher)));
  const source = element('div', { className: 'file-meta', style: 'overflow-wrap:anywhere' });
  source.append(externalLink(watcher.sourceUrl, watcher.sourceUrl, { style: 'color:var(--accent-light)' }) || String(watcher.sourceUrl ?? ''));
  row.append(header, source, ...details);

  if (watcher.lastError) {
    row.append(element('div', { className: 'file-meta', style: 'color:var(--warning)', text: `⚠️ ${String(watcher.lastError).slice(0, 220)}` }));
  }
  if (watcher.failedCount) {
    row.append(watcherMeta(`${watcher.failedCount} failed. Open Delivery jobs to review or retry.`));
  }
  const errors = watcher.recentErrors || [];
  if (errors.length) {
    const history = element('details', { className: 'file-meta watcher-errors' });
    history.append(element('summary', { text: `Error history (${errors.length})` }));
    for (const error of errors) {
      const at = Number.isFinite(error.at) ? new Date(error.at).toLocaleString() : 'Time unknown';
      history.append(element('p', { text: [at, error.videoId, error.error].filter(Boolean).join(' · ') }));
    }
    row.append(history);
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
