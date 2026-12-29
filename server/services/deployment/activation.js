import { DeploymentError } from './runner.js';

export function createActivation({ work, snapshot, restart, drainTimeout = 120_000 }) {
  return async (candidate, update) => {
    update({ state: 'draining' });
    try {
      if (!await work.pause(drainTimeout)) {
        throw new DeploymentError(503, 'DRAIN_TIMEOUT', 'Active work did not finish in time. The current release is still active.');
      }
      try {
        await snapshot();
      } catch {
        throw new DeploymentError(503, 'BACKUP_FAILED', 'Could not back up application state. The current release is still active.');
      }
      update({ state: 'restarting', candidate });
      await restart();
    } catch (err) {
      // If signalling the supervisor failed, leave no pending candidate when writes resume.
      update({ state: 'failed', candidate: null, message: err instanceof DeploymentError ? err.message : 'Could not restart the application.' });
      work.resume();
      throw err;
    }
  };
}
