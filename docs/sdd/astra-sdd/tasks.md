# Astra task queue

Use [README](README.md) for the session prompt. The number in parentheses maps to R, D and V in [requirements](requirements.md), [design](design.md) and [verification](verification.md). Read those sections before editing. Paths below omit `server/` unless otherwise stated. New test files should sit beside the code they cover. Check a box only after the stated outcome and applicable verification gates pass. Record deferred cross-task cases in the handoff. Work in order unless selecting an independent ready task.

## Containment

- [x] **T01 (01) Keep browser Update and Rollback and harden both operations.** No prerequisites. Preserve the Settings workflow and PM2 restart. Complete the four checkpoints below in order, one per coding session if needed. Keep the current UI wired until the replacement is ready. Run V01 on disposable fixtures. Repeat integration checks after T04, T06, T10, T19 and T22b in T23.

- [x] **T02 (02) Suspend unsafe retention.** No prerequisites. Find every caller of `pruneDriveFolder` and `deleteDriveFile`, including edit and idle paths. Block watcher deletion operations centrally, disable misleading UI claims and add mixed-folder tests. Keep Drive uploads working. V02 containment passes with zero remote deletions. Leave retention suspended through T14.

### T01 checkpoints

- [x] **A · Permissions and target selection.** Read D01 A. In `routes/system.js` and a new `services/deployment/` module, implement the operator check, five-commit model, upstream tracking, selection validator and shell-free runner. Test V01 A without real deployment. Preserve endpoint names and the Settings card.
- [x] **B · Isolated build.** Read D01 B steps 1–2. Implement locking, staged installs, asset build, isolated startup probe and persistent path resolution. Document safe transfer-file untracking and the upgrade path. Test V01 B including a dirty checkout.
- [x] **C · Restart and recovery.** Read D01 B steps 3–5 and D01 C. Wire `index.js`, the stable launcher, operation journal, drain checks and system routes. Remove the old application command chain. Provide a process-independent recovery path. Rehearse V01 C with fake PM2 and a failing candidate. Keep later worker adapters injectable.
- [x] **D · Browser integration.** Read D01 C. Update `../client/src/api.js` and `../client/src/views/settings.js`. Keep one confirmation, commit selection and restart overlay. Display safe progress, recovery, re-login and timeout states. Verify V01 D and document operator configuration. Mark T01 complete only after all four groups pass.

## Foundations

- [x] **T03 (13) Establish offline gates.** After T01–02. Add a root test script and CI job, an isolated application factory without timers or startup cleanup for HTTP tests, and reusable fake clock and temporary data helpers. Preserve normal startup. Run V13.
- [x] **T04 (03) Add the JSON repository.** After T03. Implement atomic replacement, manifest, validation, backup and injected write failures in `services/`. Convert `settings.js`, `store.js`, Bastyon accounts and drafts. Check existing import-time migration and CLI writers. Verify V03 invalid state and interrupted writes.
- [x] **T05 (03,04) Migrate watcher stores.** After T04. Convert both `watchers.js` stores. Add versioned defaults, batch mutation, unique job lookup and historical quota import. Remove truncation of authoritative IDs. Update tests that depend on history caps. Verify V03 migration and V04 large history without starting workers.
- [x] **T06 (09) Protect requests.** After T03. Change `index.js`, `routes/auth.js`, client API helper including multipart, `services/downloader.js` and `bastyon/monitor.js`. Add production configuration instructions. Pass V09 including token renewal and SSE.
- [x] **T07 (10) Render external text safely.** After T03. Start in `../client/src/views/dashboard.js`. Add shared DOM and safe-link helpers, cover history, progress and settings. Apply to existing views and reuse for later screens. Pass V10.

## Watcher engine

- [x] **T08 (04) Normalize listings and calculate decisions.** After T05. Split parsing in `bastyon/monitor.js` from the pure planner. Implement collection validation, deduplication, live seeding, thresholds and normalized identity. Add fixtures for V04. No delivery in this task.
- [x] **T09 (05) Implement ordering and quota.** After T08. Add rank allocation, date cache, pending classification, quota reservation and Drive selection in shared planner and `gdrive-auto/helpers.js`. Cover V05 including the late retry. Keep I/O outside pure functions.
- [x] **T10 (04,05) Connect scheduling.** After T09. Implement the startup pause switch. Update both schedulers to persist decisions before delivery, separate vault checks from discovery and share run guards. Route both manual and timer paths through the same checks. Expose injected account and vault dependencies for Bastyon tests. Verify V04 locked and stale runs plus V05 lookup counts.
- [x] **T11 (04) Add preview and revision APIs.** After T10. Change both watcher routes and stores. Implement plan tokens, merged edit validation, reset, pause, deletion and held listing confirmation. Verify V04 conflicts and no preview side effects. Route retention preview through an injectable read-only adapter for T15.
- [x] **T12 (04,05,13) Add watcher controls.** After T07 and T11. Update `../client/src/api.js` and both `*-auto.js` views. Add direction, preview, confirmation, statuses and counts. Update reset copy, preserve initial mode and distinguish disabled manual checks. Cover V04, V05 and summary portions of V13.

