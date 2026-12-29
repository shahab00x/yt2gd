# Astra review of yt2gd

Reviewed commit `67086ea` on 29 December 2026. This is a code review with local tests and synthetic checks. No live downloads, Drive changes, Bastyon broadcasts or deployment actions were performed. Paths below are repository-relative.

**Fix rollback and Drive retention first.** A signed-in user can control part of a shell command, and a routine watcher check can permanently delete files the watcher never uploaded. For watcher reliability, the most valuable change is to keep a durable record of each video's progress. That also makes retries, previews and cookie failover easier to reason about.

## P0 · Prevent irreversible changes

### 1. Remove shell access from web rollback

`server/routes/system.js:157–170,198–251` passes a request-supplied `hash` into a command string executed by `exec`. The route checks only that the value is present. The router requires login, but has no separate deployment permission. Both update and rollback also run `git reset --hard` before knowing whether the replacement will build. Even `data/transfers.json` is still tracked despite the ignore rule, so local transfer records can be reset.

**Decision after review** — Keep Update and Rollback in Settings. Preserve the five recent commits and PM2 restart flow. Check deployment permission, accept only a full commit ID from the server’s approved list, and call Git with an argument array and no shell. See [Astra D01](sdd/astra-sdd/design.md). Build in a separate directory using both lockfiles, drain active jobs, then switch releases. Untrack runtime state after backing it up. Test that unauthorized requests and unknown revisions start no process and that a failed build leaves the running version and data intact.

### 2. Limit Drive retention to files owned by this watcher

`server/services/gdrive-auto/helpers.js` counts every non-trashed file except folders. `server/services/gdrive.js:220–248` permanently deletes selected files. The scheduler also prunes during idle checks and looks up the destination by name even after saving its ID (`gdrive-auto/scheduler.js:292–321`). Renaming a watcher can switch folders. Unique names among configured watchers do not establish ownership of existing Drive contents.

**Confirmed locally** with a synthetic older PDF and newer video. With a keep count of one, `selectFilesToDelete` selected the PDF.

- Suspend automatic deletion until ownership is established. Pin the folder ID and treat a rename or missing folder as an explicit destination decision.
- Store watcher ID and video ID in Drive application properties at upload. Filter both counting and pruning by owner. Reconcile older files against recorded upload IDs and leave ambiguous files untouched.
- Default to moving files to trash. Preview affected files before lowering retention. Test idle polls, foreign files, renamed folders, mixed owners and missing metadata.

## P1 · Make watcher decisions predictable

### 3. Prevent repeated and accidental posts

- **Duplicate entries in one poll.** `server/services/bastyon/monitor.js:56–69,171–176` collects entries and filters against the previous seen set. A local check with two identical unseen IDs returned both. Bastyon builds its candidate list once, so both can publish if quota permits. Deduplicate by video ID in source order before sorting, quotas or retention. Test one download and one publish for a repeated playlist item.
- **History overflow.** `bastyon/watchers.js:56,460–479,534–542` keeps the last 2,000 unique IDs while `bastyon/scheduler.js` compares the entire listing. A 2,001-item playlist can lose its first ID during seeding and publish it on the next unchanged poll. Playlists bypass date filtering. Use a persistent unique key per watcher, source revision and video ID. Bound the visible log separately. Test three identical oversized polls with zero posts.
- **Changing sources silently carries over history.** Both watcher stores merge edits with `Object.assign` (`bastyon/watchers.js:350–360`, `gdrive-auto/watchers.js:314–325`). A replacement playlist can immediately publish its backlog, or a smaller source can fail the old size guard indefinitely. Compare normalized source identities, validate the merged type and URL, and offer a fresh baseline with a preview. Preserve quota usage across reseeding. Bastyon's current `resetHistory` clears the upload log used for quota and retains the historical maximum.
- **Edits during a run.** Both schedulers check enabled state on entry, then mix a previous listing with reloaded settings. An old source can reach a newly selected account. Use a configuration revision, invalidate runs on pause, reset, deletion or destination change, and check again before upload, pruning and broadcast. Show what has already completed. Keep explicit manual checks distinct from scheduled runs.

