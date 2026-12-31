# Astra operations

## Bastyon Auto quota and video order

Each watcher gives available slots to the **oldest untouched videos first**. An untouched video has appeared in a listing but has never been selected for an individual date check or download. The first accepted listing establishes the baseline. Videos already present at that point are skipped.

For example, with two slots available and ten new videos, the watcher checks only the oldest two individually. The other eight stay pending without per-video yt-dlp requests. When slots reopen, the oldest of those eight goes first, ahead of later arrivals and retries that need a new slot. Channel order follows publication timestamps when available, otherwise the channel listing. Playlist order follows the configured end where new items appear, regardless of publication date.

The quota uses a rolling window. A failed download, missing date or date check that rules out a video still uses a slot. A retry can reuse its own unexpired slot. A successful upload counts once, with its window measured from success. The watcher continues fetching the flat source listing at its normal interval.

In Preview, **Selected for this check** shows the current batch. **Deferred** includes videos waiting for quota or a retry time. The pending count can exceed the quota.

## yt-dlp release and recovery

Application installs, scheduled checks and Settings use the same checked-in [release manifest](../scripts/yt-dlp-release.json). Scheduled checks install that pinned version when it differs from the current binary. The Unix asset requires a supported Python installation. The Windows assets cover x64 and ARM64.

