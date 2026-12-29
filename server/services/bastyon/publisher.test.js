import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFixture } from '../../test/helpers.js';
import axios from 'axios';
import { once } from 'node:events';
import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';

test('publication checkpoints prevent duplicate delivery across failures and serialize the account', async t => {
  const f = createFixture(t);
  const drafts = await import('./drafts.js');
  const { publishDraftById } = await import('./publisher.js');
  const mediaUrl = 'peertube://video.example.invalid/video-1';
  const txid = 'a'.repeat(64);
  let uploadCalls = 0;
  let broadcastCalls = 0;
  let signCalls = 0;
  let funding = true;
  let uploadFailure = false;
  let broadcastFailure = false;
  let signFailure = false;
  let cleanupFailure = false;
  let currentDraft;
  let resumeFunding;
  let fundingEntered;
  const services = {
    getAccount: id => ({ id, address: 'fixture' }),
    unlockAccount: () => ({ address: 'fixture' }),
    createRpc: () => ({
      getUtxos: async () => {
        if (resumeFunding) {
          fundingEntered();
          await resumeFunding;
        }
        return funding ? [{ confirmations: 2, amount: 9999 }] : [];
      },
      broadcast: async () => {
        broadcastCalls++;
        const saved = drafts.getDraft(currentDraft);
        assert.equal(saved.delivery.phase, 'broadcasting');
        assert.equal(saved.delivery.expectedTxid, txid);
        if (broadcastFailure) throw new Error('Lost acknowledgement');
        return txid;
      },
    }),
    upload: async (_, __, ___, ____, { beforeUpload, onMediaReady }) => {
      beforeUpload();
      uploadCalls++;
      assert.equal(drafts.getDraft(currentDraft).delivery.phase, 'uploading');
      if (uploadFailure) throw new Error('Lost reply');
      onMediaReady(mediaUrl);
      assert.equal(drafts.getDraft(currentDraft).delivery.mediaUrl, mediaUrl);
      return mediaUrl;
    },
    sign: () => {
      signCalls++;
      if (signFailure) throw new Error('Signing failed');
      return { txid, rawHex: 'fixture-signed-bytes' };
    },
    unlink: async () => {
      assert.equal(drafts.getDraft(currentDraft).delivery.phase, 'succeeded');
      if (cleanupFailure) throw new Error('File is busy');
    },
  };
  function makeDraft(description = 'Post text', accountId = 'fixture') {
    const draft = drafts.createDraft({ title: 'Fixture', accountId, description, transcode: false });
    return drafts.updateDraft(draft.id, { filePath: f.write(drafts.draftStagingDir(draft.id) + '/payload.mp4', 'fixture') });
  }
  function publish(draft) {
    currentDraft = draft.id;
    return publishDraftById(draft.id, { services });
  }

  const oversized = makeDraft('x'.repeat(60_001));
  await assert.rejects(publish(oversized), { code: 'PAYLOAD_TOO_LARGE' });
  const missingFunds = makeDraft();
  funding = false;
  await assert.rejects(publish(missingFunds), { code: 'INSUFFICIENT_FUNDS' });
  assert.equal(uploadCalls, 0);
  funding = true;

  const brokenUpload = makeDraft();
  uploadFailure = true;
  await assert.rejects(publish(brokenUpload), { code: 'MEDIA_UNKNOWN' });
  assert.equal(drafts.getDraft(brokenUpload.id).delivery.phase, 'review');
  await assert.rejects(publish(brokenUpload), { code: 'PUBLICATION_REVIEW' });
  assert.equal(uploadCalls, 1);
  uploadFailure = false;

  const reusable = makeDraft();
  signFailure = true;
  await assert.rejects(publish(reusable), /signing/i);
  assert.equal(drafts.getDraft(reusable.id).delivery.phase, 'media_ready');
  assert.equal(uploadCalls, 2);
  drafts.updateDraft(reusable.id, { description: 'Edited after saving media' });
  signFailure = false;
  cleanupFailure = true;
  assert.deepEqual(await publish(reusable), { txid });
  assert.equal(drafts.getDraft(reusable.id).delivery.cleanupPending, true);
  assert.deepEqual(await publish(reusable), { txid });
  assert.equal(uploadCalls, 2);
  assert.equal(broadcastCalls, 1);
  cleanupFailure = false;

  const tooLargeAfterMedia = makeDraft('x'.repeat(59_947));
  await assert.rejects(publish(tooLargeAfterMedia), { code: 'PAYLOAD_TOO_LARGE' });
  assert.equal(drafts.getDraft(tooLargeAfterMedia.id).delivery.mediaUrl, mediaUrl);
  assert.equal(uploadCalls, 3);
  assert.equal(broadcastCalls, 1);

  const brokenBroadcast = makeDraft();
  broadcastFailure = true;
  await assert.rejects(publish(brokenBroadcast), { code: 'BROADCAST_UNKNOWN' });
  const ambiguous = drafts.getDraft(brokenBroadcast.id).delivery;
  assert.equal(ambiguous.expectedTxid, txid);
  assert.equal(ambiguous.phase, 'review');
  assert.equal(ambiguous.reviewFrom, 'broadcasting');
  assert.equal(JSON.stringify(drafts.getDraft(brokenBroadcast.id)).includes('fixture-signed-bytes'), false);
  await assert.rejects(publish(brokenBroadcast), { code: 'PUBLICATION_REVIEW' });
  assert.equal(broadcastCalls, 2);
  broadcastFailure = false;

  const first = makeDraft();
  const second = makeDraft('Second', 'alias-same-address');
  const entered = new Promise(resolve => { fundingEntered = resolve; });
  let unpause;
  resumeFunding = new Promise(resolve => { unpause = resolve; });
  const firstResult = publish(first);
  await entered;
  await assert.rejects(publishDraftById(second.id, { services }), { code: 'PUBLISH_BUSY' });
  unpause();
  await firstResult;
  assert.equal(signCalls, 4);
});

