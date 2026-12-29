import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { createDeployment, canDeploy } from './deployment.js';
import { openJournal, contract } from './journal.js';
import { createStage, snapshotState } from './staging.js';
import { createActivation } from './activation.js';
import { watchDeployment } from '../../../client/src/views/deployment-status.js';
import { createDrain } from './drain.js';
import { forkRelease, launch } from './launcher.js';
import { createRunner } from './runner.js';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'yt2gd-release-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'checkout');
  mkdirSync(repo);
  mkdirSync(join(repo, 'server/services/deployment'), { recursive: true });
  const git = (...args) => execFileSync('git', args, {
    cwd: repo, env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  const hashes = [];
  for (let i = 0; i < 7; i++) {
    if (i === 2) writeFileSync(join(repo, 'server/services/deployment/contract.json'), JSON.stringify({
      launcher: contract.launcher, storage: contract.storage,
    }));
    if (i === 3) writeFileSync(join(repo, 'server/services/deployment/contract.json'), JSON.stringify(contract));
    writeFileSync(join(repo, 'local.txt'), String(i));
    git('add', '.');
    git('commit', '-m', `Revision | <b>${i}</b>`);
    hashes.push(git('rev-parse', 'HEAD'));
  }
  git('clone', '--bare', '.', join(root, 'remote'));
  git('remote', 'add', 'origin', join(root, 'remote'));
  git('fetch', 'origin');
  git('branch', '--set-upstream-to=origin/main');
  writeFileSync(join(repo, 'local.txt'), 'dirty checkout');
  const home = join(root, 'deployment');
  const journal = openJournal(home);
  journal.initialize(hashes[4]);
  return { root, repo, home, hashes, git, journal };
}

test('operator permission requires a currently configured exact username', () => {
  const users = [{ username: 'operator' }, { username: 'viewer' }];
  assert.equal(canDeploy('operator', users.slice(0, 1), undefined), true);
  assert.equal(canDeploy('operator', users, undefined), false);
  assert.equal(canDeploy('operator', users, ' other, operator '), true);
  assert.equal(canDeploy('viewer', users, 'operator'), false);
  assert.equal(canDeploy('former', users, 'former'), false);
  assert.equal(canDeploy('operator', users.slice(0, 1), ''), false);
});

test('runner fixes executable, argument array, cwd, timeout, shell and public errors', async () => {
  const calls = [];
  const run = createRunner({ execFile: (file, args, opts, done) => {
    calls.push({ file, args, opts });
    done(new Error('credential-sentinel'), '', 'credential-sentinel');
  } });
  await assert.rejects(run('git', ['status'], { cwd: '/fixture' }), err => {
    assert.doesNotMatch(err.message, /credential-sentinel/);
    return true;
  });
  assert.equal(calls[0].file, 'git');
  assert.deepEqual(calls[0].args, ['status']);
  assert.equal(calls[0].opts.cwd, '/fixture');
  assert.equal(calls[0].opts.shell, false);
  assert.ok(calls[0].opts.timeout > 0);
});

test('five upstream rows, exact compatible rollback, and update after rollback', async t => {
  const f = fixture(t);
  const staged = [];
  let finishStage;
  const staging = new Promise(resolve => { finishStage = resolve; });
  const run = createRunner();
  const d = createDeployment({
    ...f, run, managed: true,
    stage: async hash => {
      staged.push(hash);
      await staging;
      return 'release-test';
    },
    activate: async () => {},
  });
  const list = await d.list(true);
  assert.deepEqual(list.commits.map(row => row.hash), f.hashes.slice(2).reverse());
  assert.equal(list.commits.at(-1).canRollback, false);
  assert.match(list.commits.at(-1).reason, /compatible/);
  assert.equal(list.commits[0].subject, 'Revision | <b>6</b>');
  assert.equal(list.commits.find(row => row.isActive).hash, f.hashes[4]);
  for (const hash of ['bad', f.hashes[1], f.hashes[2], 'a'.repeat(40)]) {
    await assert.rejects(d.start('rollback', { hash }, 'operator'));
  }
  assert.deepEqual(staged, []);
  await d.start('rollback', { hash: f.hashes[3] }, 'operator');
  await assert.rejects(d.start('update', undefined, 'operator'), { code: 'DEPLOYMENT_BUSY' });
  assert.deepEqual(staged, [f.hashes[3]]);
  finishStage();
  await d.settled();
  assert.deepEqual(staged, [f.hashes[3]]);
  f.journal.update(state => ({ ...state, active: { hash: f.hashes[3], directory: 'release-test' }, operation: null }));
  await d.start('update', undefined, 'operator');
  await d.settled();
  assert.deepEqual(staged, [f.hashes[3], f.hashes[6]]);
  assert.equal(readFileSync(join(f.repo, 'local.txt'), 'utf8'), 'dirty checkout');
});

test('drain waits for admitted work and timeout resumes admission', async () => {
  const drain = createDrain();
  const leave = drain.enter();
  assert.equal(await drain.pause(1), false);
  drain.resume();
  const done = drain.pause(100);
  assert.equal(drain.enter(), null);
  leave();
  assert.equal(await done, true);
});

test('launcher restores once when a candidate sends the wrong readiness', async t => {
  const f = fixture(t);
  f.journal.update(state => ({ ...state, operation: {
    id: 'operation', state: 'restarting', targetHash: f.hashes[6],
    candidate: { hash: f.hashes[6], directory: 'release-test' },
  } }));
  const attempts = [];
  const result = await launch({
    journal: f.journal,
    start: async ({ release, id }) => {
      attempts.push(release.hash);
      return { ready: Promise.resolve({ hash: f.hashes[4], id }), stop: async () => {}, resume: () => {} };
    },
  });
  assert.equal(result.active.hash, f.hashes[4]);
  assert.equal(f.journal.read().operation.state, 'restored');
  assert.deepEqual(attempts, [f.hashes[6], f.hashes[4]]);
});

test('authentication and same-origin guard reject mutations before the service runs', async t => {
  const { root } = fixture(t);
  const previousRoot = process.env.YT2GD_RUNTIME_ROOT;
  const previousUsers = process.env.YT2GD_DEPLOY_USERS;
  process.env.YT2GD_RUNTIME_ROOT = root;
  process.env.YT2GD_DEPLOY_USERS = 'operator';
  t.after(() => {
    if (previousRoot === undefined) delete process.env.YT2GD_RUNTIME_ROOT;
    else process.env.YT2GD_RUNTIME_ROOT = previousRoot;
    if (previousUsers === undefined) delete process.env.YT2GD_DEPLOY_USERS;
    else process.env.YT2GD_DEPLOY_USERS = previousUsers;
  });
  mkdirSync(join(root, 'data'));
  const settings = join(root, 'data/settings.json');
  writeFileSync(settings, JSON.stringify({ users: [{ username: 'operator', passwordHash: 'fixture' }, { username: 'viewer', passwordHash: 'fixture' }] }));
  const { default: system } = await import('../../routes/system.js');
  const calls = [];
  const deployment = {
    start: async (...args) => {
      calls.push(args);
      return { success: true, operationId: 'fixture', targetHash: 'a'.repeat(40), state: 'building' };
    },
    status: () => ({ operation: { id: 'fixture', state: 'building' } }),
  };
  function request(method, url, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = {
        method, url, headers: {},
        app: { locals: { deployment } },
        session: { user: headers.username ? { username: headers.username } : undefined },
        get: name => headers[name],
      };
      const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(data) { resolve({ status: this.statusCode, data }); },
        set() { return this; },
      };
      system.handle(req, res, err => reject(err || new Error('No matching route')));
    });
  }
  const post = headers => request('POST', '/update-app', headers);
  assert.equal((await post({})).status, 401);
  assert.equal((await post({ username: 'viewer', 'X-YT2GD-Deploy': '1' })).status, 403);
  assert.equal((await post({ username: 'operator', 'X-YT2GD-Deploy': '1', Origin: 'https://example.invalid', 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await post({ username: 'operator' })).status, 403);
  assert.equal(calls.length, 0);
  const accepted = await post({ username: 'operator', 'X-YT2GD-Deploy': '1' });
  assert.equal(accepted.status, 202);
  assert.equal(accepted.data.operationId, 'fixture');
  assert.equal((await request('GET', '/app-operation')).status, 401);
  const progress = await request('GET', '/app-operation', { username: 'operator' });
  assert.equal(progress.data.operation.state, 'building');
  writeFileSync(settings, JSON.stringify({ users: [{ username: 'viewer', passwordHash: 'fixture' }] }));
  assert.equal((await post({ username: 'operator', 'X-YT2GD-Deploy': '1' })).status, 403);
  assert.equal(calls.length, 1);
});

