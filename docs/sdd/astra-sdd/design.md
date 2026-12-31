# Astra design and contracts

## Shared conventions

Keep routes thin. Put common planning and run control in `server/services/watchers/`, with destination adapters in `bastyon/` and `gdrive-auto/`. Use the existing client API object and views. Inject clock, random source, abort signal, storage root and external operations into tests. Times are Unix milliseconds unless specified. Persist stable IDs, never array positions.

`W` below stands for either `/api/bastyon/watchers` or `/api/gdrive/watchers`. Keep current CRUD, check, reset and summary response keys. Extend errors to `{error, code, details?}` with a safe string for older clients. Use 400 for invalid fields, 401 for missing authentication, 403 for denied actions, 404 for absent resources, 409 for conflicts or required confirmation and 503 for unavailable stores. Reject unknown enum values and wrong boolean types. Allowlist editable fields. Never merge client input into job state. Use the same validation on preview and save.

## D01 · Browser updates and rollback

Preserve `client/src/views/settings.js` System Management, `client/src/api.js`, existing route names and one confirmation per action. Keep PM2 as the restart mechanism. No manual checkout, build, restart or release approval step during routine use.

### A. Access and targets

- Keep `requireAuth`. Derive `canDeploy` on the server from the authenticated username and a deployment-only operator allowlist (`YT2GD_DEPLOY_USERS`, comma-separated exact usernames). If unset and exactly one configured account exists, allow that account. For multiple accounts require an explicit list, with setup guidance before upgrading. Never auto-promote the first login. Recheck permission on each operation. Apply D09 to mutations and D10 to commit subjects and errors.
- `GET /api/system/commits` retains `{success,commits}` and existing hash, shortHash, subject, date and isActive fields. Add activeHash, canDeploy and per-row canRollback and reason. Read the five latest commits from the trusted release branch, keeping the previous working release visible as a separate fallback when necessary. Use a structured delimiter safe for subjects containing pipes. Display short hashes but use full IDs on the wire.
- `POST /api/system/update-app` accepts no target. Resolve the configured upstream once from the installation's tracking branch and persist that choice outside releases. Fetch that branch and pin the resolved commit. A failed fetch leaves the current installation untouched. An already-active target returns success without restart.
- `POST /api/system/rollback-app` retains `{hash}`. Reject malformed or abbreviated IDs before invoking Git. Recompute the server list and require an exact eligible full ID. Reject stale, unknown or incompatible selections before staging. Make data compatibility and minimum safe release checks explicit in row reasons. Never accept paths, branches, remotes, commands or flags from the client. A rollback changes the active release only. The next Update still follows the configured upstream.
- Replace `runCommandChain` for application management with an injected runner using fixed executables, separate arguments, `shell:false`, bounded time and redacted output. No hard reset, in-place pull or checkout of the running tree. Keep system status, temporary files and the separate binary updater intact.

### B. Stage and activate

Use a stable launcher at the existing PM2 entry point and a private releases directory outside the live checkout. Treat the original running installation as the initial fallback. Store current, previous and pending release IDs plus operation status outside the candidate directory. Resolve only server-created release directories. The launcher must survive a failed candidate import or process exit. Document how direct Node development mode handles restart without claiming an unsupervised process will return.

1. Acquire an exclusive operation lock before fetch or staging. Concurrent requests return `409 DEPLOYMENT_BUSY`. Block racing binary updates during activation. Stage the pinned tree into a fresh directory. Run `npm ci` for both root and client lockfiles and `npm run build:client` there. Isolate postinstall from the live binary. Validate startup against disposable data with networking, background jobs and cleanup disabled. No real credentials in build output.
2. Keep data, staging, job scratch, secrets and pinned binaries outside replaceable code. Resolve the same persistent paths from each release. Exclude tracked seed files from runtime initialization. Back up existing `data/transfers.json` before removing it from the Git index and preserve the local file. Document this precaution for upgrades from the original in-place updater.
3. Before activation stop admitting new writes, pause timers and wait for active transfers, publishing, watcher runs and file operations. On drain timeout or backup failure resume the current version and report the reason. Snapshot mutable state privately. Refuse a release whose storage format or launcher contract cannot be verified. No automatic downgrade of newer data.
4. Atomically record pending activation and restart through PM2. The launcher starts only the selected release with workers held. Require readiness for the expected commit and operation ID, including readable stores and built assets, before promoting it and resuming work. On crash or readiness timeout revert once to the known-good release before accepting writes. Keep a durable attempt marker so a PM2 restart cannot loop on the failed candidate. If safe recovery is impossible, leave writes paused and display recovery guidance. Never restore a stale snapshot over newer receipts. Keep one previous working build.
5. Release the operation lock on a terminal result. Reconcile interrupted operations on boot. Persist time, actor, source and target IDs, stage and sanitized outcome. No raw process output in HTTP errors.

