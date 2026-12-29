/**
 * Drive-helper tests using a fake googleapis client. No credentials/network.
 * Run: node --test server/services/gdrive-auto/drive-helpers.test.js
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ensureAutoUploadFolder,
  listDriveFolderFiles,
  renameDriveFolder,
} from '../gdrive.js';

import * as driveService from '../gdrive.js';

const folder = (id, name) => ({
  id,
  name,
  mimeType: 'application/vnd.google-apps.folder',
});

const mediaFile = (id, createdTime) => ({
  id,
  name: `${id}.mp4`,
  mimeType: 'video/mp4',
  createdTime,
});

test('ensureAutoUploadFolder resolves yt2gd/auto-uploaded/<safe watcher name>', async () => {
  const queries = [];
  const created = [];
  const listings = [
    { files: [folder('root-folder', 'yt2gd')] },
    { files: [] },
    { files: [] },
  ];
  const drive = {
    files: {
      list: async ({ q }) => {
        queries.push(q);
        return { data: listings.shift() || { files: [] } };
      },
      create: async ({ requestBody }) => {
        created.push(requestBody);
        const id = requestBody.name === 'auto-uploaded' ? 'auto-folder' : 'watcher-folder';
        return { data: { id, name: requestBody.name } };
      },
    },
  };

  const result = await ensureAutoUploadFolder(drive, "Bob's / streams");

  assert.equal(result.id, 'watcher-folder');
  assert.equal(result.parentId, 'auto-folder');
  assert.equal(result.name, "Bob's - streams");
  assert.ok(queries[0].includes(`'root' in parents`));
  assert.ok(queries[1].includes(`'root-folder' in parents`));
  assert.equal(queries.length, 2);
  assert.deepEqual(created[0].parents, ['root-folder']);
  assert.deepEqual(created[1].parents, ['auto-folder']);
});

test('listDriveFolderFiles follows pagination and escapes the parent id', async () => {
  const calls = [];
  const drive = {
    files: {
      list: async (params) => {
        calls.push(params);
        if (calls.length === 1) {
          return { data: { files: [mediaFile('f1', '2026-01-01T00:00:00Z')], nextPageToken: 'page-2' } };
        }
        return { data: { files: [mediaFile('f2', '2026-01-02T00:00:00Z')] } };
      },
    },
  };

  const files = await listDriveFolderFiles(drive, "parent'id");

  assert.equal(files.length, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].pageToken, 'page-2');
  assert.ok(calls[0].q.includes(`'parent\\'id' in parents`));
  assert.equal(calls[0].pageSize, 1000);
});

test('the Drive service exposes no permanent deletion or pruning operation', () => {
  assert.equal(driveService.deleteDriveFile, undefined);
  assert.equal(driveService.pruneDriveFolder, undefined);
});

test('renameDriveFolder sanitizes the new folder name', async () => {
  let updateArgs;
  const drive = {
    files: {
      update: async (args) => {
        updateArgs = args;
        return { data: { id: args.fileId, name: args.requestBody.name } };
      },
    },
  };

  const result = await renameDriveFolder(drive, 'folder-1', 'New/Name');

  assert.equal(updateArgs.fileId, 'folder-1');
  assert.equal(updateArgs.requestBody.name, 'New-Name');
  assert.equal(result.name, 'New-Name');
});

test('an unbound watcher gets a distinct folder and a pinned folder must still belong to its parent', async () => {
  const { readPinnedDriveFolder } = await import('../gdrive.js');
  let creates = 0;
  const parentOf = new Map([['known', 'auto-folder'], ['moved', 'somewhere-else']]);
  const drive = {
    files: {
      list: async ({ q }) => ({
        data: { files: q.includes("name = 'yt2gd'")
          ? [folder('root-folder', 'yt2gd')]
          : q.includes("name = 'auto-uploaded'") ? [folder('auto-folder', 'auto-uploaded')]
            : [folder('known', 'Fixture Name')] },
      }),
      get: async ({ fileId }) => {
        if (!parentOf.has(fileId)) throw Object.assign(new Error('not found'), { code: 404 });
        return { data: { ...folder(fileId, 'Renamed'), parents: [parentOf.get(fileId)], trashed: false } };
      },
      create: async ({ requestBody }) => {
        assert.deepEqual(requestBody.parents, ['auto-folder']);
        return { data: { id: 'new-folder-' + (++creates) } };
      },
    },
  };
  assert.equal((await ensureAutoUploadFolder(drive, 'Fixture Name')).id, 'new-folder-1');
  const pinned = await readPinnedDriveFolder(drive, 'known', 'auto-folder');
  assert.equal(pinned.id, 'known');
  assert.equal(pinned.name, 'Renamed');
  await assert.rejects(readPinnedDriveFolder(drive, 'missing', 'auto-folder'), { code: 'DESTINATION_UNAVAILABLE' });
  await assert.rejects(readPinnedDriveFolder(drive, 'moved', 'auto-folder'), { code: 'DESTINATION_UNAVAILABLE' });
  assert.equal(creates, 1);
});

test('a repeated pagination token cannot be mistaken for a complete listing', async () => {
  let calls = 0;
  const drive = { files: { list: async () => {
    calls++;
    if (calls > 2) throw new Error('Fixture repeated more than twice');
    return { data: { files: [], nextPageToken: 'repeated' } };
  } } };
  await assert.rejects(listDriveFolderFiles(drive, 'fixture-folder'), { code: 'DRIVE_LIST_INCOMPLETE' });
  assert.equal(calls, 2);
});

test('one watcher create sends its job properties without a hidden retry on disconnect', async t => {
  const { createFixture } = await import('../../test/helpers.js');
  const { uploadFileToDriveFolder } = await import('../gdrive.js');
  const fixture = createFixture(t);
  const media = fixture.write('tmp/synthetic.mp4', 'fixture bytes');
  const properties = { watcherId: 'fixture', videoId: 'aaaaaaaaaaa', jobId: 'fixture:1:aaaaaaaaaaa', rank: '4' };
  let calls = 0;
  const drive = { files: { create: async (request, options) => {
    calls++;
    assert.deepEqual(request.requestBody.appProperties, properties);
    assert.equal(options.retry, false);
    for await (const chunk of request.media.body) assert.ok(chunk.length);
    throw new Error('fixture response lost');
  } } };
  await assert.rejects(uploadFileToDriveFolder(drive, media, 'fixture-folder', 'fixture.mp4', null, null, {
    appProperties: properties,
  }), /response lost/);
  assert.equal(calls, 1);
});

test('guarded retention uses a single recoverable Drive trash update', async () => {
  const { trashDriveFile } = await import('../gdrive.js');
  let writes = 0;
  const drive = { files: {
    delete: () => assert.fail('permanent deletion is forbidden'),
    update: async (request, options) => {
      writes++;
      assert.equal(request.fileId, 'fixture-file');
      assert.deepEqual(request.requestBody, { trashed: true });
      assert.equal(options.retry, false);
      assert.equal(options.headers['If-Match'], 'fixture-etag');
      return { data: { id: request.fileId, trashed: true } };
    },
  } };
  await trashDriveFile(drive, 'fixture-file', 'fixture-etag');
  assert.equal(writes, 1);
});
