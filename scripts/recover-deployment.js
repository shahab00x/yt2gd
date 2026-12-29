import { DEPLOYMENT_HOME } from '../server/services/runtime-paths.js';
import { openJournal } from '../server/services/deployment/journal.js';

const journal = openJournal(DEPLOYMENT_HOME);
const command = process.argv[2] || 'status';

try {
  const state = journal.read();
  if (!state) throw new Error('No deployment journal exists for this installation.');
  if (command === 'retry-stopped') {
    if (!state.operation?.recoveryRequired) throw new Error('There is no failed recovery to retry.');
    journal.update(current => ({
      ...current,
      operation: {
        ...current.operation, state: 'checking', attempted: true, fallbackAttempted: false,
        recoveryRequired: false, message: 'Retrying the last working release.', updatedAt: Date.now(),
      },
    }));
  } else if (command !== 'status') {
    throw new Error('Use status or retry-stopped. Stop the PM2 app before retry-stopped.');
  }
  const { active, previous, operation } = journal.read();
  console.log(JSON.stringify({
    activeHash: active.hash, previousHash: previous?.hash, operationId: operation?.id,
    state: operation?.state, outcome: operation?.message, recoveryRequired: operation?.recoveryRequired,
  }, null, 2));
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
