// The security log and the list of banned addresses.
import fs from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { config } from './config.js';
import { db, save } from './store.js';

const HOUR = 60 * 60 * 1000;

// ---------- addresses ----------

const HOME = /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:|0:0:0:0::\/64$)/i;
export const isHome = (address) => HOME.test(address.replace(/^::ffff:/i, ''));

// One IPv6 visitor usually controls a whole /64 block, so that counts as one.
export function addressKey(raw) {
  const address = raw.trim().replace(/^::ffff:(?=\d+\.)/i, '').replace(/%.*$/, '');
  if (isIP(address) !== 6) return address;
  const [head, tail = ''] = address.split('::');
  const left = head.split(':').filter(Boolean);
  const right = tail.split(':').filter(Boolean);
  const zeros = address.includes('::') ? Array(Math.max(0, 8 - left.length - right.length)).fill('0') : [];
  const groups = [...left, ...zeros, ...right].slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, ''));
  return `${groups.join(':')}::/64`;
}

// Always the real connection, never a header, which visitors can make up.
export const clientAddress = (req) => addressKey(req.socket.remoteAddress || '');

// ---------- log ----------
// Entries: { at, level: 'info' | 'alert', address, text, count }

const file = path.join(config.logDir, 'security.log');
const older = path.join(config.logDir, 'security.old.log');
const MAX_BYTES = 2_000_000; // two files of this size at most
const KEEP = 1000;
const REPEAT_MS = 10 * 60 * 1000;

const entries = [];
const recent = new Map(); // what repeats -> its entry
let bytes = 0;

const parse = (line) => {
  try {
    return [JSON.parse(line)];
  } catch {
    return [];
  }
};

export function startLog() {
  fs.mkdirSync(config.logDir, { recursive: true });
  for (const f of [older, file]) {
    if (fs.existsSync(f)) entries.push(...fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).flatMap(parse));
  }
  entries.splice(0, Math.max(0, entries.length - KEEP));
  bytes = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  setInterval(() => {
    for (const [key, entry] of recent) if (Date.now() - entry.at > REPEAT_MS) forget(key, entry);
  }, 60_000).unref();
}

function write(entry) {
  try {
    if (bytes > MAX_BYTES) {
      fs.renameSync(file, older);
      bytes = 0;
    }
    const line = `${JSON.stringify(entry)}\n`;
    fs.appendFileSync(file, line, { mode: 0o600 });
    bytes += Buffer.byteLength(line);
  } catch (err) {
    console.error('Could not write the security log:', err.message);
  }
}

function forget(key, entry) {
  recent.delete(key);
  if (entry.count > 1) write({ ...entry, count: 1, at: entry.last, text: `${entry.text} (${entry.count} times in total)` });
}

// `repeat` names a kind of event. The same kind from the same address within
// ten minutes is counted on one entry, so an attack can't flood the log.
export function logEvent(level, address, text, repeat = '') {
  // Text from strangers: drop control and direction characters, and keep it short.
  const clean = text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '?').slice(0, 240);
  const now = Date.now();
  const key = `${address}|${repeat}`;
  const known = repeat && recent.get(key);
  if (known && now - known.at < REPEAT_MS) {
    known.count++;
    known.last = now;
    return;
  }
  if (known) forget(key, known);
  const entry = { at: now, level, address, text: clean, count: 1 };
  entries.push(entry);
  if (entries.length > KEEP) entries.shift();
  write(entry);
  if (!repeat) return;
  if (recent.size > 2000) forget(...recent.entries().next().value);
  recent.set(key, entry);
}

// Writes down the counts that are still running, before the server stops.
export function finishLog() {
  for (const [key, entry] of [...recent]) forget(key, entry);
}

export const logEntries = () => entries.slice(-500).reverse();

export function logAsText() {
  const lines = [older, file].filter((f) => fs.existsSync(f)).flatMap((f) => fs.readFileSync(f, 'utf8').split('\n').flatMap(parse));
  return lines.map((e) => [
    new Date(e.at).toISOString(), e.level === 'alert' ? 'SUSPICIOUS' : 'ok', e.address || '-', e.text,
  ].join('\t')).join('\n');
}