## Drive

- [x] **T13 (02) Pin destinations and mark uploads.** After T11. Change `services/gdrive.js`, Drive scheduler and routes. Add folder verification, explicit replacement binding, file properties, complete pagination and reconciliation by job ID. Inspect retry wrappers on creates. Verify V02 identity and V06 ambiguous Drive responses.
- [x] **T14 (02,05) Plan ownership and adoption.** After T13. Implement managed-file classification, legacy adoption, protected ranks, trash previews and warning counts. Wire the read-only adapter from T11. Add confirmation controls to Drive Auto. Verify V02 and V05 planning with destructive calls still disabled.
- [x] **T15 (02,05,06) Restore guarded retention.** After T12 and T14. Replace suspension with one verified trash-only service. Wire all callers, recheck before every mutation and handle partial failures. Verify every V02 case and V05 late retries. Remove suspension warning only after tests pass.

## Bastyon

- [x] **T16 (07) Implement post composition.** After T05. Add pure formatter, watcher fields, draft metadata, tag handling and serializer checks in `services/bastyon/`. Retain existing edited drafts. Test all V07 combinations and exact byte boundary.
- [x] **T17 (07,10) Expose post options.** After T12 and T16. Add preview-text route and API client, form defaults, edit hydration, live preview and draft integration. Ignore out-of-order preview responses. Verify V07 via create, edit and retry, and V10 on preview text.
- [x] **T18 (06) Persist publication checkpoints.** After T10 and T16. Change `bastyon/publisher.js`, `media.js`, `rpc.js`, `drafts.js` and scheduler. Introduce a shared runner, account lock, preflight and checkpoint boundaries. Preserve manual publish progress and transcode tests. Verify V06 injected failures and exact remote call counts.
- [x] **T19 (06,13) Add reconciliation and retry controls.** After T15, T17 and T18. Implement startup repair before timers, bounded retries, job list and resolution routes, linked draft protections and operator actions in both watcher views and manual drafts. Verify V06 restart and resolution cases, including cleanup-only retries.

## Credentials and maintenance

- [x] **T20 (08) Store cookie profiles.** After T04 and T06. Replace single-file multer writes in `routes/auth.js` with validated profile storage, CRUD, test and legacy adapters. Implement lease cleanup and migration. Verify V08 storage and redaction.
- [x] **T21 (08,04) Integrate failover.** After T12, T19 and T20. Replace `filterCookies` call sites in transfer, draft, monitor and both schedulers with one resolver. Add settings management, per-watcher order and health display. Test V08 at every stage and V04 profile changes.
- [x] **T22a (11) Protect binary updates.** After T03. Change `../scripts/download-yt-dlp.js`, startup timer and system route. Add trusted version manifest, process lock and rollback procedure. Verify V11 with a fake executable and local fixtures. Keep production pins independently verifiable.
- [x] **T22b (12) Isolate temporary data.** After T19 and T21. Replace blanket cleanup and shared paths in `index.js`, `routes/system.js`, `routes/transfer.js`, downloader and Drive scheduler. Update dashboard cleanup results and download URLs. Verify V12 including batch resume.
- [x] **T23 (01–13) Release rehearsal.** After all earlier tasks. Connect the deployment drain and persistent paths to all final job, storage and updater adapters. Repeat V01 with D09 request guards, D10 rendering and the full worker lifecycle. Run every verification group, review UI wording and API compatibility, and finish the operator guide with exact configuration, backup and recovery steps. Rehearse migration twice and rollback with disposable copies. Record results and remaining manual checks. Do not deploy as part of this task.

## Checkpoints for larger tasks

For a shorter coding session, stop after one numbered checkpoint below and record the next checkpoint. Keep the task unchecked until all of its checkpoints pass. Use these boundaries even when completing the task in one session.

| Task | 1 | 2 | 3 |
| --- | --- | --- | --- |
| T04 | Repository fault tests | Settings and transfer adapters | Draft and account adapters |
| T10 | Run registry and startup switch | Bastyon discovery with fake vault | Drive discovery and compatibility |
| T18 | Persist intents and account lock | Disable hidden write retries | Restart tests and manual draft integration |
| T19 | Recovery and retry clock | Job list and resolution endpoints | Operator views and startup rehearsal |
| T21 | Profile selector and error classifier | All yt-dlp adapters and catalog guard | Settings and watcher UI |
| T22b | Ownership manifest and leases | Transfer and cleanup routes | Browser retry and torrent resume tests |

