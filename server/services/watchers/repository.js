import { createJsonRepository, isId, isRecord, uniqueRecords } from '../json-repository.js';
import { sourceIdentity } from './listing.js';

const revision = value => Number.isSafeInteger(value) && value > 0;
const timestamp = value => value === null || (Number.isFinite(value) && value >= 0);
const baselines = new Set(['awaiting', 'review', 'ready']);

export function initialWatcherState(playlistAddAt) {
  return {
    configVersion: 1, sourceRevision: 1, nextRank: 1, playlistAddAt,
    baselineAt: null, baselineStatus: 'awaiting',
    baselineMode: null, acceptedListingIds: null, acceptedProfileId: null, acceptedProfileVersion: null, pendingReview: null,
    seenVideoIds: [], jobs: {}, quotaEvents: [], lastSuccessAt: null, cookieProfileIds: null,
  };
}

export function jobId(watcherId, sourceRevision, videoId) {
  return `${watcherId}:${sourceRevision}:${videoId}`;
}

export function findWatcherJob(watcher, videoId, sourceRevision = watcher?.sourceRevision) {
  return watcher?.jobs[jobId(watcher.id, sourceRevision, videoId)] || null;
}

export function newWatcherJob(watcher, videoId, { updatedAt = Date.now(), ...overrides } = {}) {
  const { id, sourceRevision, configVersion, sourceUrl } = watcher;
  return {
    id: jobId(id, sourceRevision, videoId), watcherId: id, sourceRevision, configVersion,
    videoId, sourceUrl, destinationId: watcher.driveFolderId || watcher.accountId || null,
    rank: watcher.nextRank++, version: 1, phase: 'pending', attempt: 0, nextAttemptAt: null, uploadDate: null,
    draftId: null, mediaUrl: null, expectedTxid: null, txid: null, fileId: null,
    profileId: null, errorCode: null, updatedAt, ...overrides,
  };
}

export function addSeenIds(watcher, ids) {
  const next = new Set(watcher.seenVideoIds);
  for (const videoId of ids) if (isId(videoId)) next.add(videoId);
  if (next.size === watcher.seenVideoIds.length) return false;
  watcher.seenVideoIds = [...next];
  return true;
}

export function transitionJob(job, patch, at = Date.now()) {
  Object.assign(job, patch, { version: (job.version ?? 1) + 1, updatedAt: at });
  return job;
}

export function resetBaseline(watcher, { futureOnly = true, now = Date.now() } = {}) {
  for (const job of Object.values(watcher.jobs || {})) {
    if (job.sourceRevision === watcher.sourceRevision && ['pending', 'ready', 'retry_wait', 'downloading', 'staged'].includes(job.phase)) {
      transitionJob(job, { phase: 'cancelled', errorCode: 'SOURCE_REPLACED', quotaReserved: false }, now);
    }
  }
  watcher.sourceRevision++;
  watcher.configVersion++;
  watcher.baselineStatus = 'awaiting';
  watcher.baselineAt = null;
  watcher.baselineMode = futureOnly ? 'future' : null;
  watcher.revisionStartedAt = now;
  watcher.acceptedListingIds = null;
  watcher.acceptedProfileId = null;
  watcher.acceptedProfileVersion = null;
  watcher.pendingReview = null;
  watcher.seeded = false;
  watcher.seenVideoIds = [];
  watcher.lastStatus = 'never';
  watcher.lastError = '';
  watcher.lastCheckAt = 0;
  watcher.lastEntryCount = 0;
  watcher.maxEntriesSeen = 0;
}

function saveSuccess(watcher, job, log) {
  watcher.jobs[job.id] = job;
  if (timestamp(log.at) && log.at !== null) {
    watcher.quotaEvents.push({ jobId: job.id, at: log.at });
    watcher.lastSuccessAt = Math.max(watcher.lastSuccessAt ?? 0, log.at);
  }
}

export function completeWatcherJob(watcher, job, log) {
  if (job.phase === 'succeeded') return false;
  transitionJob(job, {
    phase: 'succeeded', fileId: log.fileId || null, draftId: log.draftId || null,
    txid: log.txid || null, nextAttemptAt: null, quotaReserved: false, errorCode: null,
  }, log.at);
  saveSuccess(watcher, job, log);
  watcher.uploadLog.push(log);
  if (job.sourceRevision === watcher.sourceRevision) addSeenIds(watcher, [log.videoId]);
  return true;
}

export function recordWatcherSuccess(watcher, log) {
  return completeWatcherJob(watcher, findWatcherJob(watcher, log.videoId) || newWatcherJob(watcher, log.videoId), log);
}

