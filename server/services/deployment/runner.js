import { execFile as execute } from 'node:child_process';

export class DeploymentError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const commands = { git: 'git', tar: 'tar', npm: 'npm', node: process.execPath };

export function createRunner({ execFile = execute } = {}) {
  return (command, args, { cwd, env, timeout = 30_000 } = {}) => new Promise((resolve, reject) => {
    if (!Object.hasOwn(commands, command) || !Array.isArray(args) || !cwd) {
      reject(new Error('Invalid deployment command.'));
      return;
    }
    execFile(commands[command], args, {
      cwd, env, timeout, maxBuffer: 1024 * 1024, shell: false, windowsHide: true, killSignal: 'SIGKILL',
    }, (error, stdout) => {
      if (error) {
        reject(new DeploymentError(503, 'DEPLOYMENT_COMMAND_FAILED', `Deployment ${command} command failed.`));
      } else {
        resolve(stdout);
      }
    });
  });
}
