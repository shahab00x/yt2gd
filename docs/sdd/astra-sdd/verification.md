# Astra verification plan

## Gates for every implementation task

Run from the repository root. Use the installed Node version compatible with the lockfiles. The review baseline was Node 24.18.0, six service test files and 89 passing tests. Treat that count as historical context. New coverage must run in CI.

```sh
node --test server/services/*/*.test.js
npm --prefix client run build -- --outDir "$(mktemp -d)"
git diff --check
```

Run changed test files explicitly until T03 includes all application tests in `npm test`. Avoid unscoped discovery of scratch and download scripts. After T03 run `npm test` for every task and the build for client or shared API changes. A targeted example is `node --test server/services/gdrive-auto/scheduler.test.js`. T01 and T02 can test individual Express routers or services without importing the startup module.

Use temporary directories created before module imports. Assert that resolved paths are inside the fixture root before writing. Never read production settings or use real cookies. Stub child processes, Drive, yt-dlp, media uploads, RPC and time. Count attempted writes, including hidden retries. Reopen stores from disk between simulated crash and recovery. For every rejected operation assert unchanged state and zero unintended downstream calls. Run the following cases as automated tests wherever feasible and record any manual browser checks separately.

## V01 · Browser updates and rollback

Use a disposable local Git repository with six or more commits, two distinct release directories and a fake PM2 supervisor. Never update the developer checkout or call the real process manager.

### A · Access and selection

- Verify the sole existing user can update without configuration. With multiple accounts, verify listed operators can act and other accounts cannot. Unauthenticated and unauthorized requests cause zero process invocations. Exercise D09 protections again after T06.
- List exactly five recent entries when available. Verify active status inside and outside that list. Subjects containing punctuation, pipes or markup render as text. Reject malformed IDs before Git and valid-looking unlisted, stale or incompatible IDs before any install or checkout.
- Simulate an update, rollback to an eligible older commit and update again. The last operation follows the original branch. Already-current requests do not restart. Inspect the runner for argument arrays, fixed working directories and shell disabled.

### B · Staging

- Inject fetch, dependency, client build, disk space and startup probe failures. Each leaves the original process, local edits, working assets, binary and runtime data intact. Confirm both lockfiles are used and startup probes never start timers or touch live data.
- In a disposable checkout verify transfer history survives removal from tracking and subsequent switches. Send simultaneous update and rollback requests. Only one stages a build. Capture sanitized output and verify no credential sentinels appear.

### C · Activation

- With a running watcher, transfer or publication, assert that no restart occurs until work settles. Drain timeout or failed backup resumes normal service on the old version. Confirm one worker set runs after activation.
- Simulate a failed candidate import, restart before readiness, wrong revision, readiness timeout and interrupted journal write. Verify one safe restoration, no restart loop, accurate active hash and retained state. A schema mismatch blocks an unsafe switch. An unsuccessful recovery keeps writes paused and provides instructions.

### D · Browser

- Open Settings, select Update or Rollback and confirm once. Cancel sends no request. While pending both buttons are disabled. A 202 response or the old server answering does not mark completion.
- Reopen Settings mid-build. Simulate disconnect, expired login, successful restart, restored release and polling timeout. Verify status resumes without replaying the action and the overlay cannot strand the operator. Confirm the Active marker after reload and that system status and yt-dlp controls still work.

## V02 · Drive

- **Containment.** Exercise idle, manual, successful replacement, already-present and watcher PUT paths. Under suspension no trash or permanent deletion occurs, regardless of keep count.
- **Identity.** Include a foreign PDF, a filename that looks managed, a folder, shortcut, trashed item, another watcher's file and two owned videos across two pages. At keep one only the lower-ranked owned video may be trashed. Count owned files separately. Assert zero files.delete calls in all tests.
- **Binding.** Rename preserves ID. A missing folder and a same-name replacement cannot silently redirect writes. Explicit rebind leaves the original untouched. Adoption requires exact recorded identity and confirmation. Duplicate matches and incomplete page reads block mutation.
- **Confirmation.** A keep reduction previews exact IDs. Missing, stale or replayed confirmation fails. Ownership changing after preview blocks trash. A failed replacement leaves prior files intact. A failed trash attempt preserves upload success and surfaces a warning. A later idle run retries only outstanding work.

