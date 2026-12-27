// The admin page: first-run setup, room settings, users and the certificate.
// Plain HTTP for the home network only. Never forward this port.
import http from 'node:http';
import { isIP } from 'node:net';
import * as auth from './auth.js';
import { adminBrowser, browserStatus } from './browser.js';
import { handler, HttpError, json, readJson, sendPage, startTimeouts } from './http.js';
import { letsEncryptStatus, requestCertificate, stopRenewing } from './letsencrypt.js';
import { dropStaleSessions, rolesChanged } from './room.js';
import {
  changePorts, confirmAdminPort, portStatus, readPort, readPorts,
} from './ports.js';
import {
  banByHand, clientAddress, isHome, liftBan, listBans, logAsText, logEntries, logEvent,
} from './security.js';
import { freeSpace } from './space.js';
import { db, save } from './store.js';
import { installCertificate, tlsInfo } from './tls.js';
import { lookForUpdates, removeTool, toolStatus, updateTool } from './tools.js';
import { cookieStatus, removeCookies, saveCookies, youtubeProblem } from './youtube.js';

const PAGES = {
  '/': 'admin.html',
  '/admin.js': 'admin.js',
  '/style.css': 'style.css',
  '/font.woff2': 'font.woff2',
  '/font-LICENSE.txt': 'font-LICENSE.txt',
  '/icon.svg': 'icon.svg',
};

// A second line of defence in case the port gets forwarded or proxied after all.
function fromHomeNetwork(req) {
  const forwarded = (req.headers['x-forwarded-for'] || '').split(',').map((a) => a.trim()).filter(Boolean);
  return [req.socket.remoteAddress || '', ...forwarded].every(isHome);
}

// Other websites must not be able to use a browser on the home network to get
// here. Setup needs no password, so it only answers to addresses that a
// website can't point at this server.
function checkOrigin(req) {
  const { origin, host = '' } = req.headers;
  if (origin && origin !== `http://${host}`) throw new HttpError(403, 'Open the admin page directly.');
}
function checkSetupHost(req) {
  const host = (req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (isIP(host) || !host.includes('.') || /\.(local|lan|home|internal|home\.arpa)$/i.test(host)) return;
  throw new HttpError(403, 'For setup, open this page using the server’s IP address.');
}

const status = (me) => ({
  me,
  settings: db.settings,
  users: auth.listUsers(),
  certificate: tlsInfo(),
  letsencrypt: letsEncryptStatus(),
  freeGB: freeSpace() / 1024 ** 3,
  ports: portStatus(),
  bans: listBans(),
  tools: toolStatus(),
  youtube: { cookies: cookieStatus(), problem: youtubeProblem() },
  browser: browserStatus(),
});

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

// A port typed as part of the address counts as the outside port.
function readAddress(value, portValue) {
  const outsidePort = readPort(portValue ?? db.settings.outsidePort);
  const typed = text(value, 300);
  if (!typed) return { address: '', outsidePort };
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(typed) ? typed : `https://${typed}`);
    if (url.protocol === 'https:' && url.hostname) {
      return { address: `https://${url.hostname}`, outsidePort: url.port ? readPort(url.port) : outsidePort };
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
  }
  throw new HttpError(400, 'Enter the room’s web address like https://watch.example.com');
}

function readUploadLimit(value) {
  const gb = Number(value);
  if (!(gb >= 1 && gb <= 500)) throw new HttpError(400, 'The largest video can be 1 to 500 GB.');
  return gb;
}

// How long new codes work. The choice is remembered for the next one.
function readInviteDays(value) {
  const days = Number(value ?? db.settings.inviteDays);
  if (!Number.isInteger(days) || days < 0 || days > 3650) throw new HttpError(400, 'Codes can last 1 to 3650 days, or never expire.');
  db.settings.inviteDays = days;
  return days;
}

async function setup(req, res) {
  checkSetupHost(req);
  if (auth.setupDone()) throw new HttpError(409, 'Setup is already finished. Reload this page and sign in.');
  const body = await readJson(req);
  const username = text(body.username, 100);
  if (!auth.validName(username)) throw new HttpError(400, NAME_HELP);
  const problem = auth.passwordProblem(body.password, username);
  if (problem) throw new HttpError(400, problem);
  if (auth.userExists(username)) throw new HttpError(400, 'Someone in the room already has that username. Choose another.');
  const maxUploadGB = readUploadLimit(body.maxUploadGB);
  await changePorts(readPorts(body));
  if (!(await auth.createAdmin(username, body.password))) {
    throw new HttpError(409, 'Setup is already finished. Reload this page and sign in.');
  }
  db.settings.maxUploadGB = maxUploadGB;
  if (text(body.roomName, 60)) db.settings.roomName = text(body.roomName, 60);
  save();
  auth.openSession(req, res, username, 'admin');
  logEvent('info', clientAddress(req), `Setup finished. ${username} is the admin`);
  json(res, 200, status(username));
}
const NAME_HELP = 'Use 1 to 30 letters, numbers, spaces, dots or dashes for the username.';

