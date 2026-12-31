import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planDiscovery } from './discovery.js';
import { assignDiscoveryRanks, classifyDelivery, quotaStatus } from './ordering.js';
import { planDriveSelection } from '../gdrive-auto/helpers.js';
import { initialWatcherState } from './repository.js';

const A = { videoId: 'aaaaaaaaaaa', title: 'A', timestamp: 500 };
const B = { videoId: 'bbbbbbbbbbb', title: 'B', timestamp: null };
const C = { videoId: 'ccccccccccc', title: 'C', timestamp: 100 };
const D = { videoId: 'ddddddddddd', title: 'D', timestamp: 900 };
const labels = jobs => jobs.map(job => job.title);
const playlist = direction => ({
  ...initialWatcherState(direction), id: 'watcher', sourceUrl: 'https://www.youtube.com/playlist?list=PLfixture',
  type: 'playlist', baselineStatus: 'ready', dailyLimit: 2, limitWindowHours: 1,
});

test('playlist start and end ordering ignores timestamps and selects the correct latest', () => {
  for (const [direction, expected, latest] of [['start', ['A', 'B'], 'A'], ['end', ['C', 'B'], 'C']]) {
    const watcher = playlist(direction);
    const poll = planDiscovery(watcher, { entries: [A, B, C] }, { now: 100 });
    const ranked = assignDiscoveryRanks(watcher, poll, 100);
    assert.deepEqual(ranked.jobs.map(job => job.rank), [1, 2, 3]);
    assert.deepEqual(labels(planDriveSelection(ranked.jobs, [], 2).candidates), expected);

    const first = { ...watcher, baselineStatus: 'awaiting', initialMode: 'latest' };
    const plan = planDiscovery(first, { entries: [A, B, C] });
    const baseline = assignDiscoveryRanks(first, plan, 100);
    assert.deepEqual(labels(baseline.jobs), [latest]);
    assert.equal(baseline.jobs[0].bypassDate, true);
    const after = {
      ...first, ...plan.fields, seenVideoIds: plan.seenVideoIds,
      nextRank: baseline.nextRank, jobs: { [baseline.jobs[0].id]: baseline.jobs[0] },
    };
    const next = assignDiscoveryRanks(after, planDiscovery(after, { entries: [D, C, B, A] }), 101);
    assert.deepEqual(labels(next.jobs), ['D']);
    assert.deepEqual(labels(Object.values(after.jobs)), [latest]);
    assert.ok(next.jobs[0].rank > baseline.jobs[0].rank);

    const future = { ...first, initialMode: 'future' };
    const seed = planDiscovery(future, { entries: [A, B, C] });
    assert.equal(seed.seenVideoIds.length, 3);
    assert.deepEqual(assignDiscoveryRanks(future, seed).jobs, []);
  }
});

test('channel cutoff defers unknown dates and selects an older eligible item when the newest is excluded', () => {
  const now = new Date(2026, 0, 2, 6).getTime();
  const watcher = { ...playlist('start'), type: 'channel', revisionStartedAt: now };
  const list = { entries: [A, B, C] };
  const { jobs } = assignDiscoveryRanks(watcher, planDiscovery(watcher, list), now);
  assert.deepEqual(labels(jobs), ['C', 'B', 'A']);
  const result = classifyDelivery(watcher, jobs, {
    now, kind: 'drive', dates: { [A.videoId]: '20260101', [C.videoId]: '20260102' },
  });
  assert.deepEqual(labels(result.excluded), ['A']);
  assert.deepEqual(labels(result.lookups), ['B']);
  assert.deepEqual(labels(result.ready), ['C']);
  const retry = classifyDelivery(watcher, jobs, {
    now, kind: 'drive', dates: { [A.videoId]: '20260101', [B.videoId]: '20260102', [C.videoId]: '20260102' },
  });
  assert.deepEqual(labels(planDriveSelection(retry.ready, [], 2).candidates), ['B', 'C']);
});

test('Drive supersedes a late low-ranked retry only once higher-ranked successes fill its limit', () => {
  const old = { id: 'old', rank: 1, title: 'Old' };
  const newArrival = { id: 'new', rank: 3, title: 'New' };
  const before = planDriveSelection([old, newArrival], [{ id: 'existing', rank: 2 }], 2);
  assert.deepEqual(labels(before.candidates), ['New']);
  assert.deepEqual(labels(before.waiting), ['Old']);
  assert.deepEqual(before.superseded, []);
  const after = planDriveSelection([old], [{ id: 'existing', rank: 2 }, { id: 'replacement', rank: 3 }], 2);
  assert.deepEqual(after.candidates, []);
  assert.deepEqual(labels(after.superseded), ['Old']);
  assert.deepEqual(after.excessFiles, []);
});

test('a quota held by successful events and reservations defers all date requests until expiry', () => {
  const now = 10_000_000;
  const watcher = { ...playlist('end'), type: 'channel', quotaEvents: [{ jobId: 'success', at: now - 100 }] };
  const held = { id: 'held', phase: 'review', quotaReserved: true, sourceRevision: watcher.sourceRevision };
  const { jobs } = assignDiscoveryRanks(watcher, planDiscovery(watcher, { entries: [A, B] }), now);
  const filled = { ...watcher, jobs: { held } };
  const status = quotaStatus(filled, now);
  assert.equal(status.remaining, 0);
  assert.equal(status.nextQuotaAt, now - 100 + 3_600_000);
  assert.deepEqual(classifyDelivery(filled, jobs, { now }).lookups, []);
  assert.equal(classifyDelivery(filled, jobs, { now }).ready.length, 0);
  const later = classifyDelivery(filled, jobs, { now: status.nextQuotaAt });
  assert.equal(later.quota.remaining, 1);
  assert.deepEqual(labels(later.lookups), ['B']);
  assert.deepEqual(labels(later.waitingForQuota), ['A']);
  const permanentlyHeld = { ...watcher, dailyLimit: 1, jobs: { held } };
  assert.equal(quotaStatus(permanentlyHeld, now).nextQuotaAt, null);
  assert.equal(quotaStatus(permanentlyHeld, now).blockedReason, 'quota_reserved');
});