## V03 · Persistence

Use fixtures for fresh installation, old settings, encrypted account placeholders, in-flight drafts, paused transfers, both legacy watcher shapes and partially migrated state. Run migration twice. Compare IDs, ciphertext, event counts, quota, timestamps and decisions. No remote calls. Truncated JSON, wrong shape, missing initialized file and unknown version must never become empty writable state. Inject faults before and after rename. Reopen to a complete version. Interleave two logical writers and verify both updates. Record duration and write count for a 10,000-entry baseline. Expect one batched history commit.

## V04 · Discovery

| Fixture | Required outcome |
| --- | --- |
| Same unseen ID twice in one playlist | One job and at most one delivery |
| 2,001-item playlist followed by three identical checks | No replay, including after restart |
| Vault locked during baseline A, then B appears | A seeded, B pending, B delivered once after unlock |
| Malformed root, partial listing, then valid empty array | No silent seed. Only the last can be confirmed as empty |
| Accepted 100 items, next poll 49, then confirmed shrink | No immediate upload. Accepted shrink establishes a new reference count |
| 20 versus 21 unseen IDs or a changed profile exposing additional IDs | Apply exact threshold and profile review rules before dispatch |
| Equivalent channel URL, then replacement playlist | Equivalent edit keeps history. Replacement requires confirmation and fresh statistics. Quota survives |
| Pause, edit account, reset or delete while a fake download waits | Releasing the promise starts no stale external write. A prior dispatched response remains attributed to the old job |
| Timer and manual check overlap | Exactly one acquires the run. Other receives conflict. Disabled timer skips |
| Preview, token expiry, altered patch, changed listing, second session, repeated submission | Preview has no delivery effects. Each invalid confirmation fails without changing accepted history |

## V05 · Ordering

Use untimestamped additions A, B, C and keep two. End mode retains C and B. Start mode retains A and B. First latest chooses C or A respectively. Future mode seeds all. A failed first latest remains the same job after another addition. Test reordered seen entries and timestamps disagreeing with playlist order. For channels verify known old, unknown then valid, and current dates. Older valid candidates survive exclusion of a newer ineligible one. A late low-ranked retry never evicts a newer success. Exhausted quota starts no individual requests for additional videos. Reset during the window does not replenish quota.

For Bastyon, seed A and discover B, C and D in that order with two slots. Return an unknown date for B and fail the download for C. Verify that D receives no individual request on this or the next poll within the window. Add E and expire both slots. Even though B is due for retry, the next two individual queries must be D then E. Verify that the preview matches this order.

## V06 · Recovery

Inject a crash or rejected promise at each boundary, then restart with the same fixture store.

| Boundary | Assert on recovery |
| --- | --- |
| Before funds or invalid text | No media upload |
| Upload request sent, response lost | Drive reconciles one matching job. Ambiguous PeerTube stays in review. No duplicate create |
| Saved media URL, then signing fails | Safe retry reuses URL. Total successful media uploads equals one |
| Broadcast timeout with multiple RPC nodes | One send attempt, expected ID retained, review required. No node fallback or timer resend |
| Receipt returned before success commit | Reconcile against expected ID. Unknown outcome stays held |
| Success committed before draft mirror or cleanup | One quota event and log entry. Repair mirror and cleanup only |
| Two jobs for one account plus manual draft retry | One active publisher. Linked draft cannot bypass the job lock |
| Retryable read error, cancellation, permanent failure, vault lock | Fake clock verifies five delays and cap, no retry after cancellation, no lock-related attempt charge |
| Resolution with mismatched ID or repeated confirmation | Reject mismatch and duplicate side effects. Confirmed receipt consumes one slot. Abandonment never requeues |

## V07 · Text composition

