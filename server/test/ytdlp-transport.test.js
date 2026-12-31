import assert from 'node:assert/strict';
import { chmodSync, existsSync } from 'node:fs';
import { test } from 'node:test';
import { createFixture } from './helpers.js';

test('every yt-dlp path verifies TLS and keeps transport details out of progress and errors', async t => {
  const f = createFixture(t);
  const executable = f.write('bin/yt-dlp', `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const print = text => fs.writeSync(1, text + '\\n');
fs.appendFileSync(path.join(process.env.YT2GD_RUNTIME_ROOT, 'arguments.jsonl'), JSON.stringify(args) + '\\n');
const cookieIndex = args.indexOf('--cookies');
if (cookieIndex !== -1 && fs.readFileSync(args[cookieIndex + 1], 'utf8').includes('expired-fixture')) {
  fs.writeSync(2, 'ERROR: The provided YouTube account cookies are no longer valid.');
  process.exit(1);
}
if (args.includes('--dump-single-json')) {
  print(JSON.stringify({ entries: [{ id: 'aaaaaaaaaaa', title: 'Fixture' }] }));
} else if (args.includes('--print')) {
  print('20260101');
} else {
  const template = args[args.indexOf('--output') + 1];
  const output = template.replaceAll('%(title)s', 'Fixture').replaceAll('%(channel)s', 'Fixture Channel').replaceAll('%(ext)s', 'mp4');
  fs.writeFileSync(output, 'synthetic file');
  print('[download] Request https://example.invalid/path?secret=progress-sentinel');
  if (args.includes('--print-json')) {
    print(JSON.stringify({ title: 'Fixture', filepath: output, metadata: 'private-metadata-sentinel' }));
  }
}
`);
  chmodSync(executable, 0o700);
  const { downloadFile, downloadWithMetadata, cleanYtdlpError } = await import('../services/downloader.js');
  const { fetchSourceListing, fetchUploadDate } = await import('../services/bastyon/monitor.js');
  const source = 'https://www.youtube.com/watch?v=aaaaaaaaaaa';
  const progress = [];
  await downloadFile(source, 'video', 'best', null, line => progress.push(line));
  const meta = await downloadWithMetadata(source, { onProgress: line => progress.push(line) });
  await fetchSourceListing('https://www.youtube.com/playlist?list=PLfixture');
  assert.equal(await fetchUploadDate(source), '20260101');
  assert.equal(meta.title, 'Fixture');
  const invocations = f.read('arguments.jsonl').trim().split('\n').map(JSON.parse);
  assert.equal(invocations.length, 4);
  const dateArgs = invocations.find(args => args.includes('upload_date'));
  assert.ok(dateArgs.includes('--ignore-no-formats-error'));
  assert.ok(dateArgs.includes('--skip-download'));
  assert.equal(dateArgs[dateArgs.indexOf('--js-runtimes') + 1], 'node');
  for (const args of invocations) {
    assert.ok(args.includes('--ignore-config'));
    assert.equal(args.includes('--no-check-certificates'), false);
  }
  assert.ok(progress.length >= 1);
  assert.doesNotMatch(progress.join('\n'), /progress-sentinel|private-metadata-sentinel/);
  assert.equal(cleanYtdlpError({ stderr: 'ERROR: https://user:password@example.invalid/path?token=private' }), 'ERROR: https://example.invalid/path');

  const { saveProfile, leaseProfile, updateProfileHealth } = await import('../services/cookie-profiles.js');
  const cookies = value => '.youtube.com\tTRUE\t/\tTRUE\t2000000000\tSID\t' + value;
  const a = saveProfile({ name: 'A', text: cookies('expired-fixture') });
  const b = saveProfile({ name: 'B', text: cookies('successful-fixture') });
  const c = saveProfile({ name: 'C', text: cookies('unused-fixture') });
  const reset = () => {
    const lease = leaseProfile(a.id);
    try { updateProfileHealth(lease, { status: 'untested', cooldownUntil: null }); }
    finally { lease.release(); }
  };
  const ids = [a.id, b.id, c.id];
  const selected = [];
  const onProfile = id => selected.push(id);
  await fetchSourceListing('https://www.youtube.com/playlist?list=PLfixture', { cookiePolicy: { ids }, readOnly: true });
  await fetchUploadDate(source, { cookiePolicy: { ids }, onProfile });
  reset();
  await downloadWithMetadata(source, { cookiePolicy: { ids }, onProfile });
  reset();
  await downloadFile(source, 'video', 'best', { ids }, line => progress.push(line));
  await fetchUploadDate(source, { cookiePolicy: { ids, preferred: b.id }, onProfile });
  await downloadWithMetadata('https://example.invalid/other-site', { cookiePolicy: { ids }, onProfile });
  assert.deepEqual(selected, [b.id, b.id, b.id, null]);
  const authenticated = f.read('arguments.jsonl').trim().split('\n').map(JSON.parse).slice(4);
  const leases = authenticated.map(args => args.indexOf('--cookies')).filter(index => index >= 0);
  assert.equal(leases.length, 9);
  const paths = authenticated.flatMap(args => args.includes('--cookies') ? [args[args.indexOf('--cookies') + 1]] : []);
  assert.equal(new Set(paths).size, paths.length);
  assert.ok(paths.every(path => !existsSync(path)));
});
