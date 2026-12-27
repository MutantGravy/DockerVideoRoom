// Starts the room. The container starts as root only so that it can prepare
// the data folder and open ports below 1024 (such as 443). The room itself runs
// as an ordinary user and asks this small process for its ports.
import { fork } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';

const USER = 1000; // "node" in the official image
const root = process.getuid() === 0;

if (root) {
  for (const dir of [config.dataDir, config.uploadDir, config.videoDir, config.tlsDir, config.logDir, config.toolsDir, config.linkDir]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      if (fs.statSync(dir).uid !== USER) fs.chownSync(dir, USER, USER);
    } catch (err) {
      console.error(`Could not prepare ${dir}: ${err.message}. The room needs to be able to write there.`);
    }
  }
}

const room = fork(fileURLToPath(new URL('./index.js', import.meta.url)), {
  ...(root && { uid: USER, gid: USER, env: { ...process.env, HOME: '/tmp' } }),
});

// The room asks for a port and is handed the open listener, or the reason why not.
room.on('message', ({ id, port }) => {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return;
  const server = net.createServer();
  server.on('error', (err) => room.send({ id, error: err.code }));
  server.listen(port, () => room.send({ id }, server, () => server.close()));
});

for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => room.kill('SIGTERM'));
room.on('exit', (code) => process.exit(code ?? 1));
