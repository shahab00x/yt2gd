// Stable PM2 entry point. Candidate code runs in a child and cannot replace this launcher.
import { DEPLOYMENT_HOME, INSTALL_ROOT, RUNTIME_ROOT } from './services/runtime-paths.js';
import { openJournal } from './services/deployment/journal.js';
import { createRunner } from './services/deployment/runner.js';
import { forkRelease, launch } from './services/deployment/launcher.js';

if (process.env.pm_id === undefined) {
  await import('./app.js');
} else {
  const journal = openJournal(DEPLOYMENT_HOME);
  let restarting = false;
  try {
    if (!journal.read()) {
      const run = createRunner();
      const hash = await run('git', ['rev-parse', 'HEAD'], { cwd: INSTALL_ROOT });
      journal.initialize(hash.trim());
    }
    const start = forkRelease({
      home: DEPLOYMENT_HOME,
      installation: INSTALL_ROOT,
      runtime: RUNTIME_ROOT,
      onRestart: (child, id) => {
        const operation = journal.read()?.operation;
        if (operation?.state !== 'restarting' || operation.id !== id || restarting) return;
        restarting = true;
        child.kill('SIGTERM');
      },
    });
    const { child } = await launch({ journal, start });
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, async () => {
        await child.stop();
        process.exit(0);
      });
    }
    await child.exited;
    process.exit(restarting ? 0 : 1);
  } catch {
    console.error('[Deployment] Startup stopped. Inspect the deployment journal and follow the operator recovery guide.');
    // Leave the stable PM2 process available for inspection on unrecoverable startup.
    setInterval(() => {}, 60_000);
  }
}
