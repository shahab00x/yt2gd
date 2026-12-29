import { element } from '../dom.js';

export function showWatcherJobs(api, watcher, kind) {
  return showDeliveryJobs({
    title: watcher.name,
    kind,
    load: cursor => api.jobs(watcher.id, cursor),
    retry: (job, version) => api.retryJob(watcher.id, job.id, { version }),
    resolve: (job, data) => api.resolveJob(watcher.id, job.id, data),
  });
}

export function showDeliveryJobs({ title, kind, load, retry, resolve }) {
  const dialog = element('dialog', {
    className: 'card', style: 'max-width:min(44rem,94vw);max-height:80vh;overflow:auto;overflow-wrap:anywhere',
  });
  const list = element('div');
  const notice = element('p', { className: 'hint' });
  notice.setAttribute('role', 'status');
  const close = element('button', { className: 'btn btn-ghost', text: 'Close' });
  close.addEventListener('click', () => dialog.close());
  dialog.append(element('h2', { text: title }), notice, list, close);
  document.body.append(dialog);
  dialog.showModal();
  let cursor;
  let busy = false;

  async function refresh() {
    const response = await load(cursor);
    if (!dialog.open) return;
    list.replaceChildren(...response.jobs.map(jobRow));
    if (!response.jobs.length) list.append(element('p', { text: 'No delivery jobs.' }));
    if (cursor) list.append(button('First page', async () => { cursor = null; }));
    if (response.nextCursor) list.append(button('Next page', async () => { cursor = response.nextCursor; }));
  }

  function button(text, action) {
    const control = element('button', { className: 'btn btn-ghost', text });
    control.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      notice.textContent = '';
      try {
        await action();
        await refresh();
      } catch (error) {
        notice.textContent = error.message;
      } finally {
        busy = false;
      }
    });
    return control;
  }

  function confirmResolution(job, action) {
    const data = { version: job.version, action };
    if (action === 'abandon' && !confirm('Abandon this delivery and keep its history?')) return;
    if (action === 'confirm') {
      const field = kind === 'drive' ? 'fileId' : 'txid';
      data[field] = prompt(kind === 'drive' ? 'Confirmed Drive file ID' : 'Confirmed Bastyon transaction ID', job.expectedTxid || '')?.trim();
      if (!data[field]) return;
    }
    if (action === 'media') {
      data.mediaUrl = prompt('Verified PeerTube media URL')?.trim();
      if (!data.mediaUrl) return;
    }
    data.evidence = prompt('Evidence reference or operator note')?.trim();
    if (data.evidence) return resolve(job, data);
  }

  function jobRow(job) {
    const row = element('section', { className: 'history-item', style: 'margin:8px 0' });
    const parts = [job.phase.replaceAll('_', ' '), job.errorCode?.replaceAll('_', ' ').toLowerCase()];
    if (job.nextAttemptAt) parts.push('Next retry ' + new Date(job.nextAttemptAt).toLocaleString());
    row.append(element('strong', { text: job.title || job.videoId || 'Publication' }),
      element('p', { className: 'file-meta', text: parts.filter(Boolean).join(' · ') }));
    for (const [label, value] of [['Expected transaction', job.expectedTxid], ['Transaction', job.txid],
      ['Drive file', job.fileId], ['Media', job.mediaUrl], ['Evidence', job.resolution?.evidence]]) {
      if (value) row.append(element('p', { className: 'file-meta', text: label + ' · ' + value }));
    }
    if (job.canRetry) row.append(button(job.cleanupPending ? 'Retry cleanup' : 'Retry delivery', () => retry(job, job.version)));
    if (job.phase === 'review') {
      row.append(button('Confirm receipt', () => confirmResolution(job, 'confirm')));
      if (kind === 'bastyon' && !job.expectedTxid && ['uploading', 'legacy'].includes(job.reviewFrom)) {
        row.append(button('Use verified media', () => confirmResolution(job, 'media')));
      }
      row.append(button('Abandon', () => confirmResolution(job, 'abandon')));
    }
    return row;
  }

  refresh().catch(error => { notice.textContent = error.message; });
  return new Promise(done => dialog.addEventListener('close', () => {
    dialog.remove();
    done();
  }, { once: true }));
}
