// TEST ONLY preload: nothing leaves this process. Each attempt is one JSON line on standard output.
import { writeSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import tls from 'node:tls';

const stop = module => options => {
  writeSync(1, `${JSON.stringify({ module, host: options?.host, port: options?.port, path: options?.path, method: options?.method, verified: options?.agent?.options?.rejectUnauthorized === true })}\n`);
  throw new Error('blocked by the test');
};
http.request = stop('http');
https.request = stop('https');
net.connect = net.createConnection = net.Socket.prototype.connect = stop('net');
tls.connect = stop('tls');
globalThis.fetch = stop('fetch');
syncBuiltinESMExports();
