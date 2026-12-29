import { isId, isRecord } from '../json-repository.js';

export const CHANNEL_VIDEO_TABS = ['videos', 'shorts', 'streams', 'live'];

export function normalizeSourceUrl(type, sourceUrl) {
  const value = String(sourceUrl ?? '').trim();
  if (type !== 'channel' || !value) return value;
  try {
    const parsed = new URL(value);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const first = segments[0]?.toLowerCase() || '';
    const last = segments.at(-1)?.toLowerCase();
    const channelRoot = first.startsWith('@') || (['channel', 'c', 'user'].includes(first) && segments.length >= 2);
    if (!channelRoot || CHANNEL_VIDEO_TABS.includes(last)) return value;
    parsed.pathname = `/${segments.join('/')}/videos`;
    return parsed.toString();
  } catch {
    return value;
  }
}

export function sourceIdentity(type, sourceUrl) {
  try {
    const url = new URL(normalizeSourceUrl(type, sourceUrl));
    if (type === 'playlist') return `playlist:${url.searchParams.get('list') || ''}`;
    // Source validation limits watchers to YouTube. Aliases and URL tracking
    // parameters do not identify a different channel tab.
    return `${type}:${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return `${type}:${String(sourceUrl ?? '').trim()}`;
  }
}

export class InvalidListingError extends Error {
  constructor() {
    super('The source did not return a complete, recognizable channel or playlist listing.');
    this.code = 'LISTING_INVALID';
    this.statusCode = 422;
  }
}

const live = entry => entry.is_live === true || ['is_live', 'is_upcoming'].includes(entry.liveStatus ?? entry.live_status);

function requireCollection(collection) {
  if (!isRecord(collection) || !Array.isArray(collection.entries) || collection.partial || collection.incomplete) {
    throw new InvalidListingError();
  }
}

export function normalizeListing(collection) {
  requireCollection(collection);
  if (collection.filteredLiveIds !== undefined && !Array.isArray(collection.filteredLiveIds)) throw new InvalidListingError();

  const entries = new Map();
  const liveIds = new Set();
  for (const id of collection.filteredLiveIds || []) {
    if (isId(id)) liveIds.add(id);
  }
  for (const item of collection.entries) {
    if (!isRecord(item) || !isId(item.videoId)) continue;
    if (live(item)) {
      liveIds.add(item.videoId);
      continue;
    }
    if (!entries.has(item.videoId)) {
      entries.set(item.videoId, {
        videoId: item.videoId,
        url: `https://www.youtube.com/watch?v=${encodeURIComponent(item.videoId)}`,
        title: typeof item.title === 'string' && item.title ? item.title : item.videoId,
        liveStatus: typeof item.liveStatus === 'string' ? item.liveStatus : null,
        timestamp: Number.isFinite(item.timestamp) ? item.timestamp : null,
      });
    }
  }
  if (collection.entries.length && !entries.size && !liveIds.size) throw new InvalidListingError();
  for (const id of entries.keys()) liveIds.delete(id);
  const ids = new Set([...entries.keys(), ...liveIds]);
  const givenOrder = Array.isArray(collection.listingIds) ? collection.listingIds.filter(id => ids.has(id)) : [];
  const listingIds = [...new Set([...givenOrder, ...ids])];
  return {
    entries: listingIds.filter(id => entries.has(id)).map(id => entries.get(id)),
    filteredLiveIds: listingIds.filter(id => liveIds.has(id)),
    listingIds,
  };
}

export function parseCollection(stdout) {
  let raw;
  try {
    raw = JSON.parse(stdout);
  } catch {
    throw new InvalidListingError();
  }
  requireCollection(raw);
  if (raw.entries.some(entry => entry === null || entry?.partial || entry?.incomplete)) throw new InvalidListingError();

  const items = raw.entries.flatMap(entry => {
    if (!isRecord(entry) || !isId(entry.id) ||
        (entry._type && !['video', 'url', 'url_transparent'].includes(entry._type))) return [];
    return [{
      videoId: entry.id, title: entry.title, is_live: entry.is_live,
      liveStatus: entry.live_status,
      timestamp: Number.isFinite(entry.timestamp) ? entry.timestamp : entry.release_timestamp,
    }];
  });
  if (raw.entries.length && !items.length) throw new InvalidListingError();
  return normalizeListing({ entries: items, listingIds: items.map(item => item.videoId) });
}

export function diffNewEntries(entries, seenIds) {
  const seen = new Set(seenIds || []);
  return (entries || []).filter(entry => {
    if (!entry || seen.has(entry.videoId)) return false;
    seen.add(entry.videoId);
    return true;
  });
}