test('staging uses two lockfiles, disallows probe networking, and keeps dirty files and state', async t => {
  const f = fixture(t);
  mkdirSync(join(f.repo, 'client'));
  for (const file of ['package-lock.json', 'client/package-lock.json']) writeFileSync(join(f.repo, file), '{}');
  writeFileSync(join(f.repo, 'server/app.js'), `
    import assert from 'node:assert/strict';
    import net from 'node:net';
    import { readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    assert.deepEqual(JSON.parse(readFileSync(join(process.env.YT2GD_RUNTIME_ROOT, 'data/settings.json'))), { users: [] });
    assert.throws(() => new net.Socket().connect(1));
    assert.throws(() => net.createServer().listen(0));
    assert.throws(() => writeFileSync(new URL('./should-not-write', import.meta.url), 'no'));
    assert.ok(process.argv.includes('--deployment-probe'));
    assert.equal(process.env.NODE_ENV, 'production');
    assert.equal(process.env.APP_ORIGINS, 'https://probe.invalid');
    assert.equal(process.env.ASTRA_WORKERS_PAUSED, '1');
  `);
  f.git('add', 'server/app.js', 'package-lock.json', 'client/package-lock.json');
  f.git('commit', '-m', 'Staging fixture');
  const sha = f.git('rev-parse', 'HEAD');
  mkdirSync(join(f.repo, 'data'));
  mkdirSync(join(f.repo, 'bin'));
  writeFileSync(join(f.repo, 'data/transfers.json'), '{"paused":true}');
  writeFileSync(join(f.repo, 'bin/yt-dlp'), 'fake binary');
  const execute = createRunner();
  const commands = [];
  let inject;
  const stage = createStage({
    ...f,
    makeDirectory: async prefix => {
      if (inject === 'disk') throw Object.assign(new Error(), { code: 'ENOSPC' });
      return mkdtempSync(prefix);
    },
    run: async (command, args, options) => {
      const step = command === 'npm' ? options.cwd.endsWith('/client') ? 'client-ci'
        : args[0] === 'ci' ? 'root-ci' : 'build' : command;
      commands.push(step);
      if (step === inject) throw new Error('credential-sentinel');
      if (command === 'npm') {
        assert.ok(args.includes('--ignore-scripts'));
        assert.ok(existsSync(join(options.cwd, 'package-lock.json')));
        assert.equal(options.env.credential, undefined);
        return '';
      }
      return execute(command, args, options);
    },
  });
  for (const step of ['disk', 'root-ci', 'client-ci', 'build', 'node']) {
    inject = step;
    await assert.rejects(stage(sha, `failure-${step}`), err => {
      assert.equal(err.code, 'RELEASE_BUILD_FAILED');
      assert.doesNotMatch(err.message, /credential-sentinel/);
      return true;
    });
    assert.equal(existsSync(join(f.home, 'releases', `release-failure-${step}`)), false);
  }
  inject = undefined;
  commands.length = 0;
  const id = 'fake-success';
  const directory = await stage(sha, id);
  assert.deepEqual(commands, ['git', 'tar', 'root-ci', 'client-ci', 'build', 'node']);
  assert.equal(readFileSync(join(f.home, 'releases', directory, 'local.txt'), 'utf8'), '6');
  assert.equal(readFileSync(join(f.repo, 'local.txt'), 'utf8'), 'dirty checkout');
  assert.equal(readFileSync(join(f.repo, 'data/transfers.json'), 'utf8'), '{"paused":true}');
  assert.equal(readFileSync(join(f.repo, 'bin/yt-dlp'), 'utf8'), 'fake binary');
  await snapshotState(f.home, id, { data: join(f.repo, 'data'), missing: join(f.repo, 'missing') });
  assert.equal(readFileSync(join(f.home, 'backups', id, 'data/transfers.json'), 'utf8'), '{"paused":true}');
});

