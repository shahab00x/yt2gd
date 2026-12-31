import { trackWork } from '../services/deployment/drain.js';
import { WatcherRunError } from '../services/watchers/runner.js';
import {
  checkJobVersion, jobSummary, resolution, retryJob,
} from '../services/watchers/recovery.js';
import { addSeenIds, completeWatcherJob, transitionJob } from '../services/watchers/repository.js';
import { lookupDriveReceipt, mirrorDraft, repairWatcherCleanup } from '../services/watchers/repair.js';

export function registerWatcherJobRoutes(router, { store, kind, lock, toError, driveOperations }) {
  router.get('/:id/jobs', (req, res) => {
    const watcher = store.getWatcher(req.params.id);
    if (!watcher) return res.status(404).json({ error: 'Watcher not found.' });
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
    const jobs = Object.values(watcher.jobs).sort((a, b) =>
      b.sourceRevision - a.sourceRevision || b.rank - a.rank || a.id.localeCompare(b.id));
    const index = req.query.cursor ? jobs.findIndex(job => job.id === req.query.cursor) : -1;
    if (req.query.cursor && index < 0) return res.status(400).json({ error: 'Invalid job cursor.' });
    const page = jobs.slice(index + 1, index + 1 + limit);
    res.json({ jobs: page.map(jobSummary), nextCursor: jobs.length > index + 1 + limit ? page.at(-1).id : null });
  });

  for (const action of ['retry', 'resolve']) {
    router.post(`/:id/jobs/:jobId/${action}`, trackWork(async (req, res) => {
      const { id, jobId } = req.params;
      try {
        await lock(id, async () => {
          const watcher = store.getWatcher(id);
          const job = watcher?.jobs[jobId];
          const input = req.body || {};
          checkJobVersion(job, input);
          let next;
          if (action === 'retry' && job.phase === 'succeeded' && job.cleanupPending) {
            next = repairWatcherCleanup(store, id, job);
          } else {
            const patch = action === 'retry' ? retryJob(job) : resolution(job, input, kind);
            if (patch.phase !== 'succeeded' && patch.phase !== 'cancelled' &&
                (job.sourceRevision !== watcher.sourceRevision ||
                  job.destinationId !== (kind === 'bastyon' ? watcher.accountId : watcher.driveFolderId || null))) {
              throw new WatcherRunError('DESTINATION_CHANGED', 'This job belongs to a previous source or destination.');
            }
            let evidence;
            if (kind === 'drive' && patch.phase === 'succeeded') {
              evidence = await lookupDriveReceipt(watcher, job, driveOperations?.(req));
              if (evidence.status !== 'matched' || evidence.file.id !== patch.fileId) {
                throw new WatcherRunError('RECEIPT_MISMATCH', 'Drive did not confirm this job and file in its pinned folder.');
              }
            }
            next = store.mutateWatcher(id, current => {
              const saved = current.jobs[jobId];
              checkJobVersion(saved, input);
              if (patch.phase === 'succeeded') {
                completeWatcherJob(current, saved, {
                  draftId: job.draftId, videoId: job.videoId, title: job.title, at: patch.resolution.at,
                  ...(patch.txid ? { txid: patch.txid } : { fileId: patch.fileId, fileName: evidence.file.name }),
                });
                Object.assign(saved, { resolution: patch.resolution, cleanupPending: true });
              } else {
                transitionJob(saved, patch);
                if (saved.phase === 'cancelled' && saved.sourceRevision === current.sourceRevision) {
                  addSeenIds(current, [saved.videoId]);
                }
                if (saved.nextAttemptAt === null && saved.phase !== 'cancelled') current.lastCheckAt = 0;
              }
            }).jobs[jobId];
            if (next.phase === 'succeeded') next = repairWatcherCleanup(store, id, next);
            else mirrorDraft(next);
          }
          res.json({ job: jobSummary(next) });
        });
      } catch (error) {
        toError(res, error);
      }
    }));
  }
}
