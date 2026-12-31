import { createHash, randomUUID } from 'node:crypto';
import { fetchSourceListing } from '../bastyon/monitor.js';
import { planDiscovery } from './discovery.js';
import { sourceIdentity } from './listing.js';
import { assignDiscoveryRanks, classifyDelivery, compareBastyonJobs } from './ordering.js';
import { findWatcherJob, resetBaseline } from './repository.js';
import { WatcherRunError } from './runner.js';

const TTL = 5 * 60_000;
const tokenLimit = 512;
const stalePlan = () => new WatcherRunError('PLAN_CHANGED', 'The action or its source has changed. Request a fresh preview.');
const confirmationRequired = () => new WatcherRunError('CONFIRMATION_REQUIRED', 'Preview and confirm this watcher change first.');

function orderedJson(value) {
  if (Array.isArray(value)) return value.map(orderedJson);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, orderedJson(value[key])]));
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(orderedJson(value))).digest('hex');
}

export function applyAcceptedDiscovery(watcher, discovery, ranked) {
  Object.assign(watcher, discovery.fields, { seenVideoIds: discovery.seenVideoIds, nextRank: ranked.nextRank });
  for (const job of ranked.jobs) watcher.jobs[job.id] = job;
}

function bastyonDeliveryPreview(watcher, discovery, classification, change) {
  const { ready, lookups, deferred, excluded, waitingForQuota } = classification;
  const upcomingByVideo = new Set();
  const entries = new Map(discovery.listing.entries.map(entry => [entry.videoId, entry]));
  const excludedIds = new Set(excluded.map(job => job.videoId));
  const known = new Set(watcher.seenVideoIds);
  const upcoming = [
    ...ready.map(job => ({ job, reason: 'eligible' })),
    ...lookups.map(job => ({ job, reason: 'check_date' })),
    ...deferred.map(job => ({ job, reason: 'retry_wait' })),
    ...waitingForQuota.map(job => ({ job, reason: 'quota' })),
  ].sort((a, b) => compareBastyonJobs(a.job, b.job)).map(({ job, reason }) => {
    upcomingByVideo.add(job.videoId);
    return {
      videoId: job.videoId, title: job.title || entries.get(job.videoId)?.title || job.videoId,
      reason, proposed: !Object.hasOwn(watcher.jobs, job.id),
    };
  });
  const ignored = discovery.listing.listingIds.filter(id => !upcomingByVideo.has(id)).map(videoId => {
    const job = findWatcherJob(watcher, videoId);
    const entry = entries.get(videoId);
    let reason;
    if (job?.phase === 'succeeded') reason = 'published';
    else if (excludedIds.has(videoId) || job?.phase === 'excluded') reason = 'before_start';
    else if (job && job.destinationId !== watcher.accountId) reason = 'destination_changed';
    else if (job?.phase === 'review') reason = 'job_review';
    else if (job) reason = job.phase;
    else if (known.has(videoId)) reason = 'already_seen';
    else if (!entry) reason = 'live';
    else if (change.decision === 'reseed' || !watcher.seeded) reason = 'baseline';
    else reason = 'already_seen';
    return { videoId, title: entry?.title || job?.title || videoId, reason };
  });
  return { ignored, upcoming, reviewReason: discovery.reviewReason ?? null };
}

