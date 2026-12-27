// The shared browser has no network of its own. Every page it wants goes
// through here, and only addresses on the public internet are fetched, so that
// nobody in the room can use it to reach the home network or the admin page.
//
// The name is looked up here and the connection goes to exactly the address that
// was checked. Redirects are new requests, so they are checked as well.
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import net, { BlockList, isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';
import { db } from './store.js';

const PORTS = new Set([80, 443, 8080, 8443]);

// Everything that isn't the public IPv4 internet (IANA special-purpose list).
const special = new BlockList();
for (const range of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24',
  '192.0.2.0/24', '192.31.196.0/24', '192.52.193.0/24', '192.88.99.0/24', '192.168.0.0/16', '192.175.48.0/24',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
]) special.addSubnet(...range.split('/').map((part, i) => (i ? Number(part) : part)));

// Many routers answer on the home's public address too, when asked from inside.
// That address is found through the names under which people open the room.
const ownNames = new Set();
export function rememberOwnName(host) {
  const name = String(host || '').replace(/:\d+$/, '').toLowerCase();
  if (name && !name.startsWith('[') && ownNames.size < 20) ownNames.add(name);
}

let own = { at: 0, list: null };
async function ownAddresses() {
  if (Date.now() - own.at < 60_000) return own.list;
  const list = new BlockList();
  for (const a of Object.values(os.networkInterfaces()).flat()) {
    if (a.family === 'IPv4' && a.cidr) list.addSubnet(a.address, Number(a.cidr.split('/')[1]), 'ipv4');
  }
  const names = new Set(ownNames);
  try {
    names.add(new URL(db.settings.address).hostname);
  } catch {}
  await Promise.all([...names].map(async (name) => {
    const found = isIP(name) === 4 ? [name] : await dns.resolve4(name).catch(() => dns.lookup(name, { all: true, family: 4 }).then((l) => l.map((x) => x.address), () => []));
    for (const address of found) list.addAddress(address, 'ipv4');
  }));
  own = { at: Date.now(), list };
  return list;
}

const refuse = (code) => Object.assign(new Error(code), { code });

// Returns a public IPv4 address for the host, or throws. IPv6 is left out on
// purpose: devices at home often have public IPv6 addresses.
export async function publicAddress(host, port) {
  if (!PORTS.has(port)) throw refuse('BLOCKED');
  const name = host.replace(/\.$/, '');
  if (host.startsWith('[') || isIP(name) === 6) throw refuse('BLOCKED');
  let found;
  try {
    found = isIP(name) === 4 ? [{ address: name }] : await dns.lookup(name, { all: true, family: 4 });
  } catch {
    throw refuse('NOT_FOUND');
  }
  const mine = await ownAddresses();
  // One private address among public ones is a trick, so all of them have to be fine.
  if (!found.length || found.some(({ address }) => isIP(address) !== 4 || special.check(address) || mine.check(address))) throw refuse('BLOCKED');
  refusedLately.delete(host);
  return found[0].address;
}

const refusedLately = new Map(); // host -> code
export const refusal = (host) => refusedLately.get(host);
function remember(host, err) {
  refusedLately.delete(host);
  refusedLately.set(host, err.code);
  if (refusedLately.size > 50) refusedLately.delete(refusedLately.keys().next().value);
}

const target = (text) => {
  const m = /^(\[[0-9a-f:.]+\]|[^:/?#@\s]+):(\d{1,5})$/i.exec(text);
  return m && { host: m[1].toLowerCase(), port: Number(m[2]) };
};

const server = http.createServer(async (req, res) => {
  const fail = (status, text) => {
    if (res.headersSent) return res.destroy();
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
    res.end(text);
  };
  let url;
  try {
    url = new URL(req.url);
  } catch {}
  if (url?.protocol !== 'http:') return fail(400, 'Bad request');
  let address;
  try {
    address = await publicAddress(url.hostname, Number(url.port) || 80);
  } catch (err) {
    remember(url.hostname, err);
    return fail(403, err.code === 'NOT_FOUND' ? 'This site could not be found.' : 'This address can’t be opened in the shared browser.');
  }
  const headers = { ...req.headers, host: url.host };
  for (const name of Object.keys(headers)) if (/^(proxy-|connection$|keep-alive$|upgrade$)/.test(name)) delete headers[name];
  const out = http.request({ host: address, port: Number(url.port) || 80, method: req.method, path: url.pathname + url.search, headers, agent: false }, (reply) => {
    const back = { ...reply.headers };
    delete back.connection;
    delete back['keep-alive'];
    res.writeHead(reply.statusCode, back);
    reply.pipe(res);
    reply.on('error', () => res.destroy());
  });
  out.on('error', () => fail(502, 'The site didn’t answer.'));
  res.on('close', () => out.destroy());
  req.pipe(out);
});

server.on('connect', async (req, socket, head) => {
  socket.on('error', () => {});
  const to = target(req.url);
  if (!to) return socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  let address;
  try {
    address = await publicAddress(to.host, to.port);
  } catch (err) {
    remember(to.host, err);
    return socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
  }
  if (socket.destroyed) return;
  const out = net.connect(to.port, address);
  out.setTimeout(20_000, () => out.connecting && out.destroy());
  let open = false;
  out.on('connect', () => {
    open = true;
    socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
    if (head.length) out.write(head);
    out.pipe(socket).pipe(out);
  });
  out.on('error', () => (open ? socket.destroy() : socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')));
  out.on('close', () => socket.destroy());
  socket.on('close', () => out.destroy());
});
server.on('clientError', (_, socket) => socket.destroy());

export function startWebProxy() {
  const file = path.join(config.linkDir, 'proxy.sock');
  try {
    if (!fs.existsSync(config.linkDir)) return; // started without the browser's container
    fs.rmSync(file, { force: true });
    server.on('error', (err) => console.error('The shared browser has no way out:', err.message));
    server.listen(file);
  } catch (err) {
    console.error('The shared browser has no way out:', err.message);
  }
}
