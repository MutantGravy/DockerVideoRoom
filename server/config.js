// Fixed values. Everything a person can choose is set on the admin page and
// kept in the data folder (see `settings` in store.js).
import os from 'node:os';
import path from 'node:path';

const dataDir = path.resolve(process.env.DATA_DIR || './data');

export const config = {
  dataDir,
  uploadDir: path.join(dataDir, 'uploads'),
  videoDir: path.join(dataDir, 'videos'),
  logDir: path.join(dataDir, 'logs'),
  tlsDir: path.join(dataDir, 'tls'),
  toolsDir: path.join(dataDir, 'tools'),
  cookiesFile: path.join(dataDir, 'youtube-cookies.txt'),
  dbFile: path.join(dataDir, 'room.json'),
  resetFile: path.join(dataDir, 'reset-admin'),
  linkDir: process.env.LINK_DIR || '/link', // shared with the browser's container
  portFile: path.join(os.tmpdir(), 'watch-room-admin-port'),
  chunkBytes: 16 * 1024 * 1024,
  chatLimit: 500,
};