async function login(req, res) {
  const { username, password } = await readJson(req);
  if (typeof username !== 'string' || typeof password !== 'string' || username.length > 100 || password.length > 200) {
    throw new HttpError(400, 'Bad request');
  }
  // Counted apart from the room, so guessing out there can't lock this page.
  const attempt = `admin page ${username}`;
  const address = `admin page ${clientAddress(req)}`;
  if (!auth.allowAttempt(attempt, address)) throw new HttpError(429, 'Too many wrong passwords. Wait a few minutes and try again.');
  const name = await auth.checkPassword(username, password);
  if (!name || !auth.isAdmin(name)) {
    logEvent('alert', clientAddress(req), 'Wrong sign-in on the admin page', 'admin sign-in');
  }
  if (!name || !auth.isAdmin(name)) throw new HttpError(401, 'That isn’t an admin’s username and password.');
  auth.attemptSucceeded(attempt, address);
  auth.openSession(req, res, name, 'admin');
  logEvent('info', clientAddress(req), `${name} signed in to the admin page`);
  json(res, 200, status(name));
}

async function saveSettings(body) {
  const roomName = text(body.roomName, 60);
  const maxUploadGB = readUploadLimit(body.maxUploadGB);
  const maxHeight = Number(body.maxHeight);
  const maxListVideos = Number(body.maxListVideos);
  if (!roomName) throw new HttpError(400, 'Give the room a name.');
  if (!Number.isInteger(maxListVideos) || maxListVideos < 1 || maxListVideos > 500) {
    throw new HttpError(400, 'Choose between 1 and 500 videos per YouTube playlist.');
  }
  if (![720, 1080, 1440, 2160].includes(maxHeight)) throw new HttpError(400, 'Choose a video size from the list.');
  const address = readAddress(body.address, body.outsidePort);
  await changePorts(readPorts(body));
  Object.assign(db.settings, { roomName, ...address, maxUploadGB, maxHeight, maxListVideos });
  save();
}

// One site per line. Whatever else is in a pasted address is dropped.
function readSites(value) {
  const lines = String(value ?? '').split(/[\s,]+/).filter(Boolean);
  if (lines.length > 200) throw new HttpError(400, 'List up to 200 sites.');
  return [...new Set(lines.map((line) => {
    let host = '';
    try {
      host = new URL(/^https?:\/\//i.test(line) ? line : `https://${line}`).hostname.replace(/^(\*\.|www\.)/, '').replace(/\.$/, '');
    } catch {}
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || isIP(host)) throw new HttpError(400, `“${line.slice(0, 60)}” isn’t a site name like example.com.`);
    return host;
  }))];
}

