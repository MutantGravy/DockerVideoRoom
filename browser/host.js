// Runs the shared web browser in a container of its own, which has no network
// and none of the room's files. Two sockets in a shared folder are the only way
// in and out:
//   browser.sock  the room steers the browser through it
//   proxy.sock    the room fetches web pages for it, but only from the internet
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';

const LINK = process.env.LINK_DIR || '/link';
const PROXY_PORT = 3128;
const SOUND = '/app/sound';
const SOUND_ID = 'pfjdacjcmekkhaaanljgnjcdpifflagb'; // follows from the key in its manifest.json

const relay = net.createServer((page) => {
  const out = net.connect(`${LINK}/proxy.sock`);
  page.pipe(out).pipe(page);
  page.on('error', () => out.destroy());
  out.on('error', () => page.destroy());
});
relay.listen(PROXY_PORT, '127.0.0.1');

let endCurrent = null;

// One connection is one session. Everything the browser remembers, sign-ins
// included, is in `profile`, which is in memory and deleted when it ends.
function startSession(room) {
  endCurrent?.();
  const profile = fs.mkdtempSync('/tmp/session-');
  const child = spawn('/usr/lib/chromium/chromium', [
    '--headless=new',
    '--remote-debugging-pipe', `--user-data-dir=${profile}`, `--disk-cache-dir=${profile}/cache`, '--disk-cache-size=100000000',
    // Its own sandbox needs rights that containers don't have. This container takes its place.
    '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-3d-apis',
    `--proxy-server=http://127.0.0.1:${PROXY_PORT}`, '--proxy-bypass-list=<-loopback>',
    '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--no-first-run', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-breakpad',
    '--disable-features=Translate,MediaRouter,OptimizationHints', '--password-store=basic',
    // The part that records the sound, and the permission to do so without a click.
    `--load-extension=${SOUND}`, `--allowlisted-extension-id=${SOUND_ID}`,
    '--window-size=1280,800', '--lang=en-US', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], detached: true, env: { HOME: profile, TMPDIR: profile, LANG: 'C.UTF-8' } });
  try {
    os.setPriority(child.pid, 5); // the videos come first
  } catch {}

  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    if (endCurrent === end) endCurrent = null;
    room.destroy();
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {}
    const wipe = () => fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    if (child.exitCode !== null || child.signalCode) wipe();
    else child.once('exit', wipe);
  };
  endCurrent = end;
  child.on('error', end);
  child.on('exit', end);
  child.stdio[3].on('error', end);
  child.stdio[4].on('error', end);
  room.on('close', end);
  room.pipe(child.stdio[3]);
  child.stdio[4].pipe(room);
}

const socket = `${LINK}/browser.sock`;
fs.rmSync(socket, { force: true });
const server = net.createServer((room) => {
  room.on('error', () => {});
  // The room also connects just to see whether this container is there.
  room.once('readable', () => room.readableLength && startSession(room));
});
server.listen(socket, () => console.log('The shared web browser is ready.'));

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    endCurrent?.();
    fs.rmSync(socket, { force: true });
    process.exit(0);
  });
}
