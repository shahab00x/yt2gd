import { element } from '../dom.js';

const dateLabel = timestamp => timestamp == null ? 'Unavailable' : new Date(timestamp).toLocaleString();

const reviewMessages = new Map([
  ['unverified_legacy_history', 'The previous watcher history is incomplete. Check the lists before allowing delivery.'],
  ['empty_baseline', 'YouTube returned an empty listing. Check the source and cookie profile before confirming.'],
  ['changed_profile_catalog', 'The current cookie profile can see a different set of videos.'],
  ['listing_shrank', 'YouTube returned far fewer videos than usual. Check the source and cookie profile before confirming.'],
  ['large_backlog', 'More than 20 videos showed up as unseen.'],
]);

const videoStatus = new Map([
  ['published', 'Already published'], ['already_seen', 'Already remembered'], ['baseline', 'Will be remembered'],
  ['live', 'Live or upcoming on YouTube'], ['before_start', 'Before the watcher start date'],
  ['destination_changed', 'Destination changed. See Delivery jobs.'], ['job_review', 'See Delivery jobs'],
  ['failed', 'Delivery failed. See Delivery jobs.'], ['cancelled', 'Delivery cancelled'],
  ['downloading', 'Download in progress'], ['uploading', 'Upload in progress'], ['broadcasting', 'Publication in progress'],
  ['check_date', 'Upload date to be checked'], ['retry_wait', 'Waiting to retry'], ['quota', 'Waiting for quota'],
]);

function videoList(title, items, emptyText, ordered = false) {
  const section = element('section', {
    style: 'min-width:0;padding:12px;border:1px solid var(--border);border-radius:8px;overflow-wrap:anywhere',
  });
  section.append(element('h3', { text: `${title} (${items.length})`, style: 'margin-bottom:8px' }));
  if (!items.length) {
    section.append(element('p', { className: 'hint', text: emptyText }));
    return section;
  }
  const list = element(ordered ? 'ol' : 'ul', { style: 'padding-left:1.4em;max-height:36vh;overflow:auto' });
  for (const item of items) {
    const row = element('li', { style: 'margin-bottom:6px' });
    row.append(element('span', { text: item.title || item.videoId }));
    const status = [
      item.proposed === true ? 'Proposed' : item.proposed === false ? 'Already queued' : '',
      videoStatus.get(item.reason),
    ].filter(Boolean).join(' · ');
    if (status) row.append(element('div', { className: 'file-meta', text: status }));
    list.append(row);
  }
  section.append(list);
  return section;
}

function showDeliveryPreview(dialog, preview, reseed) {
  const message = reviewMessages.get(preview.reviewReason);
  if (message) dialog.append(element('p', { text: message }));
  dialog.append(element('p', {
    className: 'hint',
    text: reseed
      ? 'Videos in the current listing will be remembered. Existing delivery jobs can still run.'
      : 'Preview does not queue videos. Running this check saves proposed videos. Only selected videos get individual checks or downloads. Channel videos published before the watcher start date are skipped.',
  }));
  const lists = element('div', {
    style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,235px),1fr));gap:12px;margin-top:12px',
  });
  const deferred = preview.upcoming.filter(item => ['quota', 'retry_wait'].includes(item.reason));
  const selected = preview.upcoming.filter(item => !['quota', 'retry_wait'].includes(item.reason));
  lists.append(
    videoList('Ignored this check', preview.ignored, 'No videos to ignore.'),
    videoList('Selected for this check', selected, 'No videos selected.', true),
  );
  if (deferred.length) lists.append(videoList('Deferred', deferred, '', true));
  dialog.append(lists);
}

export function watcherStateLabel(watcher) {
  const baseline = watcher.baselineStatus === 'review' ? 'Baseline needs review'
    : watcher.baselineStatus === 'awaiting' ? 'Awaiting baseline'
      : watcher.baselineAt == null ? 'Legacy baseline' : `Baseline ${dateLabel(watcher.baselineAt)}`;
  const parts = [baseline, watcher.lastSuccessAt ? `Last success ${dateLabel(watcher.lastSuccessAt)}` : 'No uploads yet',
    `${watcher.pendingCount || 0} pending`];
  if (watcher.reviewCount) parts.push(`${watcher.reviewCount} need review`);
  if (watcher.nextAttemptAt && watcher.availableQuota !== 0) {
    parts.push(watcher.nextAttemptAt <= Date.now() ? 'Retry due at next check' : `Retry after ${dateLabel(watcher.nextAttemptAt)}`);
  }
  if (watcher.availableQuota !== undefined) {
    parts.push(`${watcher.availableQuota} slots for new videos`);
    if (watcher.nextQuotaAt) parts.push(`Next slot ${dateLabel(watcher.nextQuotaAt)}`);
  }
  return parts.join(' · ');
}

function showPlan(plan, { title, confirmLabel, decision, disabled = false, summary }) {
  return new Promise(resolve => {
    const dialog = element('dialog', {
      className: 'card',
      style: 'max-width:min(650px,92vw);max-height:85vh;overflow:auto;color:var(--text-primary);background:var(--bg-surface);border:1px solid var(--border)',
    });
    if (plan.deliveryPreview) dialog.style.width = 'min(650px,92vw)';
    const heading = element('h2', { text: title });
    heading.id = 'watcher-preview-title';
    dialog.setAttribute('aria-labelledby', heading.id);
    dialog.append(heading);
    if (disabled) dialog.append(element('p', { text: 'This check runs once while the watcher is disabled.' }));
    if (plan.deliveryPreview) {
      showDeliveryPreview(dialog, plan.deliveryPreview, decision === 'reseed');
    } else {
      const counts = plan.counts || {};
      dialog.append(element('p', {
        text: summary || `${counts.seed || 0} to remember · ${counts.queue || 0} to queue · ${counts.defer || 0} deferred · ${counts.exclude || 0} excluded`,
      }));
    }
    if (plan.affectedFiles?.length) {
      dialog.append(element('h3', { text: 'Drive files affected' }));
      const files = element('ul');
      for (const file of plan.affectedFiles) files.append(element('li', { text: `${file.name} (${file.id})` }));
      dialog.append(files);
    }
    const proposed = plan.deliveryPreview ? [] : (plan.items || []).filter(item => item.action !== 'skip');
    if (proposed.length) {
      const list = element('ul', { style: 'max-height:40vh;overflow:auto' });
      for (const item of proposed) {
        list.append(element('li', { text: `${item.title || item.videoId} · ${item.action.replaceAll('_', ' ')}` }));
      }
      dialog.append(list);
    }
    const buttons = element('div', { style: 'display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;margin-top:16px' });
    if (decision === 'accept') {
      const reseed = element('button', {
        className: 'btn btn-ghost', text: plan.deliveryPreview ? 'Preview future-only baseline' : 'Preview reseed',
      });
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
    const confirmLabel = decision === 'reseed'
      ? (plan.deliveryPreview ? 'Confirm baseline and run check' : 'Confirm new baseline')
      : (plan.deliveryPreview ? 'Run check and allow delivery' : 'Run this check');
    const choice = await show(plan, {
      title: 'Preview watcher check', confirmLabel, decision, disabled: allowDisabled,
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
