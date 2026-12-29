import net from 'node:net';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';

function blocked() {
  throw new Error('Network access is disabled during the deployment probe.');
}

net.Socket.prototype.connect = blocked;
net.Server.prototype.listen = blocked;
dgram.createSocket = blocked;
for (const api of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
  for (const name of Object.getOwnPropertyNames(api)) {
    if (/^(lookup|resolve|reverse)/.test(name) && typeof api[name] === 'function') api[name] = blocked;
  }
}
globalThis.fetch = blocked;
syncBuiltinESMExports();
