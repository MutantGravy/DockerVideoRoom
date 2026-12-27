// The room itself, served over HTTPS. This is the port to open to the internet,
// so nothing here can manage users, settings or certificates.
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { config } from './config.js';
import * as auth from './auth.js';
import { handler, json, readJson, sendPage, startTimeouts } from './http.js';
import { interceptChecks } from './letsencrypt.js';
import { addYoutube, clearPlaylist, dropStaleSessions, handleUpgrade, moveSession } from './room.js';
import {
  addressKey, clientAddress, forgive, isBanned, logEvent, strike, whenBanned,
} from './security.js';
import { currentTls, onTlsChange } from './tls.js';
import { beginUpload, cancelAllUploads, cancelUpload, receiveChunk, uploadStatus } from './uploads.js';

const PAGES = {
  '/': 'index.html',
  '/app.js': 'app.js',
  '/style.css': 'style.css',
  '/hls.js': 'hls.js',
  '/sound.js': 'sound.js',
  '/hls-LICENSE.txt': 'hls-LICENSE.txt',
  '/font.woff2': 'font.woff2',
  '/font-LICENSE.txt': 'font-LICENSE.txt',
  '/icon.svg': 'icon.svg',
};

const MEDIA_TYPES = {
  mp4: 'video/mp4',
  m4s: 'video/mp4',
  m3u8: 'application/vnd.apple.mpegurl',
  vtt: 'text/vtt; charset=utf-8',
  json: 'application/json',
  webp: 'image/webp',
};

