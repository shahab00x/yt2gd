import { createHash, randomUUID } from 'node:crypto';
import { fetchSourceListing } from '../bastyon/monitor.js';
import { planDiscovery } from './discovery.js';
import { sourceIdentity } from './listing.js';
import { assignDiscoveryRanks, classifyDelivery } from './ordering.js';
import { resetBaseline } from './repository.js';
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
    let listing, discovery, ranked;
    const items = [];
    if (change.action !== 'edit' || change.sourceChanged) {
      const next = structuredClone(watcher);
      if (change.action === 'reset' || change.sourceChanged) {
        resetBaseline(next, { futureOnly: change.action === 'reset', now: now() });
        Object.assign(next, change.clean);
      }
      listing = await fetchListing(next.sourceUrl, { readOnly: true, cookiePolicy: { ids: next.cookieProfileIds } });
      discovery = planDiscovery(next, listing, {
        confirm: change.decision || 'accept', now: now(), profileId: listing.profileId ?? null, profileVersion: listing.profileVersion ?? null,
      });
      ranked = assignDiscoveryRanks(next, discovery, now());
      const classification = classifyDelivery(next, ranked.jobs, { now: now(), kind });
      const entries = new Map(discovery.listing.entries.map(entry => [entry.videoId, entry]));
      const byVideo = jobs => new Set(jobs.map(job => job.videoId));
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
    }

    const affectedFiles = change.keepReduced
      ? (await previewRetention(watcher, { ...watcher, ...change.clean }, req)).map(file => ({
        id: file.id,
        name: String(file.name || file.id),
      }))
      : [];
    const counts = { seed: 0, queue: 0, defer: 0, exclude: 0, skip: 0, trash: affectedFiles.length };
    for (const item of items) counts[item.action]++;
    return { items, counts, affectedFiles, listing, discovery, ranked };
  }

  function fingerprint(watcher, change, planned) {
    return digest({
      watcherId: watcher.id, configVersion: watcher.configVersion, sourceRevision: watcher.sourceRevision,
      change, profileId: planned.listing?.profileId ?? null, profileVersion: planned.listing?.profileVersion ?? null, counts: planned.counts,
      items: planned.items.map(({ title, ...item }) => item), fileIds: planned.affectedFiles.map(file => file.id),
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
