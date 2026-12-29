import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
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
  for (const args of invocations) {
    assert.ok(args.includes('--ignore-config'));
    assert.equal(args.includes('--no-check-certificates'), false);
  }
  assert.ok(progress.length >= 1);
  assert.doesNotMatch(progress.join('\n'), /progress-sentinel|private-metadata-sentinel/);
  assert.equal(cleanYtdlpError({ stderr: 'ERROR: https://user:password@example.invalid/path?token=private' }), 'ERROR: https://example.invalid/path');
});