// ---------- bans ----------

const LENGTHS = [HOUR, 24 * HOUR, 7 * 24 * HOUR, 30 * 24 * HOUR];
const LENGTH_NAMES = ['1 hour', '1 day', '1 week', '30 days'];
const LIMITS = { attempt: 10, probe: 40 }; // within an hour
const REMEMBER_MS = 60 * 24 * HOUR; // how long earlier bans count
const MAX_BANS = 5000;

const strikes = new Map(); // `kind|address` -> { count, until }
let onBan = () => {};
export const whenBanned = (fn) => (onBan = fn);

export function isBanned(address) {
  const ban = Object.hasOwn(db.bans, address) ? db.bans[address] : null;
  return Boolean(ban && (ban.until === null || ban.until > Date.now()));
}

export const listBans = () => Object.entries(db.bans)
  .filter(([address]) => isBanned(address))
  .map(([address, { at, until, why }]) => ({ address, at, until, why }))
  .sort((a, b) => b.at - a.at);

// Counts a wrong password or code ('attempt') or a hunt for pages that don't
// exist ('probe'). Returns true if that led to a ban.
export function strike(kind, address) {
  if (isHome(address) || !address) return false;
  if (isBanned(address)) return true;
  const key = `${kind}|${address}`;
  const now = Date.now();
  const s = strikes.get(key);
  if (!s || s.until < now) {
    if (strikes.size > 20_000) strikes.delete(strikes.keys().next().value);
    strikes.set(key, { count: 1, until: now + HOUR });
    return false;
  }
  if (++s.count < LIMITS[kind]) return false;
  strikes.delete(key);
  const times = db.bans[address]?.times ?? 0;
  const step = Math.min(times, LENGTHS.length - 1);
  const why = kind === 'attempt' ? 'Too many wrong passwords or codes' : 'Searched for pages that don’t exist';
  addBan(address, { at: now, until: now + LENGTHS[step], why, times: times + 1 });
  logEvent('alert', address, `Banned for ${LENGTH_NAMES[step]}: ${why.toLowerCase()}`);
  return true;
}
export const forgive = (address) => strikes.delete(`attempt|${address}`);

function addBan(address, ban) {
  const all = Object.keys(db.bans);
  // Manual, permanent bans are never pushed out by a flood of automatic ones.
  if (all.length >= MAX_BANS) delete db.bans[all.find((a) => db.bans[a].until !== null)];
  db.bans[address] = ban;
  save();
  onBan(address);
}

// `hours` null means until it is lifted.
export function banByHand(typed, hours) {
  if (!isIP(typed.trim().replace(/\/64$/, ''))) return 'Enter an IP address like 203.0.113.7.';
  const address = addressKey(typed.replace(/\/64$/, ''));
  if (isHome(address)) return 'That is an address on your home network, which can’t be banned.';
  addBan(address, {
    at: Date.now(), until: hours ? Date.now() + hours * HOUR : null, why: 'Banned by the admin', times: db.bans[address]?.times ?? 0,
  });
  logEvent('info', address, 'Banned by the admin');
  return null;
}

export function liftBan(address) {
  if (!Object.hasOwn(db.bans, address)) return;
  delete db.bans[address];
  for (const kind of Object.keys(LIMITS)) strikes.delete(`${kind}|${address}`);
  save();
  logEvent('info', address, 'Ban lifted by the admin');
}

// Ended bans are kept for a while, so that a repeat offender gets a longer one.
setInterval(() => {
  const now = Date.now();
  for (const [address, { until }] of Object.entries(db.bans)) {
    if (until !== null && until + REMEMBER_MS < now) delete db.bans[address];
  }
  for (const [key, s] of strikes) if (s.until < now) strikes.delete(key);
}, 10 * 60 * 1000).unref();
