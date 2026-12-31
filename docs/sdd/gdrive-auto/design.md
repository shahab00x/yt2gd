# Design — Google Drive Auto-Upload

## 1. Overview

Google Drive Auto is a separate section of yt2gd that watches YouTube channel
tabs and playlists, downloads newly discovered videos with yt-dlp, and uploads
them to per-watcher folders on Google Drive.

It intentionally reuses the existing downloader and Drive OAuth credentials but
has its own watcher store, scheduler, API routes, and client view. It does not
touch Bastyon Auto, the vault, the normal `yt2gd/<Month_Day>` upload path, or the
existing transfer flow.

```
client/src/views/gdrive-auto.js       UI: list, add/edit form, check/reset actions
client/src/api.js                     api.gdriveAuto.watchers.*
client/src/main.js                    'gdrive-auto' route

server/routes/gdrive-watchers.js      /api/gdrive/watchers CRUD + check/reset
server/services/gdrive-auto/
  helpers.js                          pure naming/selection/retention helpers
  watchers.js                         data/gdrive-watchers.json store + validation
  scheduler.js                        60s tick, check pipeline, download/upload
server/services/gdrive.js             + folder ensure/list/rename/prune/upload helpers
server/index.js                       mounts routes + starts scheduler
```

## 2. Drive Layout

```
yt2gd/                          existing root used by normal uploads
├── <Month_Day>/                existing normal uploads (unchanged)
└── auto-uploaded/              Google Drive Auto
    ├── <watcher-folder-1>/
    └── <watcher-folder-2>/
```

The watcher folder name is derived from the watcher name by
`sanitizeDriveFolderName()`: path separators become `-`, control characters are
removed, surrounding dots/spaces are trimmed, and the result is capped at 120
characters. Folder names are unique case-insensitively among watchers.

## 3. Watcher Data

Persisted in `data/gdrive-watchers.json` (git-ignored, runtime data):

```json
{
  "watchers": [
    {
      "id": "gdwatch_...",
      "type": "channel",
      "name": "mojtabavahedi43-streams",
      "folderName": "mojtabavahedi43-streams",
      "sourceUrl": "https://www.youtube.com/@mojtabavahedi43/streams",
      "format": "video",
      "quality": "best",
      "audioLanguage": "original",
      "checkIntervalMinutes": 15,
      "keepFiles": 3,
      "initialMode": "latest",
      "enabled": true,
      "seeded": false,
      "seenVideoIds": [],
      "uploadLog": [],
      "recentErrors": [],
      "driveFolderId": "",
      "driveFileCount": 0,
      "lastCheckAt": 0,
      "lastStatus": "never"
    }
  ]
}
```

Defaults: 15-minute interval (5–1440), keep 3 files (1–50), video format, best
quality, original audio. `initialMode` is `latest` (checkbox on) or `future`
(checkbox off).

## 4. Check Pipeline

`runWatcherCheck(id)` runs serially per watcher:

1. Normalize a bare channel URL to `/videos` (explicit `/videos`, `/streams`,
   `/shorts`, `/live` tabs are preserved). This happens again lazily for old
   records, so bare URLs cannot poll the unstable channel home tab.
2. Poll metadata only via the shared Bastyon monitor (`yt-dlp --flat-playlist`).
   Live/upcoming entries are dropped; finished livestream VODs are kept.
3. Reject a suspiciously truncated channel listing when the count falls below
   50% of the historical maximum (minimum history: 20). Playlists are exempt
   because curators legitimately remove items. Nothing is marked or uploaded.
4. First check handling (see §5).
5. Rank new discoveries and due jobs newest first. For a pinned folder,
   verify managed files before individual YouTube requests. Compare their
   ranks with the jobs and select at most `keepFiles` videos per check.
   Keep older candidates pending until newer verified files supersede them.
6. Look up missing publication dates only for selected channel videos.
   Exclude videos published before the watcher start day. Defer unknown
   dates. Neither outcome expands the batch during this check. Playlists
   require no date requests.
7. For a new destination, create the folder only after a video qualifies.
8. For each eligible candidate:
   - Skip videos already present as verified managed files.
   - Download to a per-video temp directory using the existing
     `downloadWithMetadata()`.
   - Upload into the watcher folder with the deterministic name
     `<videoId> - <title>.<ext>`.
   - Prune the folder to `keepFiles`, protecting the just-uploaded file.
   - Mark the video seen and append to the upload log.