### C. Progress and restart

Return `202 {success:true,operationId,targetHash,state}` when accepted. This acknowledges the job. Record `preparing → building → draining → restarting → checking → succeeded` or `failed` or `restored`. Expose the active or last result through authenticated `GET /api/system/app-operation`. The UI disables both buttons while busy, keeps the restart overlay, polls every two seconds and resumes polling on returning to Settings. Treat temporary disconnects as expected during restart. On 401 prompt for login and resume status afterward. Never resubmit a POST automatically. After a bounded wait show a status retry action. Replace `pollServerRestart` checking only `/api/auth/me`. Reload once on confirmed success, show the actual active release after restoration, and release the overlay on all terminal outcomes.

## D02 · Drive identity and retention

First disable pruning at every caller including `routes/gdrive-watchers.js` PUT and the idle, already-present and post-upload paths in `gdrive-auto/scheduler.js`. Keep uploads functional and show a suspension warning. Replace the permanent deletion helper for watcher use.

- For an unbound watcher create a distinct child folder under the existing auto-upload parent. Never adopt a same-name folder automatically. Save its ID before sending media. Resolve pinned folders by ID and check folder type, parent and trash status. Preserve rename by ID. On missing, moved or inaccessible folders block writes. An explicit authenticated `POST W/:id/destination` with `{configVersion, action:"create"}` creates a new binding after confirmation. Preserve the old audit trail and leave prior files untouched. Serialize with edits and checks.
- Pass `appProperties` containing string `watcherId`, `videoId`, `jobId` and `rank` to Drive file creation. Include properties, parents and trash state in all paginated listing and detail reads. Only regular, non-trashed files in the pinned folder with matching owner and locally corroborated job identity count. Treat shortcuts, conflicting metadata and duplicate job matches as requiring review. Filename prefixes are display hints only.
- For legacy uploads, match exact logged file ID, folder and video identity. Present candidates for explicit adoption via `POST W/:id/adopt` with `{configVersion,fileIds}`. Revalidate each, reject conflicts and add properties only after approval. Persist a synthetic completed job before tagging, then reconcile on restart. Unmatched files remain unmanaged. Report their count separately.
- Plan from a complete listing using D05. On a keep reduction require D04 confirmation even with zero candidates. Recompute before save. Remove unconditional pruning on generic PUT. Before each trash action re-read ownership, folder, revision and protection status under the run lock. Use `files.update` with `trashed:true`. Never act on incomplete listings. Protect the latest successful replacement for this operation. On failure retain success, show a warning and reconcile on the next idle check. Suppress idle pruning while a replacement is unresolved. Deleting a watcher leaves its folder intact.

## D03 · Persistence and upgrade

Add a shared synchronous JSON repository. Validate the root shape and record identifiers on read. Only a genuinely absent, never-created store may initialize defaults. Record initialized stores in a local manifest so disappearance after migration is visible. Reject unsupported future versions. Write a unique sibling temporary file with restrictive permissions, flush, close, rename and sync the directory where supported. Serialize read-modify-write without awaiting between read and commit. No lock spans network I/O. On error retain the last valid copy, surface `STORE_UNAVAILABLE` and block dependent workers. Handle Express 4 async errors explicitly.

Keep existing watcher files, each with `schemaVersion:2` and `watchers[]`. Extend each watcher with these fields.

