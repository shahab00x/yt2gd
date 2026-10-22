/**
 * Drive-helper tests using a fake googleapis client. No credentials/network.
 * Run: node --test server/services/gdrive-auto/drive-helpers.test.js
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ensureAutoUploadFolder,
  listDriveFolderFiles,
  pruneDriveFolder,
  renameDriveFolder,
} from '../gdrive.js';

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
  assert.ok(queries[2].includes(`name = 'Bob\\'s - streams'`));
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

test('pruneDriveFolder deletes the oldest files and never the protected upload', async () => {
  const files = [
    mediaFile('oldest', '2026-01-01T00:00:00Z'),
    mediaFile('older', '2026-01-02T00:00:00Z'),
    mediaFile('newer', '2026-01-03T00:00:00Z'),
    mediaFile('newest', '2026-01-04T00:00:00Z'),
  ];
  const deleted = [];
  const drive = {
    files: {
      list: async () => ({ data: { files } }),
      delete: async ({ fileId }) => {
        deleted.push(fileId);
        return { data: {} };
      },
    },
  };

  const result = await pruneDriveFolder(drive, 'folder', 2, {
    protectedFileIds: ['oldest'],
  });

  // Newest two stay; oldest would be next but is protected, so only "older"
  // is eligible for deletion.
  assert.deepEqual(deleted, ['older']);
  assert.equal(result.deleted, 1);
  assert.equal(result.kept, 3);
  assert.deepEqual(result.errors, []);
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