export function createWatcherPreviews(watchers, kind, defaults = {}) {
  const tokens = new Map();
  const editing = new Set();
  const dependencies = req => ({ ...defaults, ...req.app?.locals?.watcherReadAdapters?.[kind] });

  function analyze(watcher, action, patch = {}) {
    if (!['check', 'edit', 'reset'].includes(action) ||
        !patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new WatcherRunError('INVALID_PREVIEW', 'Choose check, edit or reset for the preview.', 400);
    }
    if (action === 'check') {
      const decision = patch.decision ?? 'accept';
      if (!['accept', 'reseed'].includes(decision)) {
        throw new WatcherRunError('INVALID_PREVIEW', 'Choose accept or reseed for this listing.', 400);
      }
      if (patch.allowDisabled !== undefined && typeof patch.allowDisabled !== 'boolean') {
        throw new WatcherRunError('INVALID_PREVIEW', 'allowDisabled must be a boolean.', 400);
      }
      return { action, decision, allowDisabled: patch.allowDisabled ?? false };
    }
    if (action === 'reset') return { action, decision: 'reseed' };

    const candidate = { ...patch };
    if (candidate.sourceUrl !== undefined || candidate.type !== undefined) {
      candidate.type ??= watcher.type;
      candidate.sourceUrl ??= watcher.sourceUrl;
    }
    const clean = watchers.validateWatcherInput(candidate, { partial: true });
    const identity = clean.sourceUrl === undefined ? watcher.sourceIdentity : sourceIdentity(clean.type, clean.sourceUrl);
    return {
      action, clean, sourceChanged: identity !== watcher.sourceIdentity,
      keepReduced: kind === 'drive' && clean.keepFiles !== undefined && (clean.keepFiles < watcher.keepFiles ||
        (clean.keepFiles === watcher.keepFiles && Boolean(watcher.retentionApproval))),
    };
  }

  async function plan(req, watcher, change) {
    const { fetchListing = fetchSourceListing, previewRetention = async () => [], now = Date.now } = dependencies(req);
    let listing, discovery, ranked, deliveryPreview;
    const items = [];
    if (change.action !== 'edit' || change.sourceChanged) {
      const next = structuredClone(watcher);
      if (change.action === 'reset' || change.sourceChanged) {
        resetBaseline(next, { futureOnly: change.action === 'reset', now: now() });
        Object.assign(next, change.clean);
      }
      listing = await fetchListing(next.sourceUrl, { readOnly: true, cookiePolicy: { ids: next.cookieProfileIds } });
      const plannedAt = now();
      discovery = planDiscovery(next, listing, {
        confirm: change.decision || 'accept', now: plannedAt, profileId: listing.profileId ?? null, profileVersion: listing.profileVersion ?? null,
      });
      ranked = assignDiscoveryRanks(next, discovery, plannedAt);
      const candidates = kind === 'bastyon'
        ? [...Object.values(next.jobs), ...ranked.jobs].filter(job => job.destinationId === next.accountId)
        : ranked.jobs;
      const classification = classifyDelivery(next, candidates, { now: plannedAt, kind });
      const entries = new Map(discovery.listing.entries.map(entry => [entry.videoId, entry]));
      const proposed = new Set(ranked.jobs.map(job => job.id));
      const byVideo = jobs => new Set(jobs.filter(job => proposed.has(job.id)).map(job => job.videoId));
      const ready = byVideo(classification.ready);
      const waiting = byVideo([...classification.lookups, ...classification.deferred, ...classification.waitingForQuota]);
      const excluded = byVideo(classification.excluded);
      const queued = byVideo(ranked.jobs);
      const known = new Set(watcher.seenVideoIds);
      for (const videoId of discovery.listing.listingIds) {
        const item = { videoId, title: entries.get(videoId)?.title || videoId };
        if (excluded.has(videoId)) items.push({ ...item, action: 'exclude', reason: 'before_source_start' });
        else if (waiting.has(videoId)) items.push({ ...item, action: 'defer', reason: 'awaiting_eligibility' });
        else if (ready.has(videoId) || queued.has(videoId)) items.push({ ...item, action: 'queue', reason: 'discovered' });
        else if (change.action === 'reset' || change.sourceChanged || !watcher.seeded) items.push({ ...item, action: 'seed', reason: 'baseline' });
        else items.push({ ...item, action: 'skip', reason: known.has(videoId) ? 'already_seen' : 'live' });
      }
      if (kind === 'bastyon' && change.action === 'check') {
        deliveryPreview = bastyonDeliveryPreview(next, discovery, classification, change);
      }
    }

    const affectedFiles = change.keepReduced
      ? (await previewRetention(watcher, { ...watcher, ...change.clean }, req)).map(file => ({
        id: file.id,
        name: String(file.name || file.id),
      }))
      : [];
    const counts = { seed: 0, queue: 0, defer: 0, exclude: 0, skip: 0, trash: affectedFiles.length };
    for (const item of items) counts[item.action]++;
    return { items, counts, affectedFiles, listing, discovery, ranked, deliveryPreview };
  }

  function fingerprint(watcher, change, planned) {
    const withoutTitles = items => items.map(({ title, ...item }) => item);
    const delivery = planned.deliveryPreview;
    return digest({
      watcherId: watcher.id, configVersion: watcher.configVersion, sourceRevision: watcher.sourceRevision,
      change, profileId: planned.listing?.profileId ?? null, profileVersion: planned.listing?.profileVersion ?? null, counts: planned.counts,
      items: withoutTitles(planned.items), fileIds: planned.affectedFiles.map(file => file.id),
      ...(delivery && { delivery: { ...delivery, ignored: withoutTitles(delivery.ignored), upcoming: withoutTitles(delivery.upcoming) } }),
    });
  }

  async function build(req, watcher, change) {
    const planned = await plan(req, watcher, change);
    if (watchers.getWatcher(watcher.id)?.configVersion !== watcher.configVersion) throw stalePlan();
    return planned;
  }

  return {
    analyze,
    dependencies,
    async preview(req, watcher, change) {
      const { now = Date.now } = dependencies(req);
      const planned = await build(req, watcher, change);
      for (const [token, entry] of tokens) {
        if (entry.expiresAt <= now()) tokens.delete(token);
      }
      if (tokens.size >= tokenLimit) tokens.delete(tokens.keys().next().value);
      const confirmationToken = randomUUID();
      const expiresAt = now() + TTL;
      tokens.set(confirmationToken, {
        sessionId: req.sessionID, digest: fingerprint(watcher, change, planned), expiresAt,
      });
      return {
        configVersion: watcher.configVersion, counts: planned.counts, items: planned.items,
        affectedFiles: planned.affectedFiles, confirmationToken, expiresAt,
        ...(planned.deliveryPreview && { deliveryPreview: planned.deliveryPreview }),
      };
    },
    async verify(req, watcher, change, required) {
      const token = req.body?.confirmationToken;
      if (!token && !required) return undefined;
      if (!token) throw confirmationRequired();
      const { now = Date.now } = dependencies(req);
      const entry = tokens.get(token);
      if (typeof token !== 'string' || !entry || entry.sessionId !== req.sessionID || entry.expiresAt <= now()) throw stalePlan();
      let planned;
      try {
        planned = await build(req, watcher, change);
      } catch (err) {
        if (err.code === 'STORE_UNAVAILABLE') throw err;
        throw stalePlan();
      }
      if (tokens.get(token) !== entry || entry.expiresAt <= now() ||
          entry.digest !== fingerprint(watcher, change, planned)) throw stalePlan();
      tokens.delete(token);
      return planned;
    },
    async edit(id, callback) {
      if (editing.has(id)) throw new WatcherRunError('WATCHER_BUSY', 'Another watcher edit is in progress.');
      editing.add(id);
      try { return await callback(); } finally { editing.delete(id); }
    },
  };
}
