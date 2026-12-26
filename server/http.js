// Small helpers shared by the admin page and the room.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from './store.js';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    Object.assign(this, { status, extra });
  }
}

export function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

export async function readJson(req, limit = 16_384) {
  // Other websites can't send this type here without the browser asking first.
  if (!/^application\/json\b/.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Bad request');
  let body = '';
  req.setEncoding('utf8');
  for await (const part of req) {
    body += part;
    if (body.length > limit) throw new HttpError(413, 'That is too large.');
  }
  try {
    const value = JSON.parse(body);
    if (value && typeof value === 'object') return value;
  } catch {}
  throw new HttpError(400, 'Bad request');
}

const TYPES = {
  txt: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml',
  woff2: 'font/woff2',
};

// `pages` maps an address to a file in the public folder.
export function sendPage(req, res, pages, pathname) {
  if (!Object.hasOwn(pages, pathname) || !['GET', 'HEAD'].includes(req.method)) return false;
  const file = pages[pathname];
  const ext = file.split('.').pop();
  let body = fs.readFileSync(path.join(publicDir, file));
  if (ext === 'html') {
    const name = db.settings.roomName.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
    body = body.toString().replaceAll('{{ROOM_NAME}}', () => name);
  }
  res.writeHead(200, { 'Content-Type': TYPES[ext], 'Cache-Control': ext === 'woff2' ? 'max-age=604800' : 'no-cache' });
  res.end(body);
  return true;
}

// Wraps a route with common headers and error handling.
export const handler = (route) => (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; media-src 'self' blob:; worker-src 'self' blob:; frame-ancestors 'self'",
  );
  route(req, res).catch((err) => {
    if (res.headersSent || res.destroyed) return res.destroy();
    if (err instanceof HttpError) return json(res, err.status, { error: err.message, ...err.extra });
    if (!req.destroyed) console.error(err);
    json(res, 500, { error: 'Something went wrong on the server.' });
  });
};

// Node only starts closing stalled connections once a server listens. Here the
// ports are opened separately (see ports.js), so it has to be told.
export const startTimeouts = (server) => server.emit('listening');