| Field | Contract |
| --- | --- |
| configVersion, sourceRevision | Positive integers initially 1. Every operator edit increments the former. Only reset or normalized source change increments the latter. |
| baselineAt, baselineStatus | Nullable timestamp and awaiting, review or ready. For legacy seeded watchers with no timestamp show “legacy baseline” rather than inventing a time. |
| seenVideoIds, jobs | Unique current-revision IDs without truncation, and durable records keyed by job ID. Deduplicate by watcher ID, sourceRevision and videoId. Keep previous outcomes for audit. |
| nextRank, playlistAddAt | Increasing integer across revisions and start or end. Defaults are start for Drive, end for Bastyon. |
| quotaEvents, lastSuccessAt | Unique successful job IDs with timestamps independent of display logs. Retain at least the maximum configurable window. Last success means a completed delivery. |
| cookieProfileIds | null inherits global order, [] is explicitly anonymous, otherwise distinct profile IDs in priority order. |

Job fields include `id, watcherId, sourceRevision, configVersion, videoId, sourceUrl, destinationId, rank, phase, attempt, nextAttemptAt, uploadDate, draftId, mediaUrl, expectedTxid, txid, fileId, profileId, errorCode, updatedAt`. Optional outputs start null. Preserve a snapshot of delivery options and rendered text when work starts. Store no credentials in snapshots. Commit discovery batches once per poll. Exclude full history and internal snapshots from summaries.

Before enabling timers, validate and back up all stores. Convert old seeded status, seen IDs, upload logs and active quota timestamps once. Union known successful IDs with seen IDs. Preserve historical errors, existing user choices and Drive initialMode. Legacy capped history cannot prove completeness. For seeded watchers at the old cap or with inconsistent history require a reviewed baseline diff before any dispatch. Preserve ambiguous legacy publishing drafts for review. Keep unchanged account ciphertext and settings fields. Mark schema completion only after validation. Restarting a partial migration must resume without duplicated events. Retain `GDRIVE_AUTO_DATA_DIR` for tests. Measure the 10k listing case before considering a database.

## D04 · Discovery, preview and stale work

Keep the two timers. Add a startup switch ASTRA_WORKERS_PAUSED=1 that prevents scheduled checks, automatic delivery and retention during migration. Reject manual delivery while this switch is set. Allow read-only inspection and previews. Share a pure planner with inputs of immutable watcher snapshot, normalized listing, cached dates, owned files, quota and time. Return a proposed baseline, decisions, pending jobs and retention plan. Apply only after checking the revision. Serialize checks per watcher across manual and scheduled callers. Use an AbortController per run. Never clear active guards until the run settles.

1. Normalize the merged type and URL using the existing YouTube rules. Preserve channel tabs and playlist IDs. Ignore tracking parameters and equivalent bare-channel versus videos URLs. Preserve the requested URL for display. Persist revisionStartedAt (initially createdAt), acceptedListingIds, acceptedProfileId and optional pendingReview with reason and proposed IDs. Keep baseline metadata separate from operator edits. A changed identity starts a new revision with fresh size statistics and cutoff time. Reset seeds without delivering existing videos even for Drive latest. Keep prior quota and completed history.
2. Require a parsed collection with an entries array. Reject failed extraction, malformed roots, a nonempty list with no recognizable items and partial results signaled by the adapter. Deduplicate by ID before ordering. Track filtered live IDs separately. Seed these IDs at baseline only. Retain future live discoveries for reevaluation after they end.
3. On the first enabled tick collect a baseline even when the vault is locked. A valid nonempty baseline seeds normally. A genuinely empty collection requires review. For established sources pause on a drop below half an accepted high-water count of at least 20, or on more than 20 newly discovered IDs in one poll. On a profile change require review if the set differs from the last accepted listing. Store a pending review separately. Never update accepted counts on rejection. Confirmation can accept the diff or reseed without delivery. An accepted shrink resets the high-water mark.
4. Batch-persist accepted IDs and pending jobs together before delivery. Pending jobs remain actionable even when their IDs are seen. Preview uses read-only listing and folder reads, no folder creation, profile health writes, signing, downloads, quota consumption or history mutation. Return unknown dates as deferred if unavailable.
5. Before each external write verify the run version, destination and enabled state. Manual Check now may explicitly run a disabled watcher, with UI confirmation, bound to that version. Pause stops scheduling and preserves resumable jobs. On source replacement cancel unsent older jobs. On destination changes hold prior jobs for review. Never silently redirect them. Delete by tombstoning until outstanding writes are reconciled. Save responses against the original job even if cancellation races the response. Only unsent, unstaged jobs may adopt ordinary option edits on the next run. Staged jobs keep their original snapshot. Never migrate a remote intent to a different job. A late success from an older revision counts toward quota but does not enter the new revision’s seen set.

