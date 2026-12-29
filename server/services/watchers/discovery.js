import { normalizeListing } from './listing.js';

const minShrinkHistory = 20;
const maxAutomaticAdditions = 20;

function sameCatalog(previous, next) {
  const ids = new Set(previous);
  return ids.size === next.length && next.every(id => ids.has(id));
}

export function planDiscovery(watcher, input, { now = Date.now(), profileId = null, profileVersion = null, confirm } = {}) {
  const listing = normalizeListing(input);
  const baseline = watcher.baselineStatus === 'awaiting' || watcher.seeded === false || (!watcher.baselineStatus && !watcher.seeded);
  const known = new Set(watcher.seenVideoIds || []);
  const highWater = watcher.maxEntriesSeen || 0;
  const discovered = listing.entries.filter(entry => !known.has(entry.videoId));
  const priorIds = watcher.acceptedListingIds;
  const size = listing.listingIds.length;
  const profileChanged = (watcher.acceptedProfileId ?? null) !== profileId ||
    Boolean(profileVersion && watcher.acceptedProfileVersion && watcher.acceptedProfileVersion !== profileVersion);
  const catalogChanged = !baseline && Array.isArray(priorIds) && profileChanged && !sameCatalog(priorIds, listing.listingIds);
  const shrink = !baseline && highWater >= minShrinkHistory && size < highWater / 2;

  let reason;
  if (watcher.baselineStatus === 'review' && !watcher.pendingReview) reason = 'unverified_legacy_history';
  else if (baseline && !size) reason = 'empty_baseline';
  else if (catalogChanged) reason = 'changed_profile_catalog';
  else if (shrink) reason = 'listing_shrank';
  else if (!baseline && discovered.length > maxAutomaticAdditions) reason = 'large_backlog';
  else if (watcher.pendingReview) reason = watcher.pendingReview.reason;

  if (reason && !['accept', 'reseed'].includes(confirm)) {
    return { status: 'review', review: { reason, profileId, proposedIds: listing.listingIds }, listing, candidates: [] };
  }

  const reseed = confirm === 'reseed';
  const latest = baseline && !reseed && watcher.initialMode === 'latest' && watcher.baselineMode !== 'future';
  const candidates = latest ? listing.entries : baseline || reseed ? [] : discovered;
  if (baseline || reseed) for (const id of listing.listingIds) known.add(id);
  else for (const entry of discovered) known.add(entry.videoId);
  return {
    status: 'accepted', listing, candidates, latest, reviewReason: reason,
    seenVideoIds: [...known],
    fields: {
      baselineStatus: 'ready', baselineAt: baseline || reseed ? now : watcher.baselineAt ?? null,
      baselineMode: null, seeded: true, pendingReview: null,
      lastEntryCount: size, maxEntriesSeen: shrink || reseed ? size : Math.max(highWater, size),
      acceptedListingIds: listing.listingIds, acceptedProfileId: profileId, acceptedProfileVersion: profileVersion,
    },
  };
}
