// Uploads arrive in pieces, so a dropped connection costs one piece, not the
// whole file, and proxies that limit request size do not get in the way.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { config } from './config.js';
import { HttpError } from './http.js';
import { addVideo } from './room.js';
import { db, save } from './store.js';

// id -> { id, title, size, received, addedBy, touched }. Kept with the room's
// data, so a big upload carries on after the server restarts.
const { uploads } = db;
const busy = new Set();
const IDLE_MS = 6 * 60 * 60 * 1000;
const partFile = (id) => path.join(config.uploadDir, `${id}.part`);

export function freeSpace() {
  const disk = fs.statfsSync(config.uploadDir);
  return disk.bavail * disk.bsize;
}

// The original and the converted copy exist side by side until conversion ends,
// so uploads and videos still on their way need room as well.
function spokenFor() {
  let bytes = 0;
  for (const up of Object.values(uploads)) bytes += up.size - up.received + up.size;
  for (const v of db.videos) if (v.status === 'waiting' || v.status === 'converting') bytes += v.size;
  return bytes;
}

export async function beginUpload(user, { name, size }) {
  if (typeof name !== 'string' || !Number.isSafeInteger(size) || size <= 0) {
    throw new HttpError(400, 'That file is empty or could not be read.');
  }
  const { maxUploadGB } = db.settings;
  if (size > maxUploadGB * 1024 ** 3) {
    throw new HttpError(413, `Videos can be up to ${maxUploadGB} GB.`);
  }
  if (freeSpace() - spokenFor() < size * 2) {
    const gb = (bytes) => Math.max(0, bytes / 1024 ** 3).toFixed(1);
    throw new HttpError(507, `The server is short of disk space. This video needs about ${gb(size * 2)} GB while it is converted, `
      + `and ${gb(freeSpace() - spokenFor())} GB is available.`);
  }
  const id = crypto.randomUUID();
  const base = name.split(/[\\/]/).pop().trim();
  const title = base.replace(/\.[a-z0-9]{1,5}$/i, '').slice(0, 200) || 'Untitled video';
  await fs.promises.writeFile(partFile(id), '');
  uploads[id] = { id, title, size, received: 0, addedBy: user.name, touched: Date.now() };
  save();
  return { id, received: 0, chunkBytes: config.chunkBytes };
}

function find(user, id) {
  const up = Object.hasOwn(uploads, id) ? uploads[id] : null;
  if (!up || up.addedBy !== user.name) throw new HttpError(404, 'This upload has expired. Please start it again.');
  return up;
}

export const uploadStatus = (user, id) => ({ received: find(user, id).received });

export async function receiveChunk(user, id, offset, req) {
  const up = find(user, id);
  if (busy.has(id) || offset !== up.received) {
    throw new HttpError(409, 'Out of step', { received: up.received, busy: busy.has(id) });
  }
  const length = Number(req.headers['content-length']);
  if (!(length > 0) || length > config.chunkBytes || offset + length > up.size) {
    throw new HttpError(400, 'That piece of the file has the wrong size.');
  }
  busy.add(id);
  up.touched = Date.now();
  try {
    await pipeline(req, fs.createWriteStream(partFile(id), { flags: 'r+', start: offset }));
    up.received = offset + length;
    save();
  } finally {
    // An interrupted piece is simply written again from the same offset.
    busy.delete(id);
    up.touched = Date.now();
  }
  if (up.received === up.size) {
    delete uploads[id];
    addVideo(up);
    return { received: up.received, done: true };
  }
  return { received: up.received };
}

export function cancelUpload(user, id) {
  const up = find(user, id);
  delete uploads[up.id];
  fs.rm(partFile(up.id), { force: true }, () => {});
}

export function startUploads() {
  for (const f of fs.readdirSync(config.uploadDir)) {
    const known = f.endsWith('.part') && Object.hasOwn(uploads, f.slice(0, -5));
    if (/\.(part|converting)$/.test(f) && !known) fs.rmSync(path.join(config.uploadDir, f), { recursive: true, force: true });
  }
  for (const up of Object.values(uploads)) {
    const size = fs.statSync(partFile(up.id), { throwIfNoEntry: false })?.size;
    if (size === undefined) delete uploads[up.id];
    else up.received = Math.min(up.received, size);
  }
  setInterval(() => {
    for (const up of Object.values(uploads)) {
      if (busy.has(up.id) || Date.now() - up.touched < IDLE_MS) continue;
      delete uploads[up.id];
      save();
      fs.rm(partFile(up.id), { force: true }, () => {});
    }
  }, 10 * 60 * 1000).unref();
}