function sendMedia(req, res, id, name) {
  const file = path.join(config.videoDir, id, name);
  let size;
  try {
    size = fs.statSync(file).size;
  } catch {
    return json(res, 404, { error: 'Not found' });
  }
  const headers = {
    'Content-Type': MEDIA_TYPES[name.split('.').pop()],
    'Accept-Ranges': 'bytes',
    // The list of sizes grows when lighter versions are ready.
    'Cache-Control': name === 'master.m3u8' ? 'no-cache' : 'private, max-age=86400',
  };
  let start = 0;
  let end = size - 1;
  let status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    if (m[1]) {
      start = Number(m[1]);
      if (m[2]) end = Math.min(end, Number(m[2]));
    } else {
      start = Math.max(0, size - Number(m[2]));
    }
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      return res.end();
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

const TOO_MANY = 'Too many wrong tries. Wait a while and try again.';

function refuseBlocked(res, address, what) {
  logEvent('alert', address, `Blocked after too many wrong ${what}`, `blocked ${what}`);
  strike('attempt', address);
  json(res, 429, { error: TOO_MANY });
}

async function login(req, res) {
  const { username, password } = await readJson(req);
  if (typeof username !== 'string' || typeof password !== 'string' || username.length > 100 || password.length > 200) {
    return json(res, 400, { error: 'Bad request' });
  }
  const address = clientAddress(req);
  if (!auth.allowAttempt(username, address)) return refuseBlocked(res, address, 'passwords');
  const name = await auth.checkPassword(username, password);
  if (!name) {
    // An unknown name isn't written down: people sometimes type their password there.
    const who = auth.userExists(username) ? `for ${username.trim()}` : 'with an unknown username';
    logEvent('alert', address, `Wrong sign-in ${who}`, `sign-in ${who}`);
    if (strike('attempt', address)) return json(res, 429, { error: TOO_MANY });
    return json(res, 401, { error: 'That username and password don’t match.' });
  }
  auth.attemptSucceeded(username, address);
  forgive(address);
  auth.openSession(req, res, name, 'room');
  logEvent('info', address, `${name} signed in`);
  json(res, 200, { name });
}

// First called with only the code, to greet the person by name, and then with
// the password they chose, which uses the code up and signs them in.
async function invite(req, res) {
  const { code, password } = await readJson(req);
  if (typeof code !== 'string' || code.length > 60) return json(res, 400, { error: 'Bad request' });
  const address = clientAddress(req);
  const attempt = `invite code from ${address}`;
  if (!auth.allowAttempt(attempt, address)) return refuseBlocked(res, address, 'invite codes');
  const invited = auth.invitedName(code);
  if (!invited) {
    logEvent('alert', address, 'Wrong or used invite code', 'invite');
    if (strike('attempt', address)) return json(res, 429, { error: TOO_MANY });
    return json(res, 401, { error: 'That invite code isn’t valid. It may have been used or have expired. Ask for a new one.' });
  }
  auth.attemptSucceeded(attempt, address);
  if (password === undefined) return json(res, 200, { name: invited });
  const problem = auth.passwordProblem(password, invited);
  if (problem) return json(res, 400, { error: problem });
  const name = await auth.acceptInvite(code, password);
  if (!name) return json(res, 401, { error: 'That invite code was just used. Ask for a new one.' });
  forgive(address);
  auth.openSession(req, res, name, 'room');
  logEvent('info', address, `${name} used their invite code and created a password`);
  json(res, 200, { name });
}

// People change their own password here. Their other devices are signed out,
// because every session belongs to the password it was opened with.
async function changePassword(req, res, user) {
  const { current, password } = await readJson(req);
  if (typeof current !== 'string' || current.length > 200) return json(res, 400, { error: 'Enter your current password.' });
  const address = clientAddress(req);
  if (!auth.allowAttempt(user.name, address)) return refuseBlocked(res, address, 'passwords');
  if (!(await auth.checkPassword(user.name, current))) {
    logEvent('alert', address, `Wrong current password while changing it, for ${user.name}`, `change ${user.name}`);
    if (strike('attempt', address)) return json(res, 429, { error: TOO_MANY });
    return json(res, 400, { error: 'The current password is wrong.' });
  }
  auth.attemptSucceeded(user.name, address);
  const problem = password === current ? 'Choose a password you haven’t used here before.' : auth.passwordProblem(password, user.name);
  if (problem) return json(res, 400, { error: problem });
  await auth.changePassword(user.name, password);
  forgive(address);
  // This device stays connected, under its new session.
  moveSession(user.sessionId, auth.openSession(req, res, user.name, 'room'));
  logEvent('info', address, `${user.name} changed their password`);
  json(res, 200, {});
  dropStaleSessions();
}

// Browsers ask for these by themselves.
const HARMLESS = /^\/(favicon\.ico|robots\.txt|apple-touch-icon.*\.png|\.well-known\/.*|sitemap\.xml)$/;

function notFound(req, res, pathname, signedIn) {
  if (!signedIn && !HARMLESS.test(pathname)) {
    const address = clientAddress(req);
    logEvent('alert', address, `Asked for a page that doesn’t exist: ${req.method} ${pathname.slice(0, 120)}`, 'probe');
    strike('probe', address);
  }
  json(res, 404, { error: 'Not found' });
}

async function route(req, res) {
  const url = new URL(req.url, 'https://room');
  const { pathname } = url;
  const { method } = req;

  if (sendPage(req, res, PAGES, pathname)) return;
  if (pathname === '/api/login' && method === 'POST') return login(req, res);
  if (pathname === '/api/invite' && method === 'POST') return invite(req, res);

  const user = auth.currentUser(req, 'room');
  const known = /^\/(api\/(me|logout|password|playlist|youtube|uploads(\/[0-9a-f-]{36})?)|media\/.*)$/.test(pathname);
  if (!known) return notFound(req, res, pathname, Boolean(user));
  if (!user) return json(res, 401, { error: 'Please sign in.' });

  if (pathname === '/api/me' && method === 'GET') return json(res, 200, { name: user.name, admin: user.admin });
  if (pathname === '/api/password' && method === 'POST') return changePassword(req, res, user);
  if (pathname === '/api/playlist' && method === 'DELETE') {
    if (!user.admin) return json(res, 403, { error: 'Only the admin can clear the playlist.' });
    cancelAllUploads();
    clearPlaylist(user);
    return json(res, 200, {});
  }
  if (pathname === '/api/logout' && method === 'POST') {
    auth.closeSession(req, res, 'room');
    dropStaleSessions();
    return json(res, 200, {});
  }

  let m = /^\/media\/([0-9a-f-]{36})\/([a-z0-9]+\.(?:mp4|m4s|m3u8|vtt|json|webp))$/.exec(pathname);
  if (m && (method === 'GET' || method === 'HEAD')) return sendMedia(req, res, m[1], m[2]);

  if (pathname === '/api/youtube' && method === 'POST') {
    const { link, whole } = await readJson(req);
    return json(res, 200, addYoutube(user, link, whole));
  }
  if (pathname === '/api/uploads' && method === 'POST') return json(res, 200, await beginUpload(user, await readJson(req)));
  m = /^\/api\/uploads\/([0-9a-f-]{36})$/.exec(pathname);
  if (m && method === 'GET') return json(res, 200, uploadStatus(user, m[1]));
  if (m && method === 'PUT') {
    return json(res, 200, await receiveChunk(user, m[1], Number(url.searchParams.get('offset')), req));
  }
  if (m && method === 'DELETE') {
    cancelUpload(user, m[1]);
    return json(res, 200, {});
  }
  json(res, 404, { error: 'Not found' });
}

// Returns the function that takes new connections. The ports themselves are
// opened in ports.js.
export function createRoomServer() {
  const server = https.createServer(currentTls(), handler(route));
  server.requestTimeout = 15 * 60 * 1000; // slow connections need time per piece
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    handleUpgrade(req, socket, head);
  });
  server.on('tlsClientError', (err, socket) => {
    const address = addressKey(socket.remoteAddress || '');
    if (address && err.code !== 'ECONNRESET') logEvent('info', address, 'A connection that wasn’t proper HTTPS', 'tls');
  });
  server.on('clientError', (err, socket) => {
    const address = addressKey(socket.remoteAddress || '');
    if (address && String(err.code).startsWith('HPE_')) {
      logEvent('alert', address, 'Sent something that isn’t a web request', 'junk');
      strike('probe', address);
    }
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    else socket.destroy();
  });
  // A new certificate is used for new connections at once, without a restart.
  onTlsChange((tls) => server.setSecureContext(tls));
  startTimeouts(server);

  const open = new Set();
  whenBanned((address) => {
    // A moment's delay lets the last answer reach the visitor.
    setTimeout(() => {
      if (!isBanned(address)) return;
      for (const socket of open) if (addressKey(socket.remoteAddress || '') === address) socket.destroy();
    }, 500);
  });
  const accept = interceptChecks((socket) => server.emit('connection', socket));
  return (socket) => {
    if (isBanned(addressKey(socket.remoteAddress || ''))) return socket.destroy();
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    accept(socket);
  };
}
