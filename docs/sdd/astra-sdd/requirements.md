# Astra requirements

Each numbered section is one requirement group. “Shall” denotes acceptance criteria. See [design](design.md) and [verification](verification.md) under the same number.

## R01 · Browser updates and rollback

1. Settings → System Management shall keep Update, the five most recent Git commits, the Active marker and Rollback for eligible commits. If the running commit is outside the list, show it separately. Routine updates and rollbacks shall need only the existing browser action and confirmation. The independent yt-dlp control remains available under R11.
2. The existing single-account installation shall continue working without additional setup. The server shall enforce deployment permission for update and rollback. A denied action or invalid target shall never change the installation.
3. Update shall install the latest revision of the configured upstream branch, including after a rollback. Rollback shall install the chosen eligible revision. Both shall build separately, preserve local edits and runtime data, and restart automatically through PM2 only when the candidate is ready and active work can finish safely.
4. The browser shall show progress, reject overlapping operations, recover status after refresh and distinguish an expired login from a failed deployment. Success requires the requested release to be running and healthy. A failed build shall leave the current version online. A failed activation shall restore the last working release automatically when safe and otherwise expose a recovery instruction.

## R02 · Drive file ownership

While ownership cannot be proven, the application shall neither count a file against retention nor delete, trash or adopt it. This applies to scheduled, manual, idle and edit-triggered operations. A matching filename alone shall never prove ownership. The app shall use a pinned destination ID, preserve it on rename and require an explicit choice for a missing or ambiguous folder. When a user lowers retention, the UI shall show the affected files before confirmation. Only verified excess files may move to trash. No watcher code shall permanently delete Drive files.

## R03 · Durable state

When persisted state is invalid or unreadable, the affected subsystem shall stop writes and side effects, identify the affected store without exposing contents and offer restoration instructions. An interrupted local write shall preserve a complete previous or new version. Migration shall be repeatable, preserve existing settings, encrypted account records, drafts, logs, seen IDs and paused transfers, and perform no remote writes. Multiple mutations shall not overwrite one another within the supported single process.

## R04 · Discovery and watcher lifecycle

1. On creation, a watcher shall show Awaiting baseline until a validated listing is accepted. Bastyon shall discover while locked and require unlock for delivery. New Bastyon watchers and Drive future mode shall seed existing items including filtered live IDs without delivery. Drive latest mode shall queue exactly one existing eligible item if present. The UI shall explain that future starts at baseline acceptance.
2. Missing, malformed or suspicious listings shall not advance history. A genuine empty baseline shall require explicit confirmation. A large first backlog or changed cookie catalog shall require review under D04.
3. A poll shall consider each video ID once per watcher and source revision, even with repeated playlist items, restarts or more than 2,000 entries. An unchanged source shall never replay a completed delivery merely because a log was truncated.
4. Edits shall validate the resulting type and URL together. Equivalent URLs shall preserve history. A source replacement or reset shall preview and confirm a new baseline, preserve quota and audit history, and prevent dispatch of previous pending items. Pause, deletion and edits shall invalidate work using stale configuration. Already dispatched operations shall remain accountable.
5. Preview shall report proposed actions and reasons without delivery or changes to watcher history. Manual checks shall stay distinct from preview and scheduled checks. Overlapping checks for one watcher shall return a conflict.

## R05 · Eligibility and ordering

For channel discoveries after seeding, an unknown publication day shall defer the item. A known pre-creation video shall be excluded. Playlist additions shall remain eligible regardless of publication age. When no new slots are available, the watcher shall continue flat listing discovery without starting individual lookups or downloads for additional videos. The system shall cache known dates, expose pending counts and show the next available quota slot.

Bastyon shall allocate each available slot to the oldest untouched eligible video before considering retries that need a new slot. Listing discovery alone shall leave a video untouched. The rolling quota shall limit distinct videos selected for date checks, downloads and uploads. An unsuccessful attempt shall retain its slot until expiry. A retry may reuse that slot. Excess discoveries shall wait for a later window in their original order. Preview and scheduled checks shall use the same selection rules.

Drive shall keep the newest eligible items by the stable order in D05, including after a delayed retry. A playlist watcher shall let the user choose whether new items appear at the start or end. Preview, first check, selection and retention shall agree. Failed replacements shall not trigger deletion of prior files.

## R06 · Recoverable delivery

Before remote work the system shall durably identify the job, destination and source. After a restart, a known media upload shall be reused, an ambiguous write shall require reconciliation, and a confirmed result shall never be sent again. Success shall count once toward quota before local cleanup. Manual draft retry shall honor the same job state. Concurrent posts for one account shall serialize. Temporary failures shall retry with limits, cancellation shall stop retries, and permanent failures shall expose a reason and safe next action. A locked vault shall never cause an automatic unlock or consume a retry.

## R07 · Bastyon post text

Watchers shall independently control source description, generated attribution and imported tags. Users shall be able to customize attribution text and position, inspect the rendered message, and maintain a nonempty post. Existing watchers shall retain description, footer and tag import defaults. Manual drafts shall remain editable without forced attribution. The UI shall distinguish copied links from generated attribution. Invalid templates and oversized serialized posts shall produce an actionable error without silent truncation. Retrying shall not append the footer again.

## R08 · Cookie profiles

Users shall be able to add, test, replace, reorder and remove named cookie profiles. Existing single-file configuration shall migrate automatically when valid. Users shall select an ordered subset per watcher or use the global order. Manual yt-dlp operations shall use the global order. Only an explicit expired or invalid session shall permit failover. Each authorized profile may be tried at most once per failed operation. Other failure classes shall follow D08. A working selection shall carry across stages of a job. Concurrent attempts shall have independent files. No secret values or private paths shall appear in client responses, errors or logs.

## R09 · Browser and transport protection

Production shall require a configured session secret and secure session cookies. Browser access shall be limited to configured origins. Mutating requests shall require CSRF protection including multipart uploads. Login, progress streams and normal client requests shall continue working. Requests shall omit sensitive query data from logs. yt-dlp shall verify TLS certificates for all stages.

## R10 · Safe rendering

When the dashboard, settings, previews or watcher views display external data, filenames, titles, errors and metadata shall appear as literal text. Only validated links using allowed protocols shall be clickable. UI actions and progress updates shall continue to work.

## R11 · yt-dlp updates

Installation, scheduled checks and manual updates shall share a verified installation procedure. On network, verification or executable failure the current working binary shall remain usable. Only one update may run at a time. Operators shall be able to identify and restore the previous working version.

## R12 · Temporary files

Startup and manual cleanup shall preserve active, paused, recoverable and unexpired downloads. A failed or partial browser transfer shall remain retryable. Concurrent jobs with identical filenames shall remain isolated. Expired unowned job data shall be collectible without touching unrelated files or Bastyon staging.

## R13 · Verification and operations

The repository shall expose a repeatable offline service test command and a CI client build. Each watcher shall show last success, baseline time, pending work, next retry, quota availability where applicable, and items requiring intervention. Release instructions shall include preflight, backup, migration, verification, rollback and the limits of local recovery after remote writes.
