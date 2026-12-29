import { randomUUID } from 'node:crypto';
import { releaseEligible, fullHash, terminal } from './journal.js';
import { DeploymentError } from './runner.js';

export function canDeploy(username, users, allowlist = process.env.YT2GD_DEPLOY_USERS) {
  if (!username || !Array.isArray(users) || !users.some(user => user?.username === username)) return false;
  if (allowlist === undefined) return users.length === 1;
  return allowlist.split(',').map(name => name.trim()).filter(Boolean).includes(username);
}

const invalidTarget = () => new DeploymentError(400, 'INVALID_RELEASE', 'Select an eligible full commit ID from the current list.');
const busy = () => new DeploymentError(409, 'DEPLOYMENT_BUSY', 'An application operation is already running.');

export function createDeployment({ repo, journal, run, managed, stage, activate, binaryBusy = () => false }) {
  let accepting = false;
  let pending = Promise.resolve();

  const git = (...args) => run('git', args, { cwd: repo });
  const getActive = async () => journal.read()?.active.hash || (await git('rev-parse', 'HEAD')).trim();

  async function upstream() {
    const saved = journal.read()?.upstream;
    if (saved) return saved;
    try {
      let branch;
      try {
        branch = (await git('symbolic-ref', '-q', 'HEAD')).trim();
      } catch {
        // The old rollback flow could leave HEAD detached. Use the configured upstream
        // when all tracked local branches identify the same release branch.
        branch = 'refs/heads/';
      }
      const format = '%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)';
      const output = await git('for-each-ref', `--format=${format}`, '--', branch);
      const entries = new Set(output.trim().split('\n').filter(line => line !== '\0\0'));
      if (entries.size !== 1) throw new Error();
      const [remote, source, tracking] = [...entries][0].split('\0');
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(remote) ||
          !source?.startsWith('refs/heads/') || !tracking?.startsWith(`refs/remotes/${remote}/`)) throw new Error();
      return { remote, source, tracking };
    } catch {
      throw new DeploymentError(503, 'UPSTREAM_UNAVAILABLE', 'Configure a remote tracking branch for the installation.');
    }
  }

  async function eligible(hash) {
    if (!fullHash.test(hash)) return false;
    try {
      return releaseEligible(JSON.parse(await git('show', `${hash}:server/services/deployment/contract.json`)));
    } catch {
      return false;
    }
  }

  async function commits(ref, activeHash, permitted) {
    const output = await git('log', '-z', '-5', '--format=%H%x00%h%x00%s%x00%cr', ref, '--');
    const fields = output.split('\0');
    const rows = [];
    for (let i = 0; i + 3 < fields.length; i += 4) {
      const [hash, shortHash, subject, date] = fields.slice(i, i + 4);
      const isActive = hash === activeHash;
      const reason = isActive ? 'This release is active.'
        : !await eligible(hash) ? 'This release has no compatible launcher, storage and delivery contract.'
        : !permitted ? 'Deployment permission or a PM2-managed installation is required.' : '';
      rows.push({ hash, shortHash, subject, date, isActive, canRollback: !reason, reason });
    }
    return rows;
  }

  async function list(permitted) {
    const activeHash = await getActive();
    const allowed = Boolean(managed && permitted && !journal.read()?.operation?.recoveryRequired);
    let rows;
    let reason = '';
    try {
      const { tracking } = await upstream();
      rows = await commits(tracking, activeHash, allowed);
    } catch {
      rows = [];
      reason = 'Release history is unavailable. Check the configured upstream branch.';
    }
    const previous = journal.read()?.previous?.hash;
    const fallbackHash = previous && !rows.some(row => row.hash === previous) ? previous : null;
    return { success: true, commits: rows, activeHash, fallbackHash, canDeploy: allowed, reason };
  }

  function updateOperation(fields) {
    journal.update(state => ({ ...state, operation: { ...state.operation, ...fields, updatedAt: Date.now() } }));
  }

  function status() {
    const state = journal.read();
    const operation = state?.operation;
    if (!operation) return { success: true, activeHash: state?.active.hash, operation: null };
    const { id, targetHash, state: stage, message, recoveryRequired, unchanged } = operation;
    return { success: true, activeHash: state.active.hash, operation: { id, targetHash, state: stage, message, recoveryRequired, unchanged } };
  }

  async function start(action, body, actor) {
    if (action === 'rollback') {
      if (!body || typeof body.hash !== 'string' || !fullHash.test(body.hash) || Object.keys(body).length !== 1) throw invalidTarget();
    } else if (body != null && (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length)) {
      throw invalidTarget();
    }
    if (!managed) throw new DeploymentError(503, 'PM2_REQUIRED', 'Start the installation under PM2 to activate browser releases.');
    if (accepting || binaryBusy()) throw busy();
    const saved = journal.read();
    if (saved.operation?.recoveryRequired) {
      throw new DeploymentError(503, 'RECOVERY_REQUIRED', 'Deployment recovery is required. See the operator guide.');
    }
    if (saved.operation && !terminal.has(saved.operation.state)) throw busy();
    accepting = true;
    try {
      const branch = await upstream();
      const activeHash = saved.active.hash;
      let targetHash = body?.hash;
      if (action === 'rollback') {
        const rows = await commits(branch.tracking, activeHash, true);
        if (!rows.some(row => row.hash === targetHash && row.canRollback)) throw invalidTarget();
      }
      const id = randomUUID();
      journal.update(state => ({
        ...state, upstream: branch,
        operation: { id, action, actor, sourceHash: activeHash, targetHash, state: 'preparing', startedAt: Date.now() },
      }));
      // For Update, fetch and pin before reporting the target. The durable preparing record
      // already holds the single-process lock and is visible after a browser refresh.
      try {
        if (action === 'update') {
          await git('fetch', '--no-tags', '--', branch.remote, `+${branch.source}:${branch.tracking}`);
          targetHash = (await git('rev-parse', '--verify', `${branch.tracking}^{commit}`)).trim();
          if (!await eligible(targetHash)) throw invalidTarget();
        }
        updateOperation({ targetHash });
      } catch (err) {
        updateOperation({ state: 'failed', message: err instanceof DeploymentError ? err.message : 'Could not resolve the release.' });
        throw err;
      }

      if (targetHash === activeHash) {
        updateOperation({ state: 'succeeded', unchanged: true, message: 'This release is already active.' });
        return { success: true, operationId: id, targetHash, state: 'succeeded' };
      }
      pending = (async () => {
        try {
          updateOperation({ state: 'building' });
          const directory = await stage(targetHash, id);
          await activate({ hash: targetHash, directory }, updateOperation);
        } catch (err) {
          updateOperation({ state: 'failed', message: err instanceof DeploymentError ? err.message : 'Application deployment failed.' });
        }
      })();
      // Observe journal I/O failures without surfacing child output. The last durable
      // record keeps the operation locked until the supervisor can reconcile it.
      pending.catch(() => console.error('[Deployment] Could not update the deployment journal.'));
      return { success: true, operationId: id, targetHash, state: 'building' };
    } finally {
      accepting = false;
    }
  }

  return { list, start, status, settled: () => pending, busy: () => {
    if (accepting) return true;
    const { operation } = journal.read() || {};
    return Boolean(operation && (!terminal.has(operation.state) || operation.recoveryRequired));
  } };
}