async function route(req, res) {
  const { pathname } = new URL(req.url, 'http://admin');
  const { method } = req;
  if (pathname === '/health') return json(res, 200, { ok: true });
  if (!fromHomeNetwork(req)) {
    logEvent('alert', clientAddress(req), 'Tried to open the admin page from outside. Check that your router doesn’t forward its port', 'outside');
    throw new HttpError(403, 'The admin page only works on the home network.');
  }
  confirmAdminPort(req);
  if (sendPage(req, res, PAGES, pathname)) return;
  checkOrigin(req);

  const call = `${method} ${pathname}`;
  if (call === 'POST /api/setup') return setup(req, res);
  if (call === 'POST /api/login') return login(req, res);

  const user = auth.currentUser(req, 'admin');
  if (!user?.admin) {
    const first = !auth.setupDone() && { setup: true, maxUploadGB: db.settings.maxUploadGB, freeGB: freeSpace() / 1024 ** 3, ports: portStatus() };
    return json(res, 401, { error: 'Please sign in.', ...first });
  }

  switch (call) {
    case 'GET /api/status':
      lookForUpdates();
      break;
    case 'POST /api/logout':
      auth.closeSession(req, res, 'admin');
      return json(res, 200, {});
    case 'POST /api/settings':
      await saveSettings(await readJson(req));
      break;
    case 'POST /api/certificate': {
      if (letsEncryptStatus().working) throw new HttpError(409, 'A Let’s Encrypt certificate is being requested. Wait for it to finish.');
      const { files, passphrase } = await readJson(req, 2_000_000);
      if (!Array.isArray(files) || !files.length || files.length > 10 || !files.every((f) => typeof f === 'string')) {
        throw new HttpError(400, 'Choose the certificate and key files.');
      }
      installCertificate(files.map((f) => Buffer.from(f, 'base64')), text(passphrase, 500));
      stopRenewing();
      logEvent('info', clientAddress(req), 'The admin installed a certificate');
      break;
    }
    case 'GET /api/log':
      return json(res, 200, { entries: logEntries(), bans: listBans(), browser: browserStatus() });
    case 'GET /api/log/download':
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="watch-room-security-log.txt"',
        'Cache-Control': 'no-store',
      });
      return res.end(logAsText());
    case 'POST /api/bans': {
      const { address, hours } = await readJson(req);
      const problem = banByHand(text(address, 60), Number(hours) > 0 ? Math.min(Number(hours), 24 * 365) : null);
      if (problem) throw new HttpError(400, problem);
      break;
    }
    case 'POST /api/bans/remove':
      liftBan(text((await readJson(req)).address, 60));
      break;
    case 'POST /api/letsencrypt': {
      const { domain, agree } = await readJson(req);
      if (agree !== true) throw new HttpError(400, 'Agree to the Let’s Encrypt terms first.');
      await requestCertificate(text(domain, 300));
      break;
    }
    case 'POST /api/tools/update': {
      const name = text((await readJson(req)).name, 20);
      const address = clientAddress(req);
      updateTool(name, (version) => logEvent('info', address, `The admin updated ${name} to version ${version}`));
      break;
    }
    case 'POST /api/tools/remove': {
      const name = text((await readJson(req)).name, 20);
      removeTool(name);
      logEvent('info', clientAddress(req), `The admin removed the downloaded ${name}`);
      break;
    }
    case 'POST /api/cookies':
      saveCookies((await readJson(req, 2_000_000)).text);
      logEvent('info', clientAddress(req), 'The admin uploaded YouTube cookies');
      break;
    case 'POST /api/cookies/remove':
      removeCookies();
      logEvent('info', clientAddress(req), 'The admin deleted the YouTube cookies');
      break;
    case 'POST /api/browser/start':
      adminBrowser.start(user.name, clientAddress(req));
      break;
    case 'POST /api/browser/close':
      adminBrowser.close(user.name);
      break;
    case 'POST /api/browser/owner':
      adminBrowser.moveTo(text((await readJson(req)).id, 100), clientAddress(req));
      break;
    case 'POST /api/browser/sites':
      db.settings.browserSites = readSites((await readJson(req)).sites);
      save();
      break;
    case 'POST /api/password': {
      const { current, password } = await readJson(req);
      const attempt = `admin page ${user.name}`;
      const address = `admin page ${clientAddress(req)}`;
      if (!auth.allowAttempt(attempt, address)) throw new HttpError(429, 'Too many wrong passwords. Wait a few minutes and try again.');
      if (typeof current !== 'string' || !(await auth.checkPassword(user.name, current))) {
        throw new HttpError(400, 'The current password is wrong.');
      }
      auth.attemptSucceeded(attempt, address);
      const problem = auth.passwordProblem(password, user.name);
      if (problem) throw new HttpError(400, problem);
      await auth.changePassword(user.name, password);
      auth.openSession(req, res, user.name, 'admin');
      dropStaleSessions();
      break;
    }
    case 'POST /api/users': {
      const body = await readJson(req);
      const name = text(body.username, 100);
      if (!auth.validName(name)) throw new HttpError(400, NAME_HELP);
      if (auth.userExists(name)) throw new HttpError(400, 'That username is already taken.');
      const invite = auth.inviteUser(name, readInviteDays(body.days));
      logEvent('info', clientAddress(req), `The admin created an invite for ${name}`);
      return json(res, 200, { ...status(user.name), invite });
    }
    case 'POST /api/users/admin': {
      const body = await readJson(req);
      const name = text(body.username, 100);
      const person = auth.listUsers().find((u) => u.name === name);
      if (!person) throw new HttpError(404, 'That user no longer exists.');
      // Whoever is here stays an admin, so there is always one left.
      if (name === user.name) throw new HttpError(400, 'Another admin has to do that for you.');
      if (person.status !== 'active') throw new HttpError(400, `${name} has to use their invite code first.`);
      const admin = body.admin === true;
      auth.setAdmin(name, admin);
      rolesChanged();
      logEvent('info', clientAddress(req), admin ? `${user.name} made ${name} an admin` : `${user.name} made ${name} a normal user again`);
      break;
    }
    case 'POST /api/users/reset':
    case 'POST /api/users/remove': {
      const body = await readJson(req);
      const name = text(body.username, 100);
      if (!auth.userExists(name)) throw new HttpError(404, 'That user no longer exists.');
      if (name.toLowerCase() === user.name.toLowerCase()) throw new HttpError(400, 'Change your own password further down this page.');
      if (auth.isAdmin(name)) throw new HttpError(400, `${name} is an admin. Press “Not an admin” first.`);
      const invite = pathname.endsWith('reset') ? auth.inviteUser(name, readInviteDays(body.days)) : undefined;
      if (!invite) auth.removeUser(name);
      dropStaleSessions();
      logEvent('info', clientAddress(req), invite ? `The admin reset the password of ${name}` : `The admin removed ${name}`);
      return json(res, 200, { ...status(user.name), invite });
    }
    default:
      throw new HttpError(404, 'Not found');
  }
  json(res, 200, status(user.name));
}

const server = http.createServer(handler(route));
startTimeouts(server);

// Takes new connections. The port itself is opened in ports.js.
export const acceptAdmin = (socket) => server.emit('connection', socket);
