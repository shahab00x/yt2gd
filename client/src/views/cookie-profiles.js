import { element, fillOptions } from '../dom.js';

function action(label, handler) {
  const button = element('button', { className: 'btn btn-ghost', text: label });
  button.type = 'button';
  button.addEventListener('click', handler);
  return button;
}

function move(list, from, to) {
  const next = list.slice();
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

function statusText(profile) {
  if (profile.status === 'unavailable') return 'Cookie file unavailable. Replace it to use this profile.';
  if (profile.cooldownUntil > Date.now()) return 'Cooling down until ' + new Date(profile.cooldownUntil).toLocaleTimeString();
  if (profile.status === 'unverified') return 'Public sample accessible. Session unverified.';
  if (profile.lastSuccessAt) return 'Last successful use ' + new Date(profile.lastSuccessAt).toLocaleString();
  return { verified: 'Verified', error: 'Test could not verify access', expired: 'Session expired', available: 'Available' }[profile.status] || 'Untested';
}

export function manageCookieProfiles(api, form, list, notice) {
  const name = form.querySelector('[name=name]');
  const file = form.querySelector('[name=cookies]');
  let busy = false;
  async function refresh() {
    const { profiles, repairCode } = await api.list();
    list.replaceChildren();
    if (repairCode) list.append(element('p', { text: 'The previous cookie file could not be imported. Add a valid cookie profile.' }));
    if (!profiles.length) list.append(element('p', { className: 'hint', text: 'No cookie profiles are configured.' }));
    const ids = profiles.map(profile => profile.id);
    profiles.forEach((profile, index) => {
      const row = element('section', { className: 'history-item', style: 'margin-bottom:8px' });
      const sourceLabel = profile.source === 'drive'
        ? (profile.driveAvailable ? 'Google Drive · ' : 'Google Drive copy not in use · ')
        : '';
      row.append(element('strong', { text: profile.name }), element('p', { className: 'hint', text: sourceLabel + statusText(profile) }));
      const earlier = action('Move up', () => run(() => api.order(move(ids, index, index - 1))));
      const later = action('Move down', () => run(() => api.order(move(ids, index, index + 1))));
      earlier.disabled = index === 0;
      later.disabled = index === ids.length - 1;
      const test = action('Test', () => run(async () => {
        const { profile: updated } = await api.test(profile.id);
        notice.textContent = statusText(updated);
      }));
      if (profile.source === 'drive') {
        row.append(earlier, later, test);
        list.append(row);
        return;
      }
      const replacement = element('input');
      replacement.type = 'file';
      replacement.accept = '.txt,text/plain';
      replacement.hidden = true;
      replacement.addEventListener('change', () => {
        if (replacement.files[0]) run(() => api.replace(profile.id, replacement.files[0]), 'Cookie profile replaced.');
      });
      row.append(earlier, later, replacement, action('Replace file', () => replacement.click()), test,
        action('Remove', () => {
          if (confirm(`Remove the cookie profile “${profile.name}”?`)) run(() => api.remove(profile.id), 'Cookie profile removed.');
        }));
      list.append(row);
    });
  }

  async function run(operation, message = '') {
    if (busy) return;
    busy = true;
    notice.textContent = 'Working…';
    try {
      await operation();
      if (message || notice.textContent === 'Working…') notice.textContent = message;
      await refresh();
    } catch (error) {
      const watchers = error.details?.watchers;
      notice.textContent = watchers?.length ? error.message + ' ' + watchers.join(', ') : error.message;
    } finally {
      busy = false;
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    if (file.files[0]) run(async () => { await api.create(name.value, file.files[0]); form.reset(); }, 'Cookie profile added.');
  });
  refresh().catch(error => { notice.textContent = error.message; });
}

export function watcherCookieOptions(container, api) {
  const mode = element('select', { className: 'form-control' });
  mode.setAttribute('aria-label', 'Cookie profile selection');
  fillOptions(mode, [
    { value: 'global', label: 'Global order' },
    { value: 'none', label: 'Anonymous' },
    { value: 'custom', label: 'Choose profiles' },
  ], 'global');
  const custom = element('div');
  const hint = element('p', { className: 'hint' });
  const status = element('p', { className: 'hint' });
  container.append(mode, custom, hint, status);
  let selected = [];
  let profiles = [];
  let acceptedProfileId;
  let loadError = '';

  function render() {
    const reorder = (index, to) => { selected = move(selected, index, to); render(); };
    custom.hidden = mode.value !== 'custom';
    const choices = profiles.filter(profile => !selected.includes(profile.id));
    const choose = element('select', { className: 'form-control' });
    choose.setAttribute('aria-label', 'Available cookie profiles');
    fillOptions(choose, [{ value: '', label: 'Select a profile' }, ...choices.map(profile => ({
      value: profile.id, label: profile.name,
    }))], '');
    choose.addEventListener('change', () => {
      if (choose.value) { selected.push(choose.value); render(); }
    });
    const rows = selected.map((id, index) => {
      const profile = profiles.find(item => item.id === id);
      const row = element('div');
      const up = action('↑', () => reorder(index, index - 1));
      up.setAttribute('aria-label', 'Move profile up');
      up.disabled = index === 0;
      const down = action('↓', () => reorder(index, index + 1));
      down.setAttribute('aria-label', 'Move profile down');
      down.disabled = index === selected.length - 1;
      row.append(element('span', { text: profile?.name || 'Unavailable profile' }), up, down, action('Remove', () => {
        selected = selected.filter(item => item !== id);
        render();
      }));
      return row;
    });
    custom.replaceChildren(...rows, choose);
    hint.textContent = loadError;
    const active = profiles.find(profile => profile.id === acceptedProfileId);
    status.textContent = active ? 'Last accepted listing used ' + active.name + ' · ' + statusText(active) : '';
  }

  mode.addEventListener('change', render);
  render();
  api.list().then(data => { profiles = data.profiles; render(); }).catch(error => { loadError = error.message; render(); });
  return {
    fill(watcher = {}) {
      const ids = watcher.cookieProfileIds;
      selected = ids?.slice() || [];
      mode.value = ids == null ? 'global' : ids.length ? 'custom' : 'none';
      acceptedProfileId = watcher.acceptedProfileId;
      render();
    },
    read() {
      if (mode.value === 'custom' && !selected.length) throw new Error('Choose at least one cookie profile.');
      return mode.value === 'global' ? null : mode.value === 'none' ? [] : selected.slice();
    },
  };
}
