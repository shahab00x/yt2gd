import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeploymentError } from './runner.js';
import { contract } from './journal.js';

const disableNetwork = fileURLToPath(new URL('./probe-network.js', import.meta.url));

export function createStage({ repo, home, run, makeDirectory = mkdtemp }) {
  return async (hash, id) => {
    const releases = join(home, 'releases');
    const directory = `release-${id}`;
    const candidate = join(releases, directory);
    let scratch;
    let created = false;
    let phase = 'Preparing an isolated release';
    try {
      await mkdir(releases, { recursive: true, mode: 0o700 });
      scratch = await makeDirectory(join(home, 'build-'));
      await mkdir(candidate, { mode: 0o700 });
      created = true;
      const archive = join(scratch, 'release.tar');
      await run('git', ['archive', '--format=tar', `--output=${archive}`, hash], { cwd: repo, timeout: 120_000 });
      await run('tar', ['-xf', archive, '-C', candidate], { cwd: scratch, timeout: 120_000 });

      const buildEnv = { PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, npm_config_cache: join(scratch, 'npm-cache') };
      const npm = (args, cwd) => run('npm', args, { cwd, env: buildEnv, timeout: 600_000 });
      phase = 'Installing server dependencies';
      await npm(['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--include=dev'], candidate);
      phase = 'Installing client dependencies';
      await npm(['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--include=dev'], join(candidate, 'client'));
      phase = 'Building browser assets';
      await npm(['--ignore-scripts', 'run', 'build:client'], candidate);

      phase = 'Checking isolated startup';
      const data = join(scratch, 'runtime');
      await mkdir(join(data, 'data'), { recursive: true, mode: 0o700 });
      await writeFile(join(data, 'data', 'settings.json'), '{"users":[]}', { mode: 0o600 });
      await run('node', [
        '--permission', `--allow-fs-read=${candidate}`, `--allow-fs-read=${data}`,
        `--allow-fs-read=${disableNetwork}`, `--allow-fs-write=${data}`,
        '--import', disableNetwork, 'server/app.js', '--deployment-probe',
      ], {
        cwd: candidate,
        env: {
          ...buildEnv, YT2GD_INSTALL_ROOT: data, YT2GD_RUNTIME_ROOT: data,
          NODE_ENV: 'production', APP_ORIGINS: 'https://probe.invalid',
          SESSION_SECRET: 'disposable-probe-only', ASTRA_WORKERS_PAUSED: '1',
        },
        timeout: 60_000,
      });
      await writeFile(join(candidate, '.yt2gd-release.json'), JSON.stringify({ hash, contract }), { flag: 'wx', mode: 0o600 });
      return directory;
    } catch {
      if (created) await rm(candidate, { recursive: true, force: true }).catch(() => {});
      throw new DeploymentError(503, 'RELEASE_BUILD_FAILED', `${phase} failed. The current release is still active.`);
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  };
}

export async function snapshotState(home, id, paths, copy = cp) {
  const backup = join(home, 'backups', id);
  await mkdir(backup, { recursive: true, mode: 0o700 });
  for (const [name, source] of Object.entries(paths)) {
    let location;
    try {
      location = await realpath(source);
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    await copy(location, join(backup, name), { recursive: true, dereference: false, verbatimSymlinks: true, errorOnExist: true, force: false });
  }
  await writeFile(join(backup, 'complete'), '', { flag: 'wx', mode: 0o600 });
}