**API.** Add `POST W/:id/preview` with `{action,patch?}` where action is check, edit or reset. Return `{configVersion,counts,items,affectedFiles,confirmationToken,expiresAt}`. Each item carries videoId, title, action and reason. Use a short-lived server-side token bound to session, watcher, version, normalized patch and planned IDs including trash targets. Expire after five minutes. Require it on source edits, resets, keep reductions and acceptance of held polls via the existing PUT, reset or check route. Recompute and reject a changed plan with `409 PLAN_CHANGED`. Consume once. Initial review uses the saved watcher ID. Update both views to distinguish preview, confirm, reset and run.

## D05 · Ordering and quota

Keep the existing channel creation-day comparison in server-local YYYYMMDD, using revision start for a replaced source. Drive latest baseline bypasses the cutoff. Persist known dates. Unknown dates go to retry_wait, never to excluded. Playlist mode skips lookups. Account for successful events, outstanding reservations and unexpired selections before each lookup and dispatch. Release reservations only for definitive non-success or conversion to success. An uncertain broadcast holds its slot. Expose the earliest expiring success time or a review reason when blocked indefinitely.

For Bastyon, the rolling limit also caps distinct videos selected for individual YouTube requests. Fill open slots with untouched jobs in ascending discovery rank before retries. A pending job remains untouched until selected for individual processing. Persist the selection time on the job before the request. A failed download, unknown date or pre-creation result still uses that candidate slot until expiry. Retries of the same video reuse its slot. A successful upload or broadcast reservation replaces the candidate slot without double counting. Leave excess discoveries pending for a later window. Flat source discovery continues at the configured interval.

Assign rank at discovery, before eligibility checks. Larger rank means newer. For channels use ascending timestamps if all are known, otherwise reverse the newest-first listing. For playlists use listing order for end and reverse for start regardless of video dates. Assign consecutive ranks oldest to newest, retaining original ranks on retries. Legacy managed files rank before new discoveries, ordered by logged time then ID. Reordering seen items does not change rank.

Drive compares the newest due jobs with verified managed files before requesting individual dates. Select at most keepFiles videos per check, newest first. A failed or excluding date check does not expand that batch. Defer unknown dates separately. Mark older candidates superseded only when enough higher-ranked successes exist. Recompute before a late retry. Do not upload a candidate that would immediately be trashed. Drive latest queues the selected baseline ID once and retains that exact job on failure. Subsequent additions are separate jobs. Bastyon uses ascending rank within each priority group. Skip jobs whose retry time has yet to arrive.

## D06 · Job recovery

Treat the watcher job as authoritative for watcher delivery. Link draft and job by allocating both IDs before download. A standalone manual draft owns the same delivery fields in its own store. Mirror watcher status into linked drafts after commits and repair stale mirrors at startup. Block direct re-publication or deletion of an unresolved linked draft. Route retries through the same runner. Hold one account lock across funding, signing and broadcast for manual and automated publishing.

| Stored phase | Next safe step after restart |
| --- | --- |
| pending, downloading | Recheck eligibility and limits. Reuse a verified completed file or restart isolated download. |
| staged | Confirm draft and file, unlock, account, funds and text. Retain trim, thumbnail and transcode behavior. |
| uploading | A request may have reached the destination. Look up the Drive job property. For PeerTube use authoritative evidence if available. Otherwise enter review. |
| media_ready | Reuse saved PeerTube URL. Validate final payload, recheck funds, sign using existing transaction builder. |
| broadcasting | Compare persisted signedTx.txid with authoritative evidence. Without confirmation enter review. Never sign or send again automatically. |
| succeeded | Repair status mirrors, retry cleanup only. Drive may run ownership-checked retention. |
| retry_wait | Resume the recorded safe phase at nextAttemptAt. |
| review, failed, cancelled, excluded, superseded | No automatic dispatch. Show the reason and applicable operator actions. |

