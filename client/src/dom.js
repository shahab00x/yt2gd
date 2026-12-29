export function element(tag, { className, text, style } = {}) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text ?? '');
  if (style) node.style.cssText = style;
  return node;
}

export function safeExternalUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export function safeDownloadUrl(value, origin = location.origin) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value, origin);
    return url.origin === origin && !url.username && !url.password &&
      url.pathname.startsWith('/api/transfer/file/') && url.pathname !== '/api/transfer/file/'
      ? url.href : null;
  } catch {
    return null;
  }
}

export function externalLink(value, label, options) {
  const href = safeExternalUrl(value);
  if (!href) return null;
  const anchor = element('a', { ...options, text: label });
  anchor.href = href;
  anchor.target = '_blank';
  anchor.rel = 'noopener';
  return anchor;
}

export function fillOptions(select, entries, selected) {
  select.replaceChildren(...entries.map(entry => {
    const option = element('option', { text: entry.label });
    option.value = String(entry.value);
    return option;
  }));
  select.value = selected;
}

export function diskUsage(disk, formatSize) {
  const { used, total } = disk;
  const percent = total > 0 ? Math.round(Math.max(0, Math.min(100, (used / total) * 100))) : 0;
  const chart = element('div', { style: 'margin-bottom:8px' });
  const track = element('div', { style: 'background:var(--bg-elevated);border-radius:4px;height:8px;overflow:hidden' });
  const fill = element('div', { style: 'height:100%;transition:width 0.3s' });
  fill.style.width = `${percent}%`;
  fill.style.background = percent > 90 ? 'var(--error)' : percent > 70 ? '#f0ad4e' : 'var(--success)';
  track.append(fill);
  chart.append(element('div', {
    className: 'file-meta', style: 'margin-bottom:4px',
    text: `Disk: ${formatSize(used)} / ${formatSize(total)} (${percent}% used)`,
  }), track);
  return chart;
}