test('fetch failure, already-current update and competing operations do not stage another release', async t => {
  const f = fixture(t);
  let releaseFetch;
  let fetching;
  const fetchStarted = new Promise(resolve => { fetching = resolve; });
  const blockedFetch = new Promise(resolve => { releaseFetch = resolve; });
  const execute = createRunner();
  let stages = 0;
  const d = createDeployment({
    ...f, managed: true,
    run: async (file, args, options) => {
      if (args[0] === 'fetch') {
        fetching();
        await blockedFetch;
        throw new Error('credential-sentinel');
      }
      return execute(file, args, options);
    },
    stage: async () => { stages++; },
  });
  const request = d.start('update', undefined, 'operator');
  const failed = assert.rejects(request);
  await fetchStarted;
  await assert.rejects(d.start('rollback', { hash: f.hashes[3] }, 'operator'), { code: 'DEPLOYMENT_BUSY' });
  releaseFetch();
  await failed;
  assert.equal(f.journal.read().active.hash, f.hashes[4]);
  assert.doesNotMatch(JSON.stringify(f.journal.read()), /credential-sentinel/);

  f.journal.update(state => ({ ...state, active: { hash: f.hashes[6], directory: null } }));
  const active = createDeployment({ ...f, run: execute, managed: true, stage: async () => { stages++; } });
  assert.equal((await active.start('update', undefined, 'operator')).state, 'succeeded');
  assert.equal(stages, 0);
});