test('a failed broadcast never sends through another RPC node', async t => {
  const { BastyonRpcClient } = await import('./rpc.js');
  const calls = [];
  t.mock.method(axios, 'post', async (url, _, options) => {
    calls.push({ url, options });
    if (url.includes('txunspent') && calls.length === 2) return { data: { result: [] } };
    throw new Error('Timeout');
  });
  const rpc = new BastyonRpcClient();
  await rpc.getUtxos('fixture');
  await assert.rejects(rpc.broadcast({ txid: 'a'.repeat(64), rawHex: 'fake', payloadJson: {} }));
  assert.equal(calls.length, 3);
  assert.equal(new URL(calls[2].url).host, new URL(calls[1].url).host);
  assert.equal(calls[2].options.maxRedirects, 0);
});

test('simple and resumable PeerTube writes stop after a lost response and never switch hosts', async t => {
  const { mkdtempSync, truncateSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { Account, hexToWif } = await import('./crypto.js');
  const { uploadVideo, PEERTUBE_LIST_URL } = await import('./media.js');
  const account = Account.fromWif(hexToWif('1'.padStart(64, '0')));
  const root = mkdtempSync(join(tmpdir(), 'yt2gd-media-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'fixture.mp4');
  writeFileSync(file, 'fake');

  const writes = [];
  let started = 0;
  let checks = 0;
  t.mock.method(axios, 'get', async url => {
    if (url === PEERTUBE_LIST_URL) return { data: {} };
    if (url.endsWith('/oauth-clients/local')) return { status: 200, data: { client_id: 'fake', client_secret: 'fake' } };
    if (url.endsWith('/users/me')) return { status: 200, data: { videoChannels: [{ id: 1 }] } };
    assert.fail('Unexpected GET ' + url);
  });
  t.mock.method(axios, 'post', async (url, body, options) => {
    if (url.endsWith('/blockChainAuth')) return { status: 200, data: { externalAuthToken: 'fake', username: 'fixture' } };
    if (url.endsWith('/users/token')) return { status: 200, data: { access_token: 'fake' } };
    writes.push(new URL(url).pathname);
    assert.equal(options.maxRedirects, 0);
    const sink = new Writable({ write(_, __, callback) { callback(); } });
    body.pipe(sink);
    await finished(sink);
    if (url.endsWith('/upload-resumable')) return { status: 201, headers: { location: '?upload_id=fixture' } };
    throw new Error('Lost upload response');
  });
  t.mock.method(axios, 'put', async (url, stream, options) => {
    const closed = once(stream, 'close');
    stream.destroy();
    await closed;
    writes.push(new URL(url).pathname + ':chunk');
    assert.equal(options.maxRedirects, 0);
    throw new Error('Lost chunk response');
  });
  const hooks = { beforeUpload: () => { started++; }, beforeChunk: () => { checks++; } };
  await assert.rejects(uploadVideo(file, account, null, null, hooks), /Lost upload response/);
  assert.deepEqual(writes, ['/api/v1/videos/upload']);
  truncateSync(file, 51 * 1024 * 1024);
  await assert.rejects(uploadVideo(file, account, null, null, hooks), /Lost chunk response/);
  assert.deepEqual(writes, ['/api/v1/videos/upload', '/api/v1/videos/upload-resumable', '/api/v1/videos/upload-resumable:chunk']);
  assert.equal(started, 2);
  assert.equal(checks, 1);
});
