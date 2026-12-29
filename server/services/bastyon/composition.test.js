import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFixture } from '../../test/helpers.js';
import { composePost, validatePostOptions } from './composition.js';
import { buildPayload, inspectPayload, serializePayload, PayloadTooLargeError } from './payload.js';

const videoId = 'a1b2c3d4e5F';
const url = 'https://www.youtube.com/watch?v=' + videoId;
const defaultOrigin = '🔗 Original: ' + url;
const metadata = { title: 'T', description: 'D', videoId };

test('composes each combination with exact spacing and a title fallback', () => {
  for (const originPosition of ['before', 'after']) {
    for (const [includeDescription, includeOrigin, expected] of [
      [true, true, originPosition === 'before' ? defaultOrigin + '\n\nD' : 'D\n\n' + defaultOrigin],
      [true, false, 'D'], [false, true, defaultOrigin], [false, false, 'T'],
    ]) {
      assert.equal(composePost({ includeDescription, includeOrigin, originPosition }, metadata).message, expected);
    }
  }
  assert.equal(composePost({ includeOrigin: false }, { title: ' T ', description: ' \r\n ' }).message, 'T');
  assert.throws(() => composePost({ includeOrigin: false }, { title: ' ', description: '' }), /title|message/i);
});

test('normalizes CRLF, suppresses only identical standalone blocks and expands metadata once', () => {
  const sample = { title: 'فارسی {url} 😺', originalUrl: 'http://youtu.be/' + videoId + '?t=12',
    description: '  خط اول\r\nخط دوم\r\n\r\n' + defaultOrigin + '  ' };
  assert.equal(composePost({}, sample).message, 'خط اول\nخط دوم\n\n' + defaultOrigin);
  assert.equal(composePost({}, { ...sample, description: 'Visit ' + url }).message, 'Visit ' + url + '\n\n' + defaultOrigin);
  assert.equal(composePost({}, { ...sample, description: 'Visit ' + defaultOrigin }).message,
    'Visit ' + defaultOrigin + '\n\n' + defaultOrigin);
  assert.equal(composePost({ originTemplate: '{title}\r\nhttps://youtu.be/{videoId}', includeDescription: false }, sample).message,
    'فارسی {url} 😺\nhttps://youtu.be/' + videoId);
  for (const originTemplate of ['{unknown}', '{{url}}', '{url', 'url}', 'https://example.com/{videoId}', 'https://bad.example/https://youtu.be/{videoId}']) {
    assert.throws(() => validatePostOptions({ originTemplate }), /template/i);
  }
  validatePostOptions({ originTemplate: '😺'.repeat(495) + '{url}' });
  assert.throws(() => validatePostOptions({ originTemplate: '😺'.repeat(496) + '{url}' }), /500/);
  assert.throws(() => composePost({}, { title: 'T' }), /YouTube/);
  assert.throws(() => composePost({}, { ...metadata, originalUrl: 'https://example.test/watch?v=' + videoId }), /YouTube/);
  assert.throws(() => composePost({}, { ...metadata, originalUrl: 'https://youtu.be/aaaaaaaaaaa' }), /YouTube/);
  assert.throws(() => composePost({ originTemplate: '{title} {url}' }, { videoId }), /title/i);
});

test('deduplicates default and imported tags in order and excludes every imported tag on request', () => {
  const tagged = { ...metadata, tags: ['test', ' news ', 'fromhashtag', ...Array.from({ length: 20 }, (_, i) => 'v' + i)] };
  const settings = { defaultTags: ['Test', 'Persian', 'TEST'] };
  const result = composePost(settings, tagged);
  assert.equal(result.tags.length, 15);
  assert.deepEqual(result.tags.slice(0, 4), ['Test', 'Persian', 'news', 'fromhashtag']);
  assert.deepEqual(composePost({ ...settings, includeVideoTags: false }, tagged).tags, ['Test', 'Persian']);
});

test('counts complete RPC JSON including escaping at the 60,000-byte ceiling', () => {
  const base = { message: '😺 فارسی \\ "\n', caption: 'caption', tags: ['a"b'], images: ['https://example.test/a'],
    url: 'peertube://example.test/fixture', settings: { fmt: 'line\n' } };
  const padding = 60_000 - inspectPayload(buildPayload(base)).bytes;
  const payload = buildPayload({ ...base, message: base.message + 'A'.repeat(padding) });
  assert.equal(Buffer.byteLength(JSON.stringify(serializePayload(payload))), 60_000);
  payload.message += 'A';
  assert.equal(inspectPayload(payload).bytes, 60_001);
  assert.throws(() => serializePayload(payload), PayloadTooLargeError);
});

test('watcher options round-trip and final text remains editable independently of raw metadata', async t => {
  createFixture(t);
  const watchers = await import('./watchers.js');
  const drafts = await import('./drafts.js');
  const settings = { includeDescription: false, includeOrigin: false, includeVideoTags: false };
  const watcher = watchers.createWatcher({ type: 'playlist', name: 'fixture', accountId: 'fixture',
    sourceUrl: 'https://www.youtube.com/playlist?list=fixture', ...settings });
  const updated = watchers.updateWatcher(watcher.id, { name: 'edited', originTemplate: '' });
  assert.deepEqual(validatePostOptions(watchers.toSummary(updated)), { ...settings, originTemplate: '', originPosition: 'after' });
  assert.throws(() => watchers.updateWatcher(watcher.id, { includeOrigin: true }), /template/i);
  const preview = composePost(updated, metadata);
  const draft = drafts.createDraft({ description: preview.message, tags: preview.tags, sourceMetadata: metadata });
  assert.equal(draft.description, preview.message);
  drafts.updateDraft(draft.id, { description: 'Operator edit', tags: ['edited'] });
  drafts.updateDraft(draft.id, { status: 'failed' });
  assert.equal(drafts.getDraft(draft.id).description, 'Operator edit');
  assert.deepEqual(drafts.getDraft(draft.id).tags, ['edited']);
  assert.deepEqual(drafts.getDraft(draft.id).sourceMetadata, metadata);
});