### 4. Separate discovery from delivery

`server/services/bastyon/scheduler.js:155–260` skips even the initial listing while the vault is locked. The first successful poll seeds everything it finds. Videos added between creation and unlock can therefore disappear from consideration. Both schedulers can also accept a malformed first listing as empty because `bastyon/monitor.js:56–58` maps a missing entries array to an empty list. A subsequent valid playlist can then look entirely new.

Capture a validated baseline promptly, independently of signing. Show **Awaiting baseline** until it succeeds and display the baseline time and count. Reject malformed listings, distinguish valid empty sources, and request confirmation for an unexpected first backlog. Allow a deliberate baseline replacement after a real playlist shrink. Offer a dry run showing would-publish, filtered, deferred and already-delivered items with reasons.

Both schedulers accept unknown channel dates after lookup failure. Bastyon also performs all date lookups before checking quota. Defer uncertain dates for future-only channels, cache successful lookups, and stop expensive work when quota is exhausted. Keep playlist additions independent of original upload age. Test a locked vault, missing date, malformed first response and exhausted quota.

### 5. Recover interrupted publishing without duplicating work

`server/services/bastyon/publisher.js:150–194` uploads media before checking funds, keeps the PeerTube URL in a local variable, then cleans up files before recording success. The scheduler separately logs the upload and marks the ID seen. A failure after media upload can cause another upload on retry. A crash after broadcast can leave a published item eligible again. Download failures are retried every poll, while post-download failures are marked seen for manual draft retry.

1. Persist the watcher, video, account and draft association before starting. Check account readiness and validate the proposed message before expensive work.
2. Save the remote media URL immediately, then persist the transaction identifier when available and the broadcast state. Reconcile uncertain outcomes before retrying. Require review when confirmation is unavailable.
3. Commit success, quota usage and deduplication together before cleanup. Retry cleanup independently. Route manual retries through the same record.
4. Use bounded backoff with jitter and a next-attempt time. Distinguish live, transient, authentication and permanent failures. Expose stuck jobs, last success, pending count and next quota slot.

Start with an isolated Bastyon scheduler test harness like `server/services/gdrive-auto/scheduler.test.js`. Inject failure after upload, after broadcast and before cleanup. Verify that retries reuse media and never blindly rebroadcast.

### 6. Define what “newest” means on Drive

`server/services/gdrive-auto/helpers.js` preserves input order when timestamps are missing. The scheduler picks the first entries and marks excess backlog seen before checking eligibility (`scheduler.js:207–244,261–285`). For a playlist with new items appended A, B, C and a keep count of two, A and B win and C is discarded. Separately, retention uses Drive creation time, so an older video retried later can displace a newer one.

Offer playlist order settings for additions at the start or end. Show the selected items in preview, including the first-check choice. Decide whether retention follows discovery, publication or upload time and use that rule consistently. Apply eligibility before permanently discarding backlog. Test missing timestamps, an ineligible first item and a late retry.

## Requested publishing improvements

### Independent description and origin controls

Today `server/services/bastyon/scheduler.js` always calls `appendOriginalLink` with the full description. Manual drafts in `server/routes/bastyon.js:190–215` copy the description directly. `publisher.js:166–174` falls back to the title, and `payload.js` requires a nonempty message. A checkbox alone would leave surprising output.

Add per-watcher **Include source description** and **Include origin link** switches, plus a plain-text template and placement selector. Preserve both switches on for existing watchers and keep manual drafts editable. Use a shared formatter and show the exact final message before saving.

| Description | Link | Proposed message |
| --- | --- | --- |
| On | On | Description plus formatted attribution |
| On | Off | Description, falling back to title if empty |
| Off | On | Formatted attribution only |
| Off | Off | Title only, with the fallback shown in preview |

