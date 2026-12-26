// Everything the room remembers lives in one JSON file, written atomically.
// A plain file is used instead of a database because database locking is
// unreliable on folders shared from Windows into a container.
import fs from 'node:fs';
import { config } from './config.js';

const empty = {
  // lowercased name -> { name, admin?, salt?, hash?, invite?: { hash, expires } }
  // An invite whose `expires` is null works until it is used or replaced.
  // Without a hash the person has no password and needs their invite code.
  users: {},
  sessions: {}, // sha256(token) -> { user, scope, expires, credential }
  settings: { roomName: 'Watch Room', address: '', maxUploadGB: 10, maxHeight: 1080, httpPort: 8080, httpsPort: 8443, inviteDays: 7 }, // inviteDays 0: codes never expire
  bans: {}, // address -> { at, until, why, times }, see security.js
  letsencrypt: { domain: '', auto: false, lastTry: 0 },
  uploads: {}, // unfinished uploads, see uploads.js
  videos: [], // playlist order
  chat: [],
  playback: { videoId: null, playing: false, position: 0, ended: false },
};

function load() {
  for (const dir of [config.dataDir, config.uploadDir, config.videoDir, config.tlsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (!fs.existsSync(config.dbFile)) return structuredClone(empty);
  // A damaged file throws here on purpose: starting empty would overwrite it.
  const saved = JSON.parse(fs.readFileSync(config.dbFile, 'utf8'));
  return { ...structuredClone(empty), ...saved, settings: { ...empty.settings, ...saved.settings } };
}

export const db = load();

let timer = null;

export function saveNow() {
  clearTimeout(timer);
  timer = null;
  const tmp = `${config.dbFile}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(db), { mode: 0o600 });
    fs.renameSync(tmp, config.dbFile);
  } catch (err) {
    console.error('Could not save room data:', err.message);
    timer = setTimeout(saveNow, 5000);
  }
}

export function save() {
  timer ??= setTimeout(saveNow, 300);
}
