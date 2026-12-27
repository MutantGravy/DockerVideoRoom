// Opens the two ports and lets the admin move them while the server runs.
import fs from 'node:fs';
import net from 'node:net';
import { config } from './config.js';
import { HttpError } from './http.js';
import { logEvent } from './security.js';
import { db, save } from './store.js';

// Ports that browsers refuse to open.
const BLOCKED = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111,
  113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548,
  554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

const CONFIRM_MS = 10 * 60 * 1000;
const admin = { accept: null, server: null, port: 0, next: null }; // next: { server, port, timer }
const room = { accept: null, server: null, port: 0, error: '' };

// ---------- opening one port ----------

const waiting = new Map();
let lastId = 0;
process.on('message', ({ id, error }, server) => {
  const { resolve, reject } = waiting.get(id);
  waiting.delete(id);
  if (server) resolve(server);
  else reject(Object.assign(new Error(error), { code: error }));
});

function askForPort(port) {
  return new Promise((resolve, reject) => {
    if (process.send) {
      waiting.set(++lastId, { resolve, reject });
      process.send({ id: lastId, port });
    } else {
      const server = net.createServer();
      server.once('error', reject);
      server.listen(port, () => resolve(server));
    }
  });
}

async function open(port, accept) {
  const server = await askForPort(port);
  Object.assign(server, { allowHalfOpen: true, noDelay: true }); // as Node's web servers do
  server.on('connection', accept);
  server.on('error', (err) => console.error(`Port ${port}:`, err.message));
  return server;
}

const reason = (port, err) => (err.code === 'EADDRINUSE'
  ? `Port ${port} is already used by another program on this server. Choose a different one.`
  : `Port ${port} can’t be opened (${err.code}). Choose a different one.`);

// ---------- starting ----------

function useAdminPort(server, port) {
  Object.assign(admin, { server, port });
  fs.writeFileSync(config.portFile, String(port));
  console.log(`Admin page (HTTP, home network only) is on port ${port}`);
}

async function startRoomPort() {
  const port = db.settings.httpsPort;
  try {
    const server = await open(port, room.accept);
    Object.assign(room, { server, port, error: '' });
    console.log(`Room (HTTPS) is on port ${port}`);
  } catch (err) {
    if (!room.error) console.error(reason(port, err));
    room.error = reason(port, err);
    // The other program may only be running for a while.
    setTimeout(() => room.server || startRoomPort(), 30_000).unref();
  }
}

export async function startPorts(acceptAdmin, acceptRoom) {
  admin.accept = acceptAdmin;
  room.accept = acceptRoom;
  // The admin page must always be reachable, so it moves along if it has to.
  const wanted = db.settings.httpPort;
  const choices = [wanted, ...Array.from({ length: 20 }, (_, i) => 8080 + i)];
  for (const port of choices) {
    if (port === db.settings.httpsPort) continue;
    try {
      useAdminPort(await open(port, admin.accept), port);
      if (port !== wanted) console.error(`Port ${wanted} is in use, so the admin page is on port ${port} for now.`);
      break;
    } catch (err) {
      console.error(reason(port, err));
    }
  }
  if (!admin.server) throw new Error('No free port for the admin page.');
  await startRoomPort();
}

export const portStatus = () => ({
  http: admin.next?.port ?? admin.port, https: db.settings.httpsPort, httpsError: room.error,
});

// ---------- changing ----------

export function readPort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, 'Ports are whole numbers from 1 to 65535.');
  if (BLOCKED.has(port)) throw new HttpError(400, `Browsers refuse to open port ${port}. Choose a different one.`);
  return port;
}

export function readPorts({ httpPort, httpsPort }) {
  const http = readPort(httpPort);
  const https = readPort(httpsPort);
  if (http === https) throw new HttpError(400, 'The HTTP and HTTPS ports must be different.');
  return { http, https };
}

// Both new ports are opened before anything is given up, so a refused change
// leaves everything as it was.
export async function changePorts({ http, https }) {
  let newRoom = null;
  let newAdmin = null;
  let trying = https;
  try {
    if (https !== room.port) newRoom = await open(https, room.accept);
    trying = http;
    if (http !== admin.port && http !== admin.next?.port) newAdmin = await open(http, admin.accept);
  } catch (err) {
    newRoom?.close();
    throw new HttpError(400, reason(trying, err));
  }
  if (newRoom) {
    room.server?.close();
    Object.assign(room, { server: newRoom, port: https, error: '' });
    db.settings.httpsPort = https;
    save();
    logEvent('info', '', `The room moved to HTTPS port ${https}`);
  }
  if (newAdmin || http === admin.port) dropNext();
  if (newAdmin) {
    // Keep the old port until the new one has been reached once, in case
    // something outside the server blocks it.
    admin.next = { server: newAdmin, port: http, timer: setTimeout(dropNext, CONFIRM_MS) };
  }
}

function dropNext() {
  if (!admin.next) return;
  clearTimeout(admin.next.timer);
  admin.next.server.close();
  admin.next = null;
}

export function confirmAdminPort(req) {
  if (!admin.next || req.socket.localPort !== admin.next.port) return;
  const { server, port, timer } = admin.next;
  clearTimeout(timer);
  admin.next = null;
  admin.server.close();
  useAdminPort(server, port);
  db.settings.httpPort = port;
  save();
  logEvent('info', '', `The admin page moved to HTTP port ${port}`);
}