Default to `🔗 Original: {url}`. Also support `منبع اصلی ویدیو: {url}` and `{title} — https://youtu.be/{videoId}` for YouTube. Require a usable URL or supported ID pattern, reject unknown placeholders and keep the media URL separate. Suppress a duplicate standalone attribution without mistaking an incidental URL mention for the custom footer. Turning off the link should only suppress generated attribution. Explain that copied descriptions may already contain links.

Keep source metadata separate from rendered text so retries never append another footer. Validate the serialized UTF-8 payload against the existing 60,000-byte cap, reserving space for attribution and other fields. Test multiline Persian text, emoji, empty descriptions and all four switch combinations. Offer separate control over imported tags since `downloader.js:989–1004` also extracts hashtags from descriptions.

### Cookie profiles with bounded failover

`server/routes/auth.js:14–21,110–138` overwrites one file and deletion only clears its reference. `server/services/downloader.js:59–83` rewrites a shared filtered file and falls back to the raw file on failure. Listing, date lookup, manual transfers, drafts and both schedulers resolve credentials separately. Concurrent operations can overwrite one another's working copy.

- Migrate the existing file into a named default profile. Allow an ordered list of authorized profiles per source, with health, last success, cooldown, test, replace and delete controls. Never show cookie values.
- Use one resolver for all yt-dlp stages. Validate size and Netscape format, parse HttpOnly records correctly, match exact domains or subdomains, and create a private per-attempt copy. Fail closed on filtering errors. Remove temporary copies in cleanup and delete retired credentials once unused.
- Keep the successful profile for the job. On an expired or invalid session, try each allowed alternative at most once. Respect throttling and access restrictions. Back off for network errors and avoid switching for missing formats, disk errors, private content or publishing failures.
- Different profiles may see different catalogs. Compare the new listing with the previous baseline before accepting a large change. Test concurrent jobs, expired primary, all profiles unavailable, cancellation and a switch that exposes older videos.

## Other improvements worth scheduling

| Priority | Evidence and impact | Recommended change |
| --- | --- | --- |
| High | `server/index.js:25–40` reflects origins with credentials, embeds a session secret and disables secure cookies. `bastyon/monitor.js` and `downloader.js` disable certificate checks. | Restrict browser origins, protect state changes against CSRF, load a deployment secret, configure secure production cookies and restore TLS verification. Keep sensitive query strings out of request logs. |
| High | `client/src/views/dashboard.js:559–631` inserts filenames, links and error messages into HTML. External text can be interpreted as markup. | Render text with `textContent`, validate link schemes and test markup-like filenames and errors as literal text. |
| High | `bastyon/watchers.js:76–91`, `bastyon/drafts.js:26–40` and `settings.js` write JSON directly and return empty or default state on read failures. A later save can overwrite recoverable data. | Use temporary files and atomic replacement as in the Drive watcher store. Preserve invalid files, block writes on parse failure and test backup restoration. Consider SQLite transactions for the delivery records. |
| High | `server/index.js` schedules forced nightly-binary updates every 24 hours. `scripts/download-yt-dlp.js` opens the active binary for writing before checking the response and removes it on failure. | Download to a separate file, verify the release and run a version check before atomic replacement. Serialize manual and scheduled updates and retain a working fallback. |
| Medium | `server/routes/system.js` clears all temporary files on demand. Startup does the same. `server/routes/transfer.js:340–369` deletes a browser download even when delivery fails. | Give jobs dedicated directories, protect active jobs and expire abandoned files after a grace period. Keep interrupted downloads available for retry. |
| Medium | The two schedulers duplicate polling, date checks and retry handling. Root `package.json` has no test script. | Share discovery and job state transitions while keeping destination policies explicit. Add a test script and CI covering service tests, client build and the failure cases above. |

## Verification

On Node 24.18.0, all six test files passed with `node --test server/services/*/*.test.js`. A second run with `--test-isolation=none` reported **89 passing tests**. The Vite production build passed using a temporary output directory. The two local helper checks covered duplicate IDs and foreign-file selection. Other findings follow from the code paths cited above. Live service behavior and crash recovery remain unverified.