9. Record the final status (`ok` / `error`) and recent errors.

Downloads use a canonical `https://www.youtube.com/watch?v=<id>` URL, so
playlist parameters (`list=`) on flat-listing entries cannot trigger the
downloader's playlist rejection.

## 5. First-Check Modes

- **Latest existing (checkbox on, default):** upload the newest currently
  listed video once, then remember every older entry. The latest video is
  uploaded even if it predates watcher creation. If that first upload fails,
  `seeded` remains false so the next check retries the first-check path rather
  than applying the creation-date cutoff to the old "latest" video.
- **Future only (checkbox off):** mark all currently listed videos (and dropped
  live/upcoming ids) as seen. Nothing is downloaded; only videos that appear
  later upload.

The option is also honored after "Reset history".

## 6. Retention and Deduplication

- Retention counts all non-folder files in the watcher folder, regardless of
  origin. Files are ordered by Drive `createdTime`; the oldest files beyond
  `keepFiles` are permanently deleted.
- A just-uploaded file is passed as `protectedFileIds`, so it is never deleted
  even if Drive reports an unexpectedly old timestamp.
- Pruning runs **after** a successful upload. An over-full folder is not pruned
  before an upload, so a quota/upload failure never causes old files to be
  deleted first. Idle checks (no new videos) still prune an over-full folder.
- `seenVideoIds` prevents re-evaluation and is capped at the newest 12,000 ids.
  Checks only consider the newest 10,000 listing entries; playlists (max 5,000
  items) fit entirely, and an old channel back-catalogue cannot resurface as
  "new" after the cap is reached.
- Uploaded file names carry the video id prefix. If the process dies after the
  Drive upload but before state is saved, the next check recognizes the file
  and marks the video seen without uploading a duplicate.

## 7. Rename and Delete Semantics

- Renaming a watcher renames its Drive folder in place (same folder id) when a
  folder already exists. If the Drive rename fails, the watcher name is not
  changed. If the folder was deleted manually (404), the stale id is cleared and
  the next check recreates it under the new name.
- Deleting a watcher removes only the watcher record. Its Drive folder and files
  are left untouched.
- Recreating a watcher with the same name adopts the existing folder. Existing
  files continue to count toward retention, and prefixed files are deduplicated.
- Reducing `keepFiles` prunes immediately after save when Drive is available;
  otherwise the update is saved with a warning and the next check enforces it.

## 8. API

All endpoints require the existing session auth.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/gdrive/watchers` | list watcher summaries |
| GET | `/api/gdrive/watchers/:id` | full record + upload log |
| POST | `/api/gdrive/watchers` | create |
| PUT | `/api/gdrive/watchers/:id` | edit (partial; may rename folder) |
| DELETE | `/api/gdrive/watchers/:id` | delete watcher only |
| POST | `/api/gdrive/watchers/:id/check` | run check now |
| POST | `/api/gdrive/watchers/:id/reset` | clear history/seed/logs, keep folder |

No vault or passphrase is involved. Drive credentials come from the existing
`settings.googleDrive` configuration.

## 9. Scheduler

`startGdriveWatcherScheduler()` is called once from `server/index.js`. It runs an
immediate tick and then a 60-second ticker. Each tick selects enabled and due
watchers and checks them sequentially. Per-watcher in-flight guards prevent a
manual check from overlapping a scheduled check. A watcher's `lastCheckAt` is
updated even on failure, so error retries respect the configured interval.

## 10. Tests

- `server/services/gdrive-auto/gdrive-auto.test.js` — naming, video-id prefix,
  newest-first selection, retention selection, protected uploads, validation.
- `server/services/gdrive-auto/drive-helpers.test.js` — mocked Drive client
  coverage for folder resolution, paginated listing, rename, and retention.
- `server/services/gdrive-auto/scheduler.test.js` — isolated store with mocked
  YouTube/Drive pipeline: first-check latest/future, newest-N backlog, existing
  Drive dedup, failed-first-check retry, date cutoff, idle pruning, and quota
  safety (old files survive a failed upload).
- Build: `npm run build:client`.
