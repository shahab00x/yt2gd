import { element } from '../dom.js';

const dateLabel = timestamp => timestamp == null ? 'Unavailable' : new Date(timestamp).toLocaleString();

export function watcherStateLabel(watcher) {
  const baseline = watcher.baselineStatus === 'review' ? 'Baseline needs review'
    : watcher.baselineStatus === 'awaiting' ? 'Awaiting baseline'
      : watcher.baselineAt == null ? 'Legacy baseline' : `Baseline ${dateLabel(watcher.baselineAt)}`;
  const quota = watcher.availableQuota === undefined ? ''
    : ` · ${watcher.availableQuota} quota slots · Next slot ${dateLabel(watcher.nextQuotaAt)}`;
  return `${baseline} · Last success ${dateLabel(watcher.lastSuccessAt)} · ${watcher.pendingCount || 0} pending · ${watcher.reviewCount || 0} need review · Next retry ${dateLabel(watcher.nextAttemptAt)}${quota}`;
}

function showPlan(plan, { title, confirmLabel, decision, disabled = false, summary }) {
  return new Promise(resolve => {
    const dialog = element('dialog', {
      className: 'card',
      style: 'max-width:min(650px,92vw);max-height:85vh;overflow:auto;color:var(--text-primary);background:var(--bg-surface);border:1px solid var(--border)',
    });
    const heading = element('h2', { text: title });
    heading.id = 'watcher-preview-title';
    dialog.setAttribute('aria-labelledby', heading.id);
    dialog.append(heading);
    if (disabled) dialog.append(element('p', { text: 'This check runs once while the watcher is disabled.' }));
    const counts = plan.counts || {};
    dialog.append(element('p', {
      text: summary || `${counts.seed || 0} to remember · ${counts.queue || 0} to queue · ${counts.defer || 0} deferred · ${counts.exclude || 0} excluded`,
    }));
    if (plan.affectedFiles?.length) {
      dialog.append(element('h3', { text: 'Drive files affected' }));
      const files = element('ul');
      for (const file of plan.affectedFiles) files.append(element('li', { text: `${file.name} (${file.id})` }));
      dialog.append(files);
    }
    const proposed = (plan.items || []).filter(item => item.action !== 'skip');
    if (proposed.length) {
      const list = element('ul', { style: 'max-height:40vh;overflow:auto' });
      for (const item of proposed) {
        list.append(element('li', { text: `${item.title || item.videoId} · ${item.action.replaceAll('_', ' ')}` }));
      }
      dialog.append(list);
    }
    const buttons = element('div', { style: 'display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;margin-top:16px' });
    if (decision === 'accept') {
      const reseed = element('button', { className: 'btn btn-ghost', text: 'Preview reseed' });
      reseed.addEventListener('click', () => dialog.close('reseed'));
      buttons.append(reseed);
    }
    const cancel = element('button', { className: 'btn btn-ghost', text: 'Cancel' });
    cancel.addEventListener('click', () => dialog.close('cancel'));
    const confirm = element('button', { className: 'btn btn-primary', text: confirmLabel });
    confirm.addEventListener('click', () => dialog.close('confirm'));
    buttons.append(cancel, confirm);
    dialog.append(buttons);
    dialog.addEventListener('close', () => {
      const choice = dialog.returnValue;
      dialog.remove();
      resolve(choice);
    }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
    cancel.focus();
  });
}

const confirmation = plan => ({ configVersion: plan.configVersion, confirmationToken: plan.confirmationToken });

export async function confirmWatcherCheck(api, watcher, { show = showPlan } = {}) {
  const allowDisabled = !watcher.enabled;
  let decision = 'accept';
  while (true) {
    const plan = await api.preview(watcher.id, 'check', { allowDisabled, decision });
    const choice = await show(plan, {
      title: 'Preview watcher check', confirmLabel: decision === 'reseed' ? 'Confirm new baseline' : 'Run this check',
      decision, disabled: allowDisabled,
    });
    if (choice === 'reseed' && decision === 'accept') {
      decision = 'reseed';
      continue;
    }
    if (choice !== 'confirm') return undefined;
    return api.checkNow(watcher.id, { ...confirmation(plan), decision, allowDisabled });
  }
}

export async function confirmWatcherReset(api, watcher, show = showPlan) {
  const plan = await api.preview(watcher.id, 'reset');
  const choice = await show(plan, { title: 'Preview new baseline', confirmLabel: 'Reset baseline' });
  if (choice !== 'confirm') return undefined;
  return api.reset(watcher.id, confirmation(plan));
}

export async function saveWatcherEdit(api, watcher, patch, show = showPlan) {
  try {
    return await api.update(watcher.id, { ...patch, configVersion: watcher.configVersion });
  } catch (err) {
    if (err.code !== 'CONFIRMATION_REQUIRED') throw err;
  }
  const plan = await api.preview(watcher.id, 'edit', patch);
  const choice = await show(plan, { title: 'Preview watcher changes', confirmLabel: 'Apply changes' });
  if (choice !== 'confirm') return undefined;
  return api.update(watcher.id, { ...patch, ...confirmation(plan) });
}

export async function confirmDriveAdoption(api, watcher, show = showPlan) {
  const plan = await api.retention(watcher.id);
  const summary = `${plan.ownedCount} managed · ${plan.unmanagedCount} unmanaged · ${plan.conflictCount} ownership conflicts`;
  if (!plan.adoptable.length) {
    await show({}, { title: 'Drive file ownership', summary, confirmLabel: 'Close' });
    return undefined;
  }
  const choice = await show({ affectedFiles: plan.adoptable }, {
    title: 'Adopt listed legacy Drive files', summary, confirmLabel: 'Adopt these files',
  });
  if (choice !== 'confirm') return undefined;
  return api.adopt(watcher.id, plan.configVersion, plan.adoptable.map(file => file.id));
}