## Handoff format

Record the task ID, code and tests changed, exact commands and results, known limits, and next ready task. If a dependency is incomplete, leave the dependent task unchecked. Never mark a simulated remote test as a live integration result.

### T01 handoff

- Verified A–D on Node 24.18.0. Local implementation commit `5adfbcf`.
- Changed the Settings deployment workflow, system routes, deployment services, stable PM2 launcher, runtime paths and recovery CLI. Added [operator instructions](deployment-operators.md) and 17 deployment tests in `server/services/deployment/deployment.test.js`.
- `node --test --test-isolation=none server/services/deployment/deployment.test.js` passed all 17 cases. `node --test server/services/*/*.test.js` passed all seven test files. Separately running each file with `--test-isolation=none` confirmed the case totals. `npm --prefix client run build -- --outDir "$(mktemp -d)"` and `git diff --check` passed.
- The isolated application startup probe passed with temporary data. Chromium passed a separate rehearsal against a fake loopback API, including confirmation, refresh, interrupted polling, re-login, the active marker and restoration. Runtime transfer history was untracked after a byte-for-byte private backup. The local file remains in place.
- PM2 behavior was rehearsed with a fake supervisor and disposable releases. Repeat V01 during T23 after T04, T06, T10, T19 and T22b. No live PM2 or production credentials were used.
- Next ready task is **T02**. It has no prerequisites.

### T02 handoff

- Local commit `5dd4e73` removed watcher pruning and permanent deletion operations, preserved uploads and updated the Drive Auto suspension notice.
- All 15 focused Drive checks, the seven-file service gate, the temporary client build and `git diff --check` passed. Watcher PUT, idle checks, existing file matches and successful and failed uploads used fake data.
- Ownership, binding and confirmation remain scheduled for T13–T15. T03 is ready.

### T03 handoff

- Local commit `7da8d07` added `npm test`, the CI job, an app factory with no startup side effects and a reusable in-memory HTTP transport, temp fixture and clock.
- The focused app test, all eight discovered test files, the temporary client build and `git diff --check` passed on Node 24.18.0. CI is configured to install both lockfiles without install scripts. The full release rehearsal remains with T23.
- T04 is ready. T06, T07 and T22a also have their prerequisites.

### T04 handoff

- Local commit `1678678` added the atomic repository, manifest, private backups, fail-closed routes and stores, and [storage recovery instructions](storage-recovery.md).
- The three focused repository cases, `npm test` and `git diff --check` passed. Fixtures covered interrupted writes, missing initialized files, invalid stores, encrypted account records and paused transfers.

### T05 handoff

- Local commit `e1e196d` migrated both watcher stores to schema 2, preserved quota and audit history, and held capped legacy baselines for review. The deployment storage contract increased to prevent older code from reopening schema 2 as a writable legacy store.
- The focused migration and scheduler cases, `npm test` and `git diff --check` passed. A 10,001-ID fixture committed as a single batched update in about 4 ms. The 12,001-item Drive listing survived an identical poll without replay.
- T06 is next in queue order.

### T06 handoff

- Local commit `ea587c9` added [production browser configuration](request-security.md), an origin allowlist, regenerated sessions, shared CSRF handling and certificate-verified yt-dlp execution.
- Focused request, client and fake executable tests passed. `npm test`, the temporary client build and `git diff --check` passed. Tests covered session cookies behind a trusted proxy, rejected multipart with no file write, authenticated SSE, token refresh without replay and all four yt-dlp command paths.

### T07 handoff

- Local commit `0975dc6` introduced shared DOM/link helpers and removed external HTML interpolation in the Dashboard and Bastyon and Drive views.
- The focused test, `npm test`, the temporary client build and `git diff --check` passed. A separate Chromium rehearsal with a fake loopback API verified literal filenames, history, streamed progress, watcher data, account names, draft status and commit text. Drive links, upload controls and batch resume worked.
- T08 is next in queue order.

### T08 handoff

- Local commit `3d68f89` split listing parsing from pure discovery decisions and persisted normalized source identity separately from the requested URL.
- Five focused discovery and migration cases, the 15-file `npm test` gate and `git diff --check` passed. Coverage included malformed, empty and partial collections, live transitions, duplicate IDs, 2,001 seen items, 20/21 additions, profile diffs, shrink confirmation and normalized edits.
- T09 is ready. Scheduler integration and confirmation routes remain assigned to T10 and T11.

### T09 handoff

- Local commit `79b5488` added stable rank allocation, channel date classification, quota reservation accounting and ownership-aware Drive rank selection.
- The four focused ordering cases, the 16-file `npm test` gate and `git diff --check` passed. The scheduler integration belongs to T10.

