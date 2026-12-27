/**
 * What Studio sends to the host while it opens the WebUI and serves it, in a process of its own:
 *
 *   <runtime> hostConnections.ts <host port> <directory with the static files>
 *
 * Prints the status that each request to the WebUI got.
 */
import http from 'node:http';
import { startStaticServer } from '../../src/index.js';
import { NATIVE_AUTH_ROUTE } from '../../src/studio-auth/facade.js';

const [, , hostPort, staticDir] = process.argv;
// Behind a reverse proxy the WebUI asks the host about the operator before it opens.
process.env.AELIX_STUDIO_ORIGIN = 'https://studio.example.test';
const webui = await startStaticServer({ staticDir, backendPort: Number(hostPort), port: 0 });

function ask(method: string, path: string, extra: http.OutgoingHttpHeaders = {}, body?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const headers = { host: new URL(webui.localUrl).host, origin: webui.localUrl, ...extra };
    const request = http.request({ host: '127.0.0.1', port: webui.port, agent: false, method, path, headers });
    request.once('upgrade', (reply, socket) => {
      socket.destroy();
      resolve(reply.statusCode ?? 0);
    });
    request.once('response', (reply) => {
      reply.resume();
      resolve(reply.statusCode ?? 0);
    });
    request.once('error', reject);
    request.end(body);
  });
}

const facade = { 'content-type': 'application/json', 'x-studio-auth': '1' };
const statuses = {
  passedOn: await ask('GET', '/api/system/info'),
  webSocket: await ask('GET', '/ws', {
    connection: 'Upgrade',
    upgrade: 'websocket',
    'sec-websocket-version': '13',
    'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
  }),
  // The facade reads this unfinished body only after the host has named the user.
  facade: await ask('POST', NATIVE_AUTH_ROUTE, facade, '{'),
};
console.log(JSON.stringify(statuses));
process.exit(0);
