import assert from 'node:assert/strict';
import { test } from 'node:test';
import { confirmWatcherCheck, saveWatcherEdit, watcherStateLabel } from '../../client/src/views/watcher-controls.js';
import { watcherStateSummary } from '../services/watchers/summary.js';

test('a disabled check uses an approved preview and a cancelled preview never posts', async () => {
  const requests = [];
  const planned = { configVersion: 4, confirmationToken: 'fixture-token' };
  const api = {
    preview: async (...args) => { requests.push(['preview', ...args]); return planned; },
    checkNow: async (...args) => requests.push(['check', ...args]),
  };
  const w = { id: 'fixture', enabled: false, configVersion: 4 };
  await confirmWatcherCheck(api, w, { show: async () => 'cancel' });
  assert.equal(requests.length, 1);
  await confirmWatcherCheck(api, w, { show: async () => 'confirm' });
  assert.deepEqual(requests.at(-1), ['check', w.id, {
    configVersion: 4, confirmationToken: 'fixture-token', allowDisabled: true, decision: 'accept',
  }]);
});

test('a protected edit submits the same patch only after preview approval', async () => {
  const writes = [];
  const payload = { name: 'Fixture', keepFiles: 1, playlistAddAt: 'end' };
  const api = {
    update: async (_, body) => {
      writes.push(body);
      if (writes.length === 1) throw Object.assign(new Error(), { code: 'CONFIRMATION_REQUIRED' });
      return { watcher: { name: body.name } };
    },
    preview: async (id, action, patch) => {
      assert.equal(action, 'edit');
      assert.deepEqual(patch, payload);
      return { confirmationToken: 'fixture-edit', configVersion: 6 };
    },
  };
  const response = await saveWatcherEdit(api, { id: 'fixture', configVersion: 6 }, payload, async () => 'confirm');
  assert.equal(response.watcher.name, payload.name);
  assert.deepEqual(writes, [
    { ...payload, configVersion: 6 },
    { ...payload, configVersion: 6, confirmationToken: 'fixture-edit' },
  ]);
});

test('watcher summaries expose pending, review, retry and safely rendered status data', () => {
  const fixture = {
    sourceRevision: 3,
    seeded: true,
    baselineAt: null,
    lastSuccessAt: 40,
    lastError: 'https://alice:secret@example.invalid/source?token=sentinel',
    pendingReview: { reason: 'listing_shrank' },
    jobs: {
      old: { sourceRevision: 2, phase: 'review' },
      due: { sourceRevision: 3, phase: 'retry_wait', nextAttemptAt: 120 },
      notDue: { sourceRevision: 3, phase: 'pending', nextAttemptAt: 150 },
      complete: { sourceRevision: 3, phase: 'succeeded' },
    },
  };
  const summary = watcherStateSummary(fixture);
  assert.equal(summary.pendingCount, 2);
  assert.equal(summary.reviewCount, 2);
  assert.equal(summary.nextAttemptAt, 120);
  assert.doesNotMatch(summary.lastError, /secret|sentinel/);
  const label = watcherStateLabel(summary);
  assert.match(label, /Baseline needs review/);
  assert.match(watcherStateLabel(watcherStateSummary({ ...fixture, pendingReview: null })), /Legacy baseline/);
  assert.match(label, /2 pending/);
});

test('watcher badges distinguish current delivery problems from historical errors', async () => {
  const { watcherStatus } = await import('../../client/src/views/watcher-card.js');
  const healthy = { enabled: true, lastStatus: 'ok', recentErrors: [{ error: 'old failure' }] };
  assert.equal(watcherStatus(healthy), 'ok');
  assert.equal(watcherStatus({ ...healthy, retryCount: 1 }), 'retry');
  assert.equal(watcherStatus({ ...healthy, failedCount: 1 }), 'review');
  assert.equal(watcherStatus({ ...healthy, pendingCount: 268, availableQuota: 0 }), 'quota');
  assert.equal(watcherStatus({ ...healthy, lastStatus: 'error' }), 'error');
  assert.doesNotMatch(watcherStateLabel(healthy), /Unavailable|Next retry/);
  const summary = watcherStateSummary({ sourceRevision: 1, jobs: {
    old: { sourceRevision: 0, phase: 'failed' }, blocked: { sourceRevision: 1, phase: 'failed' },
    retry: { sourceRevision: 1, phase: 'retry_wait' },
  } });
  assert.equal(summary.failedCount, 1);
  assert.equal(summary.retryCount, 1);
});
