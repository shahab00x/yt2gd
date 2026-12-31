import assert from 'node:assert/strict';
import { test } from 'node:test';

test('invalid links are inert and transfer history inserts external fields as text', async t => {
  const { safeDownloadUrl, safeExternalUrl } = await import('../../client/src/dom.js');
  const { renderHistory } = await import('../../client/src/views/dashboard.js');
  const origin = 'https://app.example.invalid';
  assert.equal(safeExternalUrl('javascript:void(0)'), null);
  assert.equal(safeExternalUrl('http://legacy.example.invalid/'), null);
  assert.equal(safeExternalUrl('https://drive.google.com/file/d/fixture/view'), 'https://drive.google.com/file/d/fixture/view');
  assert.equal(safeDownloadUrl('https://other.example.invalid/api/transfer/file/fixture', origin), null);
  assert.equal(safeDownloadUrl('/api/auth/logout', origin), null);
  assert.equal(safeDownloadUrl('/api/transfer/file/fixture%20file', origin), origin + '/api/transfer/file/fixture%20file');

  const prior = globalThis.document;
  const nodes = [];
  globalThis.document = {
    createElement(tag) {
      const node = {
        tag, style: {}, children: [], textContent: '',
        append(...children) { this.children.push(...children); },
        set innerHTML(_) { assert.fail('Dynamic content must not be parsed as HTML'); },
      };
      nodes.push(node);
      return node;
    },
  };
  t.after(() => {
    if (prior === undefined) delete globalThis.document;
    else globalThis.document = prior;
  });

  const name = '<img data-fixture> & "雪".mp4';
  renderHistory([
    { fileName: name, folder: 'نام <b>', time: 'fixture', webViewLink: 'javascript:void(0)', success: true },
    { fileName: 'Another', webViewLink: 'https://drive.google.com/file/d/fixture/view', success: false },
  ]);
  assert.ok(nodes.some(node => node.textContent === name));
  assert.ok(nodes.some(node => node.textContent === 'نام <b> · fixture'));
  assert.equal(nodes.some(node => node.tag === 'img'), false);
  assert.equal(nodes.filter(node => node.tag === 'a').length, 1);
  assert.equal(nodes.find(node => node.tag === 'a').rel, 'noopener');
});

test('disk usage handles missing used bytes and unavailable storage without a misleading bar', async t => {
  const { diskUsage } = await import('../../client/src/dom.js');
  const prior = globalThis.document;
  globalThis.document = {
    createElement: () => ({ style: {}, children: [], append(...nodes) { this.children.push(...nodes); } }),
  };
  t.after(() => {
    if (prior === undefined) delete globalThis.document;
    else globalThis.document = prior;
  });
  for (const disk of [{ total: 57, free: 38 }, { total: 57, used: 19 }]) {
    const [label, track] = diskUsage(disk, String).children;
    assert.equal(label.textContent, 'Disk: 19 / 57 (33% used)');
    assert.equal(track.children[0].style.width, '33%');
  }
  for (const disk of [null, { total: 57 }, { total: 0, free: 0 }, { total: 57, used: NaN }]) {
    assert.equal(diskUsage(disk, String).textContent, 'Disk usage unavailable');
  }
});