test('activation drains admitted work before backup and restart, and resumes after a failure', async () => {
  const work = createDrain();
  const events = [];
  let snapshotFails = false;
  const activate = createActivation({
    work,
    snapshot: async () => {
      events.push('snapshot');
      if (snapshotFails) throw new Error('private name');
    },
    restart: async () => events.push('restart'),
    drainTimeout: 20,
  });
  const update = ({ state }) => events.push(state);
  const leave = work.enter();
  const deployment = activate({ hash: 'candidate' }, update);
  assert.deepEqual(events, ['draining']);
  leave();
  await deployment;
  assert.deepEqual(events, ['draining', 'snapshot', 'restarting', 'restart']);
  work.resume();
  snapshotFails = true;
  await assert.rejects(activate({}, update), { code: 'BACKUP_FAILED' });
  assert.equal(work.paused, false);
  const stop = work.enter();
  await assert.rejects(activate({}, update), { code: 'DRAIN_TIMEOUT' });
  assert.equal(work.paused, false);
  stop();
  assert.equal(events.filter(e => e === 'restart').length, 1);
});

test('launcher persists attempt boundaries and holds writes when fallback cannot start', async t => {
  const f = fixture(t);
  const attempt = { id: 'failed-operation', state: 'checking', attempted: true, targetHash: f.hashes[6],
    candidate: { hash: f.hashes[6], directory: 'release-test' } };
  f.journal.update(state => ({ ...state, operation: attempt }));
  let starts = 0;
  await assert.rejects(launch({
    journal: openJournal(f.home),
    start: async ({ release }) => {
      starts++;
      assert.equal(release.hash, f.hashes[4]);
      throw new Error('simulated import failure');
    },
  }), /Automatic recovery/);
  assert.equal(starts, 1);
  const reopened = openJournal(f.home);
  assert.equal(reopened.read().operation.fallbackAttempted, true);
  assert.equal(reopened.read().operation.recoveryRequired, true);
  const result = await launch({
    journal: reopened,
    start: async ({ release, id }) => ({
      ready: Promise.resolve({ hash: release.hash, id }),
      resume: () => assert.fail('writes must stay paused after failed recovery'),
    }),
  });
  assert.equal(result.active.hash, f.hashes[4]);
});