When advancing the pin, start from an immutable [yt-dlp release](https://github.com/yt-dlp/yt-dlp/releases). Verify the release's signed `SHA2-256SUMS` with the upstream release signing key, then match each named asset to its digest. The current pin comes from the [2026.12.12 release](https://github.com/yt-dlp/yt-dlp/releases/tag/2026.12.12). Update the version and all asset digests in one reviewed commit. Run the offline binary updater tests before promoting the application revision.

Settings shows the installed version and enables Restore when the previous executable passes its version check. For shell access, use the same `YT2GD_RUNTIME_ROOT` as the running application.

```sh
node scripts/download-yt-dlp.js --force
node scripts/download-yt-dlp.js --restore
```

If an installer was forcibly terminated, read the PID in `bin/.yt-dlp-update.lock` and check for an active installer or restore before removing the stale lock. The installed binary and any `yt-dlp.previous` or `yt-dlp.previous.exe` are the normal recovery choices. If the process died mid-activation, inspect the version of the saved `.yt-dlp-backup-*` file before replacing the installed binary. Keep its executable mode. Discard leftover candidate files after confirming the installed and backup versions.

## Installation preflight

Run a single server process with Node 24. Use PM2 fork mode with file watching disabled for browser application updates. Set the following values in the existing environment or PM2 configuration and supply secrets through the installation's normal secret store.

| Setting | Expected value |
| --- | --- |
| `NODE_ENV` | `production` |
| `PORT` | Internal listen port, defaults to `3000` |
| `SESSION_SECRET` | Stable private session secret |
| `APP_ORIGINS` | Comma-separated exact browser origins, including the scheme and any nondefault port |
| `APP_TRUST_PROXY` | Address or range of the actual TLS-terminating proxy, when used |
| `YT2GD_INSTALL_ROOT` | Absolute path to the stable checkout when overriding the default |
| `YT2GD_RUNTIME_ROOT` | Absolute runtime path when keeping data outside the checkout |
| `GDRIVE_AUTO_DATA_DIR` | Existing Drive watcher store override, when configured |
| `YT2GD_DEPLOY_USERS` | Exact operator usernames separated by commas for a multi-user installation. The single configured user has access by default. |
| `ASTRA_WORKERS_PAUSED` | `1` during migration inspection. Restart with the setting removed to enable delivery. |

Keep the configured upstream on the stable checkout. See [the PM2 update procedure](sdd/astra-sdd/deployment-operators.md) for bootstrap and recovery details. Build server and client dependencies from their respective lockfiles using `npm ci --ignore-scripts` and `npm --prefix client ci --ignore-scripts`. Build the client with `npm run build:client`. The ignored scripts keep the runtime binary separate from release staging.

## Backup and migration

1. Stop the old server after its transfers and publications have settled. Retain one private backup of the runtime `data/` directory, any legacy root `settings.json`, a separate Drive watcher store if configured, `tmp/`, `bin/`, and the private deployment journal. Save the PM2 configuration and secret references separately. The existing runtime paths matter because older drafts and paused jobs may contain absolute paths.
2. If the original installation tracks `data/transfers.json`, save its current working copy before switching releases. Restore that copy at the same runtime path after the switch.
3. Start the compatible release with `ASTRA_WORKERS_PAUSED=1`. Check login, migrated profile names, watcher baselines, staged drafts and pending jobs. Preview both watcher types. Restart while still paused and verify that counts and receipts are stable. Legacy cookie input outside the application stays at its original path. A malformed legacy file requires a replacement profile or an explicit anonymous watcher selection.
4. Reconcile held writes before enabling delivery. A Drive receipt must match the pinned folder and job properties. For Bastyon compare the saved expected transaction ID with the network receipt. If only the PeerTube upload is confirmed, record its verified media URL before resuming. An unexplained timeout or a lookup that finds nothing calls for review. Cleanup retries operate only on local artifacts.
5. Enable delivery with one worker set. Check both watcher summaries and the Settings active commit. Continue to use the same runtime paths. Retained dashboard downloads are accessible to their owner for 24 hours. An interrupted batch with an uncertain Drive outcome needs review before another transfer is started.

Browser application activation drains admitted work before capturing a private backup under `backups/<operation-id>` in the deployment directory. The completed snapshot contains `data/`, separately configured Drive data, managed temporary jobs as `tmp-jobs/`, pinned binaries as `bin/`, and legacy `settings.json` when present. The snapshot acquires the binary update lock and excludes the lock file. Keep environment settings in your separate configuration backup.

## Rollback and recovery

Use the Settings rollback action for commits with the current launcher, storage and delivery contract. Verify the active hash after you sign back in. On a failed startup the stable supervisor can restore the process that was active before the candidate was admitted. It preserves the persistent data paths. It never restores a data snapshot automatically.

For offline recovery, keep the application stopped. Copy the current runtime and journal before changing them. Review newer Drive and Bastyon receipts and ambiguous intents, then merge that evidence into any backup you restore. Restore directory modes and put `tmp-jobs/` back at `tmp/jobs/`. Restore and validate the matching release with workers paused before resuming. Local rollback cannot reverse a published post, uploaded file or recoverable Drive trash action.

Use `node scripts/recover-deployment.js status` from the stable checkout to inspect a failed operation. When the compatible release and reconciled data are ready, use `node scripts/recover-deployment.js retry-stopped` with PM2 stopped to arm a recovery retry. See [the launcher recovery procedure](sdd/astra-sdd/deployment-operators.md) for the startup sequence.

## Release rehearsal record

The Astra implementation was rehearsed locally on Node 24.18.0. The release gates passed with 159 individual tests across 32 files, a Vite production build in a disposable output directory and a clean `git diff --check`. Each file was also run independently to count individual Node tests. The GitHub workflow installs the two lockfiles separately with lifecycle scripts disabled. This rehearsal reused the installed dependencies.

| Verification | Disposable check |
| --- | --- |
| V01 and V09 | Local Git histories, isolated startup probe with production guard settings, fake supervisor activation and rollback, browser confirmation and re-login, and request boundary tests. |
| V02–V05 | Fake Drive receipts and trash, read-only previews, repeated repository migration, stale watcher work, quota and a 12,001-item listing. |
| V06–V08 | Injected upload and broadcast failures, checkpoint recovery, exact serialized text size, protected cookie leases and fake yt-dlp failover. |
| V10–V12 | Chromium rendering and controls, fixture binaries with lost downloads and replacement faults, opaque downloads, partial responses, expiry, protected files, and torrent batch resume. |
| V13 | A private snapshot before migration, two migration passes, API admission held during the drain, a snapshot with an admitted transfer's completed file, and restoration to a new fixture directory. |

The disposable startup probe ran with production request settings and networking disabled. It left the fixture runtime unchanged. Chromium exercised Settings, Dashboard, Bastyon drafts and both watcher views against synthetic local responses.

Release decision for this rehearsal is **offline gates passed**. Hosted CI on the release branch and installation-specific checks for proxy configuration, PM2 wiring and existing remote receipts are pending the operator's rollout. The rehearsal used no live service credentials and performed no live deployment, upload, publish or remote deletion.
