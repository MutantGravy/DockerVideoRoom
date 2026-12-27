// How much disk space there is, and how much of it is already promised.
import fs from 'node:fs';
import { config } from './config.js';
import { db } from './store.js';

export function freeSpace() {
  const disk = fs.statfsSync(config.uploadDir);
  return disk.bavail * disk.bsize;
}

// The original and the converted copy exist side by side until conversion ends,
// so uploads and videos still on their way need room as well.
export function spareSpace(except) {
  let bytes = freeSpace();
  for (const up of Object.values(db.uploads)) bytes -= up.size - up.received + up.size;
  for (const v of db.videos) {
    if (v.id === except) continue;
    if (v.status === 'waiting' || v.status === 'converting') bytes -= v.size;
    if (v.status === 'downloading') bytes -= v.size * (2 - v.progress);
  }
  return bytes;
}