function validWatcher(watcher, version) {
  if (![watcher.uploadLog, watcher.recentErrors].every(value =>
    value === undefined || (Array.isArray(value) && value.every(isRecord)),
  )) return false;
  if (watcher.seenVideoIds !== undefined &&
      (!Array.isArray(watcher.seenVideoIds) || !watcher.seenVideoIds.every(isId))) return false;
  if (version !== 2) return true;
  return revision(watcher.configVersion) && revision(watcher.sourceRevision) && revision(watcher.nextRank) &&
    ['start', 'end'].includes(watcher.playlistAddAt) && baselines.has(watcher.baselineStatus) &&
    timestamp(watcher.baselineAt) && timestamp(watcher.lastSuccessAt) &&
    Array.isArray(watcher.seenVideoIds) && new Set(watcher.seenVideoIds).size === watcher.seenVideoIds.length &&
    isRecord(watcher.jobs) && Object.entries(watcher.jobs).every(([id, job]) =>
      isRecord(job) && job.id === id && job.watcherId === watcher.id && isId(job.videoId) &&
      revision(job.configVersion) && revision(job.sourceRevision) && revision(job.rank),
    ) &&
    uniqueRecords(watcher.quotaEvents, 'jobId', id => typeof id === 'string' && Boolean(watcher.jobs[id])) &&
    watcher.quotaEvents.every(event => event.at !== null && timestamp(event.at)) &&
    (watcher.cookieProfileIds === null || (Array.isArray(watcher.cookieProfileIds) &&
      watcher.cookieProfileIds.every(isId) && new Set(watcher.cookieProfileIds).size === watcher.cookieProfileIds.length));
}

function migrateWatcher(watcher, playlistAddAt, legacyCap) {
  const seen = watcher.seenVideoIds || [];
  const logs = watcher.uploadLog || [];
  const state = { ...watcher, ...initialWatcherState(playlistAddAt), uploadLog: logs, recentErrors: watcher.recentErrors || [] };
  if (watcher.seeded) {
    const incomplete = seen.length >= legacyCap || !seen.length ||
      (watcher.maxEntriesSeen || 0) > new Set(seen).size ||
      logs.some(log => !isId(log.videoId));
    state.baselineStatus = incomplete ? 'review' : 'ready';
  }
  addSeenIds(state, [...seen, ...logs.map(log => log.videoId)]);
  const orderedLogs = [...logs].sort((a, b) =>
    (Number(a.at) || 0) - (Number(b.at) || 0) ||
    String(a.fileId || a.txid || a.videoId).localeCompare(String(b.fileId || b.txid || b.videoId)),
  );
  for (const [index, log] of orderedLogs.entries()) {
    if (!isId(log.videoId)) continue;
    const previous = findWatcherJob(state, log.videoId);
    const canonicalId = jobId(state.id, state.sourceRevision, log.videoId);
    if (previous) {
      // Keep additional legacy receipts without creating another dispatchable job.
      const historyId = `${canonicalId}:legacy:${index}`;
      delete state.jobs[canonicalId];
      state.jobs[historyId] = { ...previous, id: historyId };
      const event = state.quotaEvents.find(item => item.jobId === canonicalId);
      if (event) event.jobId = historyId;
    }
    const job = newWatcherJob(state, log.videoId, {
      phase: 'succeeded', txid: log.txid || null, fileId: log.fileId || null,
      draftId: log.draftId || null, updatedAt: Number(log.at) || 0,
    });
    saveSuccess(state, job, log);
  }
  return state;
}

function needsDiscoveryMetadata(watcher) {
  return !Object.hasOwn(watcher, 'revisionStartedAt') || !Object.hasOwn(watcher, 'acceptedListingIds');
}

function addDiscoveryMetadata(watcher) {
  if (!needsDiscoveryMetadata(watcher)) return watcher;
  return {
    revisionStartedAt: watcher.createdAt ?? null,
    requestedSourceUrl: watcher.sourceUrl,
    sourceIdentity: sourceIdentity(watcher.type, watcher.sourceUrl),
    baselineMode: null, acceptedListingIds: null, acceptedProfileId: null, acceptedProfileVersion: null, pendingReview: null,
    ...watcher,
  };
}

export function createWatcherRepository({ path, playlistAddAt, legacyCap }) {
  const repository = createJsonRepository({
    path, version: 2, defaults: () => ({ schemaVersion: 2, watchers: [] }),
    validate: value => isRecord(value) && uniqueRecords(value.watchers) &&
      value.watchers.every(watcher => validWatcher(watcher, value.schemaVersion)),
  });

  function upgrade(store) {
    if (store.schemaVersion !== 2) {
      store.watchers = store.watchers.map(watcher => migrateWatcher(watcher, playlistAddAt, legacyCap));
      store.schemaVersion = 2;
    }
    store.watchers = store.watchers.map(addDiscoveryMetadata);
    return store;
  }

  function mutate(change) {
    return repository.mutate(store => change(upgrade(store)));
  }

  return {
    read: () => upgrade(repository.read()),
    prepare() {
      repository.prepare();
      const existing = repository.readExisting();
      if (existing && (existing.schemaVersion !== 2 || existing.watchers.some(needsDiscoveryMetadata))) {
        repository.replace(upgrade(existing));
      }
    },
    mutate,
    mutateWatcher(id, change) {
      let updated = null;
      mutate(store => {
        updated = store.watchers.find(watcher => watcher.id === id) || null;
        if (!updated || change(updated) === false) return false;
        updated.updatedAt = Date.now();
      });
      return updated;
    },
    remove(id) {
      return mutate(store => {
        const index = store.watchers.findIndex(watcher => watcher.id === id);
        if (index === -1) return false;
        const watcher = store.watchers[index];
        if (watcher.deletedAt) return false;
        watcher.deletedAt = Date.now();
        watcher.enabled = false;
        watcher.configVersion++;
        return true;
      });
    },
  };
}