### T10 handoff

- Local commit `058aef3` connected both schedulers to durable discovery, admission guards, the worker pause switch and version-bound dispatch. Older release contracts are blocked from opening these delivery intents.
- Focused scheduling and Drive fixtures and the 17-file `npm test` gate passed. Cases covered locked discovery, duplicate IDs, overlapping runs, quota expiry, edits before dispatch, and a receipt arriving after reset. `git diff --check` passed.
- T11 is next. Permanent recovery and operator retry actions remain scheduled for T18–T19.

### T11 handoff

- Local commit `3ebdff2` added read-only watcher previews, version-bound edits, fresh baseline confirmation, and a read-only Drive retention adapter while retention stays suspended.
- The focused API case and the 18-file `npm test` gate passed. Coverage included cross-session tokens, expiration, changed plans, replay, exact file IDs and no delivery during preview.

### T12 handoff

- Local commit `0db1a8f` exposed preview, confirmation, playlist direction, and watcher state. The focused controls cases, the 19-file gate, the client build and `git diff --check` passed.
- A Chromium rehearsal using a fake loopback API verified preview cancellation, exact file text, disabled manual confirmation, direction editing and preserved future-only mode. T13 is next.

### T13 handoff

- Local commit `312baeb` pins Drive destinations, verifies folder identity, tags watcher creates, and reconciles a lost response against a unique complete Drive listing. Unknown outcomes remain held. A previous folder stays in the audit history after explicit replacement.
- The focused Drive cases and the 20-file `npm test` gate passed with fake Drive clients. Tests covered pagination, moved and missing folders, stale replacement approval, exact property matching and one create on a disconnect. Retention remains suspended.
- T14 is ready.

### T14 handoff

- Local commit `7471f00` classified managed, unmanaged, conflicting and adoptable files. It added read-only keep previews and explicit property-only legacy adoption with a durable intent and identity rechecks.
- The two focused ownership/adoption cases, the 21-file `npm test` gate, the temporary client build and `git diff --check` passed. The mixed fixture included shortcuts, trash, a PDF, lookalike names and other owners. No retention mutation was available.
- T15 is ready.

### T15 handoff

- Commit `6bbb75e`. Focused retention and Drive helper tests, all 23 offline test files, a temporary client build and the diff check passed.
- T16 is ready.

### T16 handoff

- Commit `efd2998`. The formatter, scheduler and payload tests passed, along with all 24 offline test files, a temporary client build and the diff check.
- T17 is ready. Saving a known media URL across a final size failure is part of T18.

### T17 handoff

- Commit `ec1e8ca`. The route create, edit and retry test, all 25 offline test files, the client build and the diff check passed. A fake Chromium API verified literal text, edit hydration and delayed response rejection.
- T18 is ready.

### T18 handoff

- Commit `a20ff25`. The publisher, actual upload and RPC adapters, and watcher checkpoints passed isolated fault-injection tests. All 26 offline test files, the client build and the diff check passed.
- T19 is ready. Startup repair, timed retries and operator resolution follow there.

### T19 handoff

- Commit `32cbd77`. Startup repair, receipt checks, bounded retries, abandonment and cleanup passed using disposable stores and fake services. All 27 offline test files, the client build and diff check passed.
- T20 and T22a are ready.

### T20 handoff

- Commit `3dd5173`. Fake migration, protected file modes, lease replacement, list redaction, oversized and malformed uploads, reordering, profile testing and referenced deletion passed. All 28 offline test files and the diff check passed.
- T21 and T22a are ready.

### T21 handoff

- Commit `0f6fa68`. Fake yt-dlp invocations covered catalog, date, metadata and dashboard failover. Isolated classification, all 29 offline test files, diff check and client build passed. Chromium exercised Settings add, replace, reorder, test and remove.
- T22a and T22b are ready.

### T22a handoff

- Commit `c386a69`. Fake binaries and transport verified rejection before execution, interruption, redirects, local replacement, concurrency and rollback. All 30 offline test files, client build and diff check passed. The production manifest uses release-published SHA-256 values.
- T22b is ready.

### T22b handoff

- Commit `c56540b`. The temporary storage and Drive tests, all 31 offline test files, diff check and client build passed. Chromium verified opaque download links, partial cleanup counts and saved batch resume IDs.
- T23 is ready. The active startup implementation is in `server/app.js`, so the stable launcher in `server/index.js` did not need an edit.

### T23 handoff

- Commit `e5efca4`. The production-configured offline probe, two migration passes, drain and backup restoration, all 159 tests in 32 files, the client build, Chromium rendering and update/rollback controls, and the diff check passed on Node 24.18.0.
- See [Astra operations](../../astra-operations.md) for verification by group and remaining rollout checks. No Astra tasks remain open.
