import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { writeFileSync, readFileSync } from 'node:fs';
import { createFixture } from '../test/helpers.js';

const localCookie = '.youtube.com\tTRUE\t/\tTRUE\t2000000000\tSID\tlocal-session';
const driveCookie = '.youtube.com\tTRUE\t/\tTRUE\t2000000000\tSID\tdrive-session';

test('Drive cookies sync by freshness; requests upload before trash and input folders initialize automatically', async t => {
  const fixture = createFixture(t);
  const settings = await import('./settings.js');
  const cookies = await import('./cookie-profiles.js');
  const { syncDriveCookies } = await import('./drive-cookie-sync.js');
  const { withYoutubeCookies } = await import('./cookie-selection.js');
  const {
    parseDriveRequest, processDriveRequestFile, runDriveInputCycle,
  } = await import('./drive-inputs.js');

  settings.updateGdriveSettings({ clientId: 'fixture', clientSecret: 'fixture', refreshToken: 'fixture' });
  const uploaded = cookies.saveProfile({
    name: 'My cookies', text: localCookie, sourceFileName: 'cookies.txt',
  });
  const remoteFile = {
    id: 'drive-cookie', name: 'cookies.txt', mimeType: 'text/plain',
    modifiedTime: new Date(Date.now() + 10_000).toISOString(),
  };
  const drive = {
    files: {
      list: async ({ q }) => {
        if (q.includes("name = 'yt2gd'")) return { data: { files: [{ id: 'root', name: 'yt2gd', mimeType: 'application/vnd.google-apps.folder' }] } };
        if (q.includes("name = 'cookies'")) return { data: { files: [{ id: 'cookies', name: 'cookies', mimeType: 'application/vnd.google-apps.folder' }] } };
        if (q.includes("'cookies' in parents")) return { data: { files: [remoteFile] } };
        return { data: { files: [] } };
      },
      get: async ({ alt }) => {
        assert.equal(alt, 'media');
        return { data: Readable.from([Buffer.from(driveCookie)]) };
      },
    },
  };

  await syncDriveCookies({ drive, force: true });
  const remote = settings.loadSettings().cookieProfiles.find(profile => profile.source === 'drive');
  assert.ok(remote);
  assert.equal(remote.supersedesProfileId, uploaded.id);
  const used = await withYoutubeCookies('https://www.youtube.com/watch?v=fixture', {}, ({ cookiesPath, profileId }) => ({
    profileId, text: readFileSync(cookiesPath, 'utf8'),
  }));
  assert.equal(used.profileId, remote.id);
  assert.match(used.value.text, /drive-session/);

  settings.updateSettings(saved => {
    saved.cookieProfiles.find(profile => profile.id === uploaded.id).uploadedAt = Date.now() + 30_000;
  });
  await syncDriveCookies({ drive, force: true });
  assert.equal(cookies.listProfiles().find(profile => profile.id === remote.id).driveAvailable, false);

  assert.deepEqual(parseDriveRequest('https://youtu.be/fixture\n<audio>\n<480>'), {
    url: 'https://youtu.be/fixture', format: 'audio', quality: '480',
  });
  assert.deepEqual(parseDriveRequest('https://youtube.com/watch?v=fixture'), {
    url: 'https://youtube.com/watch?v=fixture', format: 'video', quality: 'best',
  });
  assert.throws(() => parseDriveRequest('https://example.com/video'), /valid YouTube link/);
  assert.throws(() => parseDriveRequest('https://youtu.be/fixture\n<image>'), /Unsupported request option/);

  const order = [];
  const requestFile = { id: 'request-1', name: 'request.txt' };
  const requestOptions = {
    inspect: async () => ({ etag: 'fixture-etag', trashed: false }),
    readText: async () => 'https://youtu.be/fixture\n<video>\n<1080>',
    download: async (...args) => {
      const outputDir = args[11].outputDir;
      const path = join(outputDir, 'video.mp4');
      writeFileSync(path, 'video fixture');
      return path;
    },
    upload: async path => {
      assert.equal(readFileSync(path, 'utf8'), 'video fixture');
      order.push('upload');
      return { id: 'uploaded' };
    },
    trash: async (_drive, id, etag) => {
      assert.equal(id, requestFile.id);
      assert.equal(etag, 'fixture-etag');
      order.push('trash');
    },
  };
  assert.equal(await processDriveRequestFile(drive, requestFile, requestOptions), true);
  assert.deepEqual(order, ['upload', 'trash']);
  await assert.rejects(processDriveRequestFile(drive, requestFile, {
    ...requestOptions,
    upload: async () => { throw new Error('upload failed'); },
    trash: async () => assert.fail('must not trash an unuploaded request'),
  }), /upload failed/);

  const created = [];
  const initializingDrive = {
    files: {
      list: async ({ q }) => q.includes("name = 'yt2gd'")
        ? { data: { files: [{ id: 'root', name: 'yt2gd', mimeType: 'application/vnd.google-apps.folder' }] } }
        : { data: { files: [] } },
      create: async ({ requestBody, media }) => {
        let text = '';
        if (media?.body) {
          for await (const chunk of media.body) text += chunk;
        }
        created.push({ name: requestBody.name, text, mimeType: requestBody.mimeType });
        return { data: { id: requestBody.name, ...requestBody } };
      },
    },
  };
  assert.deepEqual(await runDriveInputCycle({ getDrive: () => initializingDrive }), { processed: 0 });
  assert.deepEqual(created.map(item => item.name), ['README.md', 'cookies', 'requests']);
  assert.match(created.find(item => item.name === 'README.md').text, /automatically/);
  assert.equal(fixture.exists('data/settings.json'), true);
});
