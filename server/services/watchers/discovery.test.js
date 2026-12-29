import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCollection, sourceIdentity } from './listing.js';
import { planDiscovery } from './discovery.js';

const id = index => String(index).padStart(11, '0');
const listing = (count, start = 0) => parseCollection(JSON.stringify({
  entries: Array.from({ length: count }, (_, index) => ({ id: id(index + start), title: `fixture ${index}` })),
}));
const watcher = { type: 'playlist', id: 'fixture', seenVideoIds: [], baselineStatus: 'awaiting' };
const fixtureError = { code: 'LISTING_INVALID' };

test('collection parsing rejects malformed or partial data while keeping genuine empty and live listings distinct', () => {
  for (const text of ['', '{}', '[]', '{"entries":[]', '{"entries":[{}]}', '{"entries":[],"partial":true}', '{"entries":[null]}', '{"id":"abcdefghijk"}']) {
    assert.throws(() => parseCollection(text), fixtureError);
  }
  assert.deepEqual(parseCollection('{"entries":[]}').listingIds, []);
  const result = parseCollection(JSON.stringify({ entries: [
    { id: id(1), title: 'first' }, { id: id(1), title: 'duplicate' },
    { id: id(2), live_status: 'is_upcoming' }, { id: id(3), live_status: 'was_live' },
    { id: id(4), is_live: true }, { id: id(4), live_status: 'was_live' },
  ] }));
  assert.deepEqual(result.entries.map(entry => entry.videoId), [id(1), id(3), id(4)]);
  assert.equal(result.entries[0].title, 'first');
  assert.deepEqual(result.filteredLiveIds, [id(2)]);
  assert.deepEqual(result.listingIds, [id(1), id(2), id(3), id(4)]);
});

test('normalized source identity ignores tracking and equivalent channel roots, preserving tabs and playlist IDs', () => {
  assert.equal(sourceIdentity('channel', 'https://m.youtube.com/@fixture/?si=one'), sourceIdentity('channel', 'https://www.youtube.com/@fixture/videos'));
  assert.notEqual(sourceIdentity('channel', 'https://www.youtube.com/@fixture/streams'), sourceIdentity('channel', 'https://www.youtube.com/@fixture/videos'));
  assert.equal(sourceIdentity('playlist', 'https://youtube.com/playlist?list=PLtest&si=tracking'), sourceIdentity('playlist', 'https://www.youtube.com/playlist?list=PLtest'));
  assert.notEqual(sourceIdentity('playlist', 'https://youtube.com/playlist?list=PLtest'), sourceIdentity('playlist', 'https://youtube.com/playlist?list=pltest'));
});

test('baseline and established discovery are pure, retain live arrivals for later, and never replay 2,001 known IDs', () => {
  const base = planDiscovery(watcher, listing(2001), { now: 100 });
  assert.equal(base.status, 'accepted');
  assert.equal(base.fields.baselineAt, 100);
  assert.equal(base.candidates.length, 0);
  assert.equal(base.seenVideoIds.length, 2001);
  assert.deepEqual(watcher.seenVideoIds, []);
  const existing = { ...watcher, ...base.fields, seenVideoIds: base.seenVideoIds };
  for (let i = 0; i < 3; i++) assert.deepEqual(planDiscovery(existing, listing(2001)).candidates, []);
  const live = parseCollection(JSON.stringify({
    entries: [...listing(2001).entries.map(entry => ({ id: entry.videoId })), { id: id(2001), is_live: true }],
  }));
  assert.deepEqual(planDiscovery(existing, live).candidates, []);
  assert.equal(planDiscovery(existing, live).seenVideoIds.includes(id(2001)), false);
  assert.deepEqual(planDiscovery(existing, listing(2002)).candidates.map(entry => entry.videoId), [id(2001)]);
});

test('empty, shrink, backlog and changed cookie catalogs need explicit review', () => {
  const empty = planDiscovery(watcher, listing(0));
  assert.equal(empty.review.reason, 'empty_baseline');
  assert.equal(planDiscovery(watcher, listing(0), { confirm: 'reseed' }).fields.baselineStatus, 'ready');
  const base = listing(100);
  const accepted = planDiscovery(watcher, base, { profileId: 'a' });
  const existing = { ...watcher, ...accepted.fields, seenVideoIds: accepted.seenVideoIds };
  assert.equal(planDiscovery(existing, listing(49), { profileId: 'a' }).review.reason, 'listing_shrank');
  const shrink = planDiscovery(existing, listing(49), { profileId: 'a', confirm: 'accept' });
  assert.equal(shrink.fields.maxEntriesSeen, 49);
  assert.equal(planDiscovery(existing, listing(120), { profileId: 'a' }).candidates.length, 20);
  assert.equal(planDiscovery(existing, listing(121), { profileId: 'a' }).review.reason, 'large_backlog');
  assert.equal(planDiscovery(existing, base, { profileId: 'b' }).status, 'accepted');
  assert.equal(planDiscovery(existing, listing(101), { profileId: 'b' }).review.reason, 'changed_profile_catalog');
});