test('launcher restores on timeout and resumes just one worker set on successful activation', async t => {
  const f = fixture(t);
  const operation = { id: 'act', state: 'restarting', targetHash: f.hashes[6],
    candidate: { hash: f.hashes[6], directory: 'release-test' } };
  let stops = 0;
  const resumed = [];
  const start = async ({ release, id }) => ({
    ready: release.hash === f.hashes[6] && !resumed.length
      ? new Promise(() => {}) : Promise.resolve({ hash: release.hash, id }),
    stop: async () => { stops++; },
    resume: () => resumed.push(release.hash),
  });
  f.journal.update(state => ({ ...state, operation }));
  await launch({ journal: f.journal, start, readyTimeout: 5 });
  assert.equal(stops, 1);
  assert.deepEqual(resumed, [f.hashes[4]]);
  f.journal.update(state => ({ ...state, operation }));
  const live = await launch({ journal: openJournal(f.home), start, readyTimeout: 5 });
  assert.equal(live.active.hash, f.hashes[6]);
  assert.equal(f.journal.read().previous.hash, f.hashes[4]);
  assert.equal(f.journal.read().operation.state, 'succeeded');
  assert.deepEqual(resumed, [f.hashes[4], f.hashes[6]]);
});

test('browser status polling handles disconnect, login, restoration, and timeout without replay', async () => {
  let time = 0;
  const events = [];
  const options = {
    stopped: () => false,
    now: () => time,
    wait: async ms => { time += ms; },
    timeout: 5000,
    onPending: operation => events.push(operation.state),
    onResult: status => events.push(status.operation.state),
    onLogin: () => events.push('login'),
    onTimeout: () => events.push('timeout'),
  };
  const responses = [
    { operation: { id: 'old', state: 'succeeded' } },
    { operation: { id: 'new', state: 'building' } },
    new TypeError('disconnect'),
    { operation: { id: 'new', state: 'succeeded' } },
  ];
  async function getStatus() {
    const value = responses.shift();
    if (value instanceof Error) throw value;
    return value;
  }
  await watchDeployment({ ...options, timeout: 10_000, getStatus, accept: op => op.id !== 'old' });
  await watchDeployment({ ...options, getStatus: async () => { throw Object.assign(new Error(), { status: 401 }); } });
  await watchDeployment({ ...options, getStatus: async () => ({ operation: { state: 'restored' } }) });
  await watchDeployment({ ...options, getStatus: async () => { throw new TypeError('disconnect'); } });
  assert.deepEqual(events, ['building', 'succeeded', 'login', 'restored', 'timeout']);
});

test('history shows the active revision outside the five rows and the separate previous release', async t => {
  const f = fixture(t);
  f.journal.update(state => ({
    ...state,
    active: { hash: f.hashes[0], directory: null },
    previous: { hash: f.hashes[1], directory: null },
  }));
  const d = createDeployment({ ...f, run: createRunner(), managed: true });
  const result = await d.list(true);
  assert.equal(result.commits.length, 5);
  assert.equal(result.commits.some(row => row.isActive), false);
  assert.equal(result.activeHash, f.hashes[0]);
  assert.equal(result.fallbackHash, f.hashes[1]);
});

test('a rejected promotion write restores the old release without resuming the candidate', async t => {
  const f = fixture(t);
  f.journal.update(state => ({ ...state, operation: {
    id: 'journal-failure', state: 'restarting', targetHash: f.hashes[6],
    candidate: { hash: f.hashes[6], directory: 'release-test' },
  } }));
  const wrapper = {
    ...f.journal,
    update(change) {
      return f.journal.update(state => {
        const next = change(state);
        if (next.operation.state === 'succeeded') throw new Error('simulated journal write failure');
        return next;
      });
    },
  };
  const stopped = [];
  const resumed = [];
  await launch({
    journal: wrapper,
    start: async ({ release, id }) => ({
      ready: Promise.resolve({ hash: release.hash, id }),
      stop: async () => stopped.push(release.hash),
      resume: () => resumed.push(release.hash),
    }),
  });
  assert.deepEqual(stopped, [f.hashes[6]]);
  assert.deepEqual(resumed, [f.hashes[4]]);
  assert.equal(openJournal(f.home).read().operation.state, 'restored');
});

