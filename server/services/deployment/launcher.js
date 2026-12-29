import { fork } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { compatible, fullHash, terminal } from './journal.js';

const recoveryMessage = 'Automatic recovery could not be verified. Writes are paused. Follow the operator guide for deployment recovery.';

function setOperation(journal, updates) {
  return journal.update(state => ({
    ...state, operation: { ...state.operation, ...updates, updatedAt: Date.now() },
  }));
}

export async function launch({ journal, start, readyTimeout = 30_000 }) {
  async function boot(release, id) {
    const child = await start({ release, id });
    let timer;
    try {
      const reported = await Promise.race([
        child.ready,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Release readiness timed out.')), readyTimeout);
        }),
      ]);
      if (reported.hash !== release.hash || reported.id !== id) throw new Error('Release readiness did not match.');
      return child;
    } catch (err) {
      await child.stop();
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  const state = journal.read();
  const { active, operation } = state;
  let child;
  if (!operation || terminal.has(operation.state)) {
    child = await boot(active, operation?.id);
    if (!operation?.recoveryRequired) child.resume();
    return { active, child };
  }

  if (!operation.candidate) {
    setOperation(journal, { state: 'failed', message: 'The operation was interrupted before activation. The current release is still active.' });
    child = await boot(active, operation.id);
    child.resume();
    return { active, child };
  }

  if (!operation.attempted) {
    try {
      setOperation(journal, { state: 'checking', attempted: true });
      child = await boot(operation.candidate, operation.id);
      journal.update(current => ({
        ...current, previous: active, active: operation.candidate,
        operation: { ...current.operation, state: 'succeeded', message: 'The requested release is running.', updatedAt: Date.now() },
      }));
      child.resume();
      return { active: operation.candidate, child };
    } catch {
      // The candidate is never given permission to write before promotion.
      await child?.stop();
      child = undefined;
      const saved = journal.read();
      if (saved.active.hash !== active.hash) throw new Error(recoveryMessage);
    }
  }

  try {
    if (operation.fallbackAttempted) throw new Error(recoveryMessage);
    setOperation(journal, { state: 'checking', fallbackAttempted: true, message: 'Restoring the previous working release.' });
    child = await boot(active, operation.id);
    setOperation(journal, { state: 'restored', message: 'The candidate did not become healthy. The previous release is running.' });
    child.resume();
    return { active, child };
  } catch {
    setOperation(journal, { state: 'failed', recoveryRequired: true, message: recoveryMessage });
    // A ready fallback can still serve status and logins with its write gate held.
    if (child) return { active, child };
    throw new Error(recoveryMessage);
  }
}

export function forkRelease({ installation, runtime, home, onRestart, spawn = fork }) {
  return async ({ release, id }) => {
    let root = installation;
    if (release.directory !== null) {
      if (!/^release-[\da-f-]{36}$/.test(release.directory)) throw new Error('Invalid release directory.');
      root = join(home, 'releases', release.directory);
      if (realpathSync(root) !== root) throw new Error('Invalid release path.');
      const metadata = JSON.parse(readFileSync(join(root, '.yt2gd-release.json'), 'utf8'));
      if (metadata.hash !== release.hash || !compatible(metadata.contract)) throw new Error('Incompatible release.');
    }
    if (!fullHash.test(release.hash)) throw new Error('Invalid release revision.');

    const process = spawn(join(root, 'server', 'app.js'), [], {
      cwd: root,
      env: {
        ...globalThis.process.env,
        YT2GD_INSTALL_ROOT: installation, YT2GD_RUNTIME_ROOT: runtime, YT2GD_MANAGED: '1',
        YT2GD_INITIAL_HASH: release.directory === null ? release.hash : '',
        YT2GD_OPERATION_ID: id || '',
      },
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    });
    const exited = new Promise(resolve => process.once('exit', resolve));
    const ready = new Promise((resolve, reject) => {
      process.once('error', reject);
      process.once('exit', () => reject(new Error('The release exited before readiness.')));
      process.on('message', message => {
        if (message.type === 'ready') resolve(message);
        if (message.type === 'restart') onRestart(process, message.id);
      });
    });
    return {
      ready,
      exited,
      resume: () => process.send({ type: 'resume' }, () => {}),
      stop: async () => {
        if (process.pid && process.exitCode === null && process.signalCode === null) {
          process.kill('SIGKILL');
          await exited;
        }
      },
    };
  };
}
