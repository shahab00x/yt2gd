# Astra implementation guide

This package translates [the review](../../astra-review.md) of commit `67086ea` into work for yt2gd. All tasks start open. The review describes the starting point. The requirements below define the proposed behavior. No application changes are included here.

## Start a GPT 6.2 Sol Medium session

Paste this into a new coding session. Replace T01 with a specific task or use the first ready task.

> Read docs/sdd/astra-sdd/README.md and tasks.md. Implement the first open checkpoint of T01 only, including its tests. For a task without checkpoints, complete that task. Check prerequisite boxes against the actual code. Read the referenced requirement, design section and verification cases, then inspect the listed files and their callers. Preserve unrelated work. Write a regression test first, implement the smallest complete change and run the focused tests plus the applicable gates. Use temporary data and fake services. Do not touch real credentials, publish, deploy or delete remote files. Mark only the verified checkpoint complete. Check the parent task once all its work passes. Report changed files, test results, any deviation and the next ready task. Leave incomplete tasks unchecked with a short blocker note.

1. [Requirements](requirements.md) defines user-visible behavior and acceptance rules.
2. [Design](design.md) fixes data, API, migration and failure contracts. Section numbers match requirement numbers.
3. [Tasks](tasks.md) gives the execution order, dependencies and file boundaries.
4. [Verification](verification.md) defines reproducible cases and release gates. Case numbers match requirements.

For a small context window, read only the matching numbered sections and the shared conventions. Each checkbox in the task list is a separate handoff. Keep changes to the same store or scheduler sequential. If the checkout has moved, follow the named behavior and symbols. Document any contract change in all affected sections before relying on it. Do not infer completion from a passing pre-existing suite.

## Scope and defaults

- Preserve Express, ES modules, vanilla Vite, node:test, existing account encryption and system ffmpeg. Target a single Node server process, as assumed by the existing schedulers. Multi-worker coordination and cross-watcher deduplication are outside this revision.
- **Keep Settings → System Management.** Update, the five recent commits, Rollback and automatic PM2 restart are required by [the original requirements, section 5](../../../requirements.md) and confirmed by the owner. Preserve the browser workflow throughout T01.
- Proposed decisions where the review offered alternatives include recoverable Drive trash, single-writer JSON with atomic updates, explicit playlist direction, and conservative handling of unknown remote outcomes. A future database migration can retain the same repository contracts.
- Keep existing manual transfer, torrent, manual draft, quota and normalization behavior except where a numbered requirement explicitly changes it. Earlier SDDs remain useful for those paths. Astra supersedes prior permanent retention deletion, history truncation and retry rules.
- T01 and T02 can proceed independently. Ship the complete, tested update path as one change. T01 has separate checkpoints for shorter sessions. Keep automatic pruning suspended until T15 passes. Deploy the remaining interdependent watcher and UI changes together after T23. Never run old and new schedulers concurrently against the same data.