test('untracking a transfer seed keeps the edited history through release switches', async t => {
  const f = fixture(t);
  const file = join(f.repo, 'data/transfers.json');
  mkdirSync(join(f.repo, 'data'));
  writeFileSync(file, '{"seed":true}');
  f.git('add', 'data/transfers.json');
  f.git('commit', '-m', 'Legacy tracked history');
  writeFileSync(file, '{"paused":{"batch":4}}');
  await snapshotState(f.home, 'legacy-history', { data: join(f.repo, 'data') });
  f.git('rm', '--cached', '--', 'data/transfers.json');
  f.git('commit', '-m', 'Stop tracking runtime history');
  assert.equal(readFileSync(file, 'utf8'), '{"paused":{"batch":4}}');
  f.git('switch', '-c', 'other-release');
  f.git('switch', 'main');
  assert.equal(readFileSync(file, 'utf8'), '{"paused":{"batch":4}}');
  assert.equal(readFileSync(join(f.home, 'backups/legacy-history/data/transfers.json'), 'utf8'), '{"paused":{"batch":4}}');
});

test('a fake supervisor restarts the stable launcher and survives an actual candidate import failure', async t => {
  const f = fixture(t);
  const directory = 'release-5c3d7f75-65e0-4a47-8cb6-a060116ab4a8';
  const candidate = join(f.home, 'releases', directory);
  mkdirSync(join(candidate, 'server'), { recursive: true });
  writeFileSync(join(candidate, 'package.json'), '{"type":"module"}');
  writeFileSync(join(candidate, '.yt2gd-release.json'), JSON.stringify({ hash: f.hashes[6], contract }));
  writeFileSync(join(candidate, 'server/app.js'), "import './missing-candidate-module.js';\n");
  writeFileSync(join(f.repo, 'package.json'), '{"type":"module"}');
  writeFileSync(join(f.repo, 'server/app.js'), `
    process.on('message', message => {
      if (message.type === 'resume') process.exit(0);
    });
    process.send({ type: 'ready', hash: process.env.YT2GD_INITIAL_HASH, id: process.env.YT2GD_OPERATION_ID });
  `);
  f.journal.update(state => ({
    ...state, operation: {
      id: 'fixture-restart', state: 'restarting', targetHash: f.hashes[6],
      candidate: { hash: f.hashes[6], directory },
    },
  }));
  const processes = [];
  const { fork } = await import('node:child_process');
  const start = forkRelease({
    ...f, installation: f.repo, runtime: f.repo,
    onRestart: () => assert.fail('unexpected restart request'),
    spawn: (file, args, options) => {
      const child = fork(file, args, { ...options, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      processes.push(child);
      return child;
    },
  });
  t.after(() => {
    for (const child of processes) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  });
  const result = await launch({ journal: openJournal(f.home), start, readyTimeout: 1000 });
  assert.equal(result.active.hash, f.hashes[4]);
  assert.equal(await result.child.exited, 0);
  assert.equal(processes.length, 2);
  assert.equal(f.journal.read().operation.state, 'restored');
});

test('a legacy detached checkout can resolve its sole configured upstream without changing HEAD', async t => {
  const f = fixture(t);
  f.git('switch', '--detach', 'HEAD');
  const before = f.git('rev-parse', 'HEAD');
  const d = createDeployment({ ...f, run: createRunner(), managed: true });
  assert.deepEqual((await d.list(true)).commits.map(row => row.hash), f.hashes.slice(2).reverse());
  assert.equal(f.git('rev-parse', 'HEAD'), before);
  assert.equal(readFileSync(join(f.repo, 'local.txt'), 'utf8'), 'dirty checkout');
});
