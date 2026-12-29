import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Agent, createServer, request } from 'node:http';
import { Duplex } from 'node:stream';

export function createFixture(t) {
  const root = mkdtempSync(resolve(tmpdir(), 'yt2gd-test-'));
  const env = { YT2GD_INSTALL_ROOT: root, YT2GD_RUNTIME_ROOT: root, GDRIVE_AUTO_DATA_DIR: resolve(root, 'data') };
  const previous = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  function path(name) {
    const target = resolve(root, name);
    const child = relative(root, target);
    if (!child || /^\.\.(?:[/\\]|$)/.test(child) || isAbsolute(child)) throw new Error('Fixture path must be inside its temporary root.');
    return target;
  }

  function write(name, content) {
    const target = path(name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
    return target;
  }

  return {
    root, path, write,
    writeJSON: (name, value) => write(name, JSON.stringify(value)),
    read: name => readFileSync(path(name), 'utf8'),
    exists: name => existsSync(path(name)),
  };
}

export function createClock(start = 0) {
  let time = start;
  return {
    now: () => time,
    advanceBy(milliseconds) { time += milliseconds; },
  };
}

class MemorySocket extends Duplex {
  remoteAddress = '127.0.0.1';
  _read() {}
  _write(chunk, encoding, callback) {
    this.peer.push(chunk);
    callback();
  }
  _final(callback) {
    this.peer.push(null);
    callback();
  }
  _destroy(err, callback) {
    if (!this.peer.destroyed) this.peer.destroy();
    callback(err);
  }
  setTimeout() { return this; }
  setNoDelay() { return this; }
  setKeepAlive() { return this; }
  destroySoon() { this.end(); }
}

// Use the Node HTTP parsers and Express middleware over an in-memory connection.
export function requestApp(app, path, { method = 'GET', headers = {}, json, raw, headersOnly = false } = {}) {
  const server = createServer(app);
  const agent = new Agent();
  agent.createConnection = () => {
    const client = new MemorySocket();
    const incoming = new MemorySocket();
    client.peer = incoming;
    incoming.peer = client;
    server.emit('connection', incoming);
    return client;
  };
  const payload = raw ?? (json === undefined ? null : JSON.stringify(json));
  if (payload !== null) {
    headers = {
      ...(json === undefined ? {} : { 'content-type': 'application/json' }),
      'content-length': Buffer.byteLength(payload), ...headers,
    };
  }
  return new Promise((resolve, reject) => {
    const req = request({ host: 'localhost', path, method, headers, agent }, res => {
      if (headersOnly) {
        resolve({ status: res.statusCode, headers: res.headers });
        return;
      }
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.once('error', reject);
      res.once('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: res.statusCode, headers: res.headers, body,
          json: res.headers['content-type']?.startsWith('application/json') ? JSON.parse(body) : undefined,
        });
      });
    });
    req.once('error', reject);
    req.end(payload);
  }).finally(() => {
    agent.destroy();
    server.closeAllConnections();
  });
}

export async function loginApp(app, username, password) {
  const token = await requestApp(app, '/api/auth/csrf');
  return requestApp(app, '/api/auth/login', {
    method: 'POST', json: { username, password },
    headers: {
      cookie: token.headers['set-cookie'][0].split(';')[0],
      'x-csrf-token': token.json.csrfToken,
    },
  });
}