Persist intent before calling any remote write and its result immediately upon return. For Drive success commit file ID directly. For Bastyon store expectedTxid before `rpc.broadcast` and require a matching result. Disable fallback-node resend for broadcast in `rpc.js` and audit nested retry loops in `media.js` and `gdrive.js`. Keep retries for reads. A timeout, disconnect, duplicate response or cancellation after dispatch is ambiguous. A negative lookup alone cannot prove absence. Do not assume an external lookup API exists. If uncertain, hold for manual reconciliation and show IDs. No raw signed transaction, private keys or cookies in logs.

For watcher jobs one synchronous mutation commits succeeded, receipt, applicable quota event, same-revision seen membership and display log, keyed by job ID. Cleanup follows. A cleanup error cannot turn success into failure. Freeze the uploaded media and destination. Allow validated text-only corrections before broadcast intent. Freeze the complete payload once broadcast intent is recorded.

For safe transient errors retry after 1, 5, 15, 60 and 240 minutes with up to 10% positive jitter, honoring longer server delays. After five retries stop as failed. Live/upcoming entries wait for the next listing. Locked, paused and quota waits do not consume attempts. Permanent validation errors require correction. Expose authenticated `GET W/:id/jobs` with cursor pagination and `POST W/:id/jobs/:jobId/retry` for definitively safe failures only. Provide `POST W/:id/jobs/:jobId/resolve` for operator-confirmed receipts or abandonment, with version, evidence reference and audit timestamp. Require matching expected ID when known. Abandonment preserves deduplication and never sends. For ambiguous PeerTube upload accept a verified media URL to resume at media_ready. Use equivalent draft actions for standalone jobs. Preserve quota reservations for ambiguous broadcasts until resolution. Prevent stale or duplicate resolutions. Use a per-job version incremented on transition. To abandon a broadcast with unknown outcome, keep its quota reservation until the rolling window expires.

## D07 · Post rendering

Add these Bastyon watcher fields to validation, storage, summaries, edit hydration and save. Defaults apply only to missing values.

```json
{
  "includeDescription": true,
  "includeOrigin": true,
  "originTemplate": "🔗 Original: {url}",
  "originPosition": "after",
  "includeVideoTags": true
}
```

Use one server formatter for watcher drafts and `POST /api/bastyon/watchers/preview-text`. Register this route before dynamic routes. Accept settings and sample metadata only, with no network fetch. Return `{message,tags,bytes,limit,warnings}`. Show the actual message in drafts. Watcher form preview uses clearly labeled sample metadata. Manual draft creation continues to copy editable text without a generated footer.

- Accept before or after. Template is plain text, up to 500 Unicode code points. Allow only {title}, {url}, {videoId}, substituted once without evaluating expressions. Reject unknown or unmatched braces. When enabled require {url} or a supported YouTube link such as `https://youtu.be/{videoId}` or `https://www.youtube.com/watch?v={videoId}`. Derive canonical HTTPS URL and ID from validated metadata. If required values are missing, surface a validation error.
- Normalize line endings and trim outer whitespace. Start with copied text only when enabled. Join nonempty parts with one blank line. Suppress an identical standalone rendered block. Preserve incidental mentions and source links. When both components are empty use the trimmed title, rejecting a completely empty message. Source off and origin on yields attribution alone.
- Merge default tags first using existing case-insensitive deduplication and 15-tag limit. Exclude all imported tags including extracted hashtags when disabled. Retain raw metadata separately from final editable fields. Render once per new draft and honor user edits on retry.
- Use the existing payload serializer for byte accounting, including JSON escaping, caption, tags, settings, images and media URL. Show an estimate until remote fields are known. Reject known overflow before uploading and enforce the exact 60,000-byte ceiling before signing. If final size fails, keep the saved media URL for a corrected text-only retry before broadcast.

## D08 · Cookie profiles

Keep global settings scoped as today. Store ordered metadata in settings and immutable versioned secret files in a private data subdirectory with directory mode 0700 and file mode 0600 on POSIX. Write a new validated version before switching the reference. Retire old versions when leases finish. On migration import the configured file as Default once, preserve the original until validation and backup, then remove obsolete application-owned copies including cookies_filtered.txt. Never delete an external input file. If invalid, hold affected operations and show repair guidance.