With title T, description D and rendered attribution L, assert exact output.

| Description | Origin | After | Before |
| --- | --- | --- | --- |
| on | on | `D\n\nL` | `L\n\nD` |
| on | off | D | D |
| off | on | L | L |
| off | off | T | T |

Also test blank description, empty title and message, a standalone duplicate footer, an incidental URL, CRLF, Persian text, emoji, braces in a title, unsupported tokens and missing IDs. Imported tags off keeps default tags and omits derived hashtags. Round-trip explicit false values. Serialize complete payloads of 60,000 and 60,001 UTF-8 bytes including JSON escaping. Only the first may proceed. Manual edits survive a retry. Preview and persisted output agree for identical input.

## V08 · Cookie profiles

- Migrate a valid legacy fixture twice. Verify one profile, protected permissions, no raw fallback, and no secret sentinel in serialized responses or captured logs. Reject oversized and malformed replacements without destroying the old file. Include HttpOnly records and lookalike domains.
- Run concurrent jobs with different profiles. Assert distinct paths and contents. Replace while leased, release and verify cleanup. Referenced deletion returns conflict. Test global inheritance and explicit anonymous mode.
- Simulate A expired, B successful, C unused for listing, date, metadata and download. Confirm B is preferred next. All expired tries each eligible ID once. Cancellation between attempts stops rotation. Throttling, forbidden content, TLS, network, disk and format errors do not try B. A changed catalog enters review before discovery is committed.
- Confirm direct URL and torrent adapters receive no profile. Test Settings add, reorder, replace, test and remove flows, including unverified public metadata.

## V09 · Request boundary

Check production startup without secret, secure cookie settings, session regeneration, configured Vite origin and proxy, disallowed origins, missing or stale CSRF tokens, valid multipart and login, and authenticated SSE. A rejected upload writes no file. Verify query sentinels never appear in logs. Inspect generated yt-dlp options across all stages for certificate verification.

## V10 · Rendering

Use literal text containing angle brackets, quotes, ampersands and Unicode in filenames, titles, errors and streamed events. Assert visible text with no injected DOM elements. Unsafe protocols and external download URLs remain inert. Check normal Drive links, progress, confirmation and retry buttons.

## V11 · Binary installation

Stub redirects, timeout, interrupted stream, bad digest, version mismatch, missing binary, concurrent scheduled and manual requests, and replacement failure. Unverified candidates never execute. A failed update preserves prior bytes and executable mode. A valid candidate activates once, with a recoverable backup. Ensure locks and partial files are cleaned.

## V12 · Temporary data

Use same-name downloads in two sessions. Test unauthorized access, symlinks, partial responses, client disconnect, active streaming during cleanup, paused torrent resume, failed cleanup and restart. Advance the clock across 24 hours. Only expired terminal job directories without leases are removed. Verify unknown directories and Bastyon staging are untouched.

## V13 · Release rehearsal

1. In CI install root and client lockfiles separately. Prevent the root postinstall binary download in the test install. Run the scoped suite and client build. Verify coverage includes route and helper tests outside the original glob.
2. In a disposable release, stop timers and drain jobs. Snapshot data, staging, configuration, profile files and pinned binaries with restrictive permissions. Validate restoration before migration. Verify single-process startup with delivery suspended during inspection.
3. Run migration twice. Compare counts and quota, inspect held jobs and preview both watcher types. Exercise Settings, Dashboard, Bastyon drafts and both Auto screens. Check summary fields for idle, locked, failed, mixed, pending and successful runs.
4. Simulate failed rollout. Stop new workers, preserve current receipts and reconcile any remote writes before reverting. Restore a compatible release and data snapshot offline. Verify Settings Update and Rollback remain available to operators on the restored version. Exclude unsafe legacy releases from the fallback set. A local rollback cannot undo a published post or Drive change. Never resume from a stale snapshot without reconciliation.
5. Record Node version, commands, test totals, failures, remaining manual checks and release decision in the implementation handoff. No live deployment is required.