Under `/api/auth/cookie-profiles` provide authenticated GET list, POST multipart create (name and cookies), PUT /:id multipart replace, DELETE /:id, PUT /order with `{ids}` and POST /:id/test. Register static routes first. Test using a metadata-only YouTube listing, reporting unverified if public access alone succeeds. Return only ID, name, order, status, lastSuccessAt, cooldownUntil and sanitized error code. Validate a nonempty unique name up to 80 characters and a 5 MiB upload limit. Reject deletion of explicitly referenced profiles with 409 and watcher names. Disable new leases immediately on deletion. Keep legacy cookie routes as adapters for the default profile only. Never let an old delete clear the entire pool.

Parse Netscape records with seven tab-separated fields. Handle #HttpOnly_ before skipping comments. Match exact domains and dot-boundary subdomains of the existing allowlist. Reject malformed data, empty usable sets and filtering failures. Create a fresh private file per yt-dlp invocation and unlink in finally after process exit. Never pass raw input on error. Limit profile use to verified YouTube input hosts. Keep other yt-dlp sites working anonymously. Never attach these credentials to arbitrary direct URLs or torrents.

Implement a shared operation wrapper for listing, date, metadata and download, including manual routes. Resolve allowed IDs once per operation, preferred job profile first. Try another only for a positively classified expired or invalid session. Cool that profile for 30 minutes. Unknown failures, throttling, access restrictions, missing formats, disk errors and cancellation never rotate. Preserve error categories through monitor error handling. If all authorized profiles are unavailable, return a bounded wait or visible repair state. Anonymous execution requires an empty selection or an unconfigured installation. Revalidate permissions on every stage. Stop immediately on abort. Never restart a completed upload or a partially delivered batch during failover.

## D09 · Request boundary

Require SESSION_SECRET in production, HttpOnly, SameSite=Lax and Secure cookies, with explicit trusted proxy configuration for TLS termination. Regenerate sessions after login. Use an exact APP_ORIGINS allowlist, defaulting locally to the server and Vite development origins. Remove arbitrary credentialed origin reflection. Reject disallowed browser origins server-side. Provide a session-bound random token via `GET /api/auth/csrf` with no-store caching. Require X-CSRF-Token for unsafe methods including login and multipart, before file handling. Refresh after session changes. Use a shared request helper, retain credentialed SSE GETs, and never replay a failed mutation automatically. Log path without query and redact credentials from errors. Remove certificate bypasses in yt-dlp options.

## D10 · Rendering

Use static markup with DOM textContent for external fields and addEventListener for actions. Parse URLs with URL, allow HTTPS external links and same-origin application downloads only. Apply noopener to new windows. Audit history, SSE, file names, notices and confirm dialogs as well as new views. Keep existing visual layout.

## D11 · Updater

Use the same installer module from postinstall, daily timer and system route. Acquire an exclusive update lock shared across processes and release on every exit. Pin version and per-platform SHA-256 values in a reviewed manifest. Document how operators update trusted pins. Daily checks compare against that manifest, so arbitrary new nightlies no longer install automatically. Download to a unique sibling file with bounded HTTPS redirects and timeout. Verify digest before execution, chmod where needed, smoke-test version via argument array, preserve the working binary as a backup and atomically replace. On failure restore if necessary, remove partials and report sanitized status. Preserve direct-download functionality when no binary exists. Document stale lock recovery after checking no installer is running.

## D12 · Temporary storage

Allocate isolated random job directories with a persisted owner, state and expiry. Keep public transfer IDs separate from paths. Resolve download URLs through an authenticated owner-bound opaque ID. Validate canonical containment, reject symlinks and guard recursive manual uploads. Apply to direct downloads, torrent batches, zip files, watcher scratch and browser downloads. Keep Bastyon staging under its separate job lifecycle. Mark completed browser downloads retryable for 24 hours even on partial delivery. Sweep only expired application-owned terminal jobs without active leases. Reconcile interrupted jobs at startup before sweeping. Keep paused batches, unknown legacy files and uncertain jobs. Manual clear reports removed, protected and failed counts. Never report success for an unsuccessful cleanup.

## D13 · Operations

Expose baselineStatus, baselineAt, lastSuccessAt, pendingCount, reviewCount, nextAttemptAt, nextQuotaAt and sanitized last error in both summaries. Show unavailable values explicitly. Distinguish mixed success from a clean run. Keep full history paginated. Add an operator runbook and automated gates as defined in [verification](verification.md).
