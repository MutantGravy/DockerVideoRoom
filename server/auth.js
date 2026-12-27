// People, passwords, invite codes and sessions.
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import zxcvbn from 'zxcvbn';
import { db, save } from './store.js';

const scrypt = promisify(crypto.scrypt);
const DAY = 24 * 60 * 60 * 1000;

// The admin page and the room have separate sessions, so signing in to one
// never opens the other. The cookie names differ because browsers share
// cookies between ports of the same address.
const SCOPES = {
  room: { cookie: 'room_session', ms: 30 * DAY },
  admin: { cookie: 'admin_session', ms: DAY },
};

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const key = (name) => name.trim().toLowerCase();

// ---------- people ----------

const findUser = (name) => (Object.hasOwn(db.users, key(name)) ? db.users[key(name)] : null);

export const setupDone = () => Object.values(db.users).some((u) => u.admin && u.hash);
export const isAdmin = (name) => Boolean(findUser(name)?.admin);
export const userExists = (name) => Boolean(findUser(name));
export const validName = (name) => /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,29}$/u.test(name);

// Only for new passwords. Old ones are stored as fingerprints and can't be judged.
export function passwordProblem(password, name) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 200) return 'Use at least 12 characters for the password.';
  const squeeze = (s) => s.toLowerCase().replace(/[\s._-]/g, '');
  if (squeeze(name).length > 2 && squeeze(password).includes(squeeze(name))) return 'Don’t use the username in the password.';
  // Knows common passwords, words, names, dates and keyboard patterns. 3 of 4 means
  // that even somebody who tries millions of guesses doesn't get there.
  if (zxcvbn(password.slice(0, 72), [name, db.settings.roomName]).score < 3) {
    return 'That password is easy to guess. Try four unrelated words, such as an animal, a colour, a place and a tool.';
  }
  return null;
}

const inviteWorks = (invite) => Boolean(invite) && (invite.expires === null || invite.expires > Date.now());

export function listUsers() {
  return Object.values(db.users).map((u) => ({
    name: u.name,
    admin: Boolean(u.admin),
    status: u.hash ? 'active' : inviteWorks(u.invite) ? 'invited' : 'expired',
    expires: u.hash ? null : u.invite?.expires ?? null,
  }));
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { salt, hash: (await scrypt(password, salt, 32)).toString('hex') };
}

// Returns false if somebody else finished setup first, or the name is taken.
export async function createAdmin(name, password) {
  const secret = await hashPassword(password);
  if (setupDone() || findUser(name)) return false;
  db.users[key(name)] = { name: name.trim(), admin: true, ...secret };
  save();
  return true;
}

export async function changePassword(name, password) {
  const secret = await hashPassword(password);
  Object.assign(findUser(name), secret);
  save();
}

export function setAdmin(name, admin) {
  const user = findUser(name);
  if (admin) user.admin = true;
  else delete user.admin;
  save();
}

export function removeUser(name) {
  delete db.users[key(name)];
  save();
}

// Lets setup run again, for an admin who forgot the password.
export function forgetAdmin() {
  for (const [id, u] of Object.entries(db.users)) if (u.admin) delete db.users[id];
  save();
}

// Returns the person's account name, or null.
export async function checkPassword(name, password) {
  const user = findUser(name);
  const { salt = 'no-such-user', hash: expected } = user ?? {};
  const hash = await scrypt(password, salt, 32);
  if (!expected || user.hash !== expected) return null;
  return crypto.timingSafeEqual(hash, Buffer.from(expected, 'hex')) ? user.name : null;
}

// ---------- invite codes ----------
// Only a fingerprint of the code is stored, so it can be shown just once.

const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I
const plainCode = (code) => code.toUpperCase().replace(/[^A-Z0-9]/g, '');

// Creates the person if needed. Any old password and session stops working.
// `days` 0 makes a code that never expires.
export function inviteUser(name, days) {
  const code = Array.from(crypto.randomBytes(12), (b) => LETTERS[b % 32]).join('');
  const user = findUser(name) ?? { name: name.trim() };
  delete user.salt;
  delete user.hash;
  user.invite = { hash: sha(code), expires: days ? Date.now() + days * DAY : null };
  db.users[key(name)] = user;
  save();
  return { name: user.name, code: code.match(/.{4}/g).join('-'), expires: user.invite.expires };
}

function findInvited(code) {
  const hash = sha(plainCode(code));
  return Object.values(db.users).find((u) => u.invite?.hash === hash && inviteWorks(u.invite)) ?? null;
}
export const invitedName = (code) => findInvited(code)?.name ?? null;

// Uses the code up and sets the password. Returns the name, or null.
export async function acceptInvite(code, password) {
  if (!findInvited(code)) return null;
  const secret = await hashPassword(password);
  const user = findInvited(code); // it may have been used or replaced meanwhile
  if (!user) return null;
  delete user.invite;
  Object.assign(user, secret);
  save();
  return user.name;
}

// ---------- guessing ----------

// Slows down password guessing. Every attempt is counted before the password is
// checked, so sending many at once doesn't help. A correct password gives the
// attempt back.
const LIMITS = {
  pair: { max: 10, ms: 5 * 60 * 1000 }, // one address trying one name
  address: { max: 40, ms: 15 * 60 * 1000 }, // one address trying many names
  name: { max: 200, ms: 60 * 60 * 1000 }, // many addresses trying one name
};
const attempts = new Map(); // key -> { count, until }

const attemptKeys = (name, address) => [
  ['pair', `pair|${address}|${key(name).slice(0, 60)}`],
  ['address', `address|${address}`],
  ['name', `name|${key(name).slice(0, 60)}`],
];

// Returns false when the attempt must be refused.
export function allowAttempt(name, address) {
  const now = Date.now();
  const keys = attemptKeys(name, address);
  for (const [kind, id] of keys) {
    const a = attempts.get(id);
    if (a && a.until > now && a.count >= LIMITS[kind].max) return false;
  }
  for (const [kind, id] of keys) {
    const a = attempts.get(id);
    if (a && a.until > now) a.count++;
    else attempts.set(id, { count: 1, until: now + LIMITS[kind].ms });
  }
  return true;
}

export function attemptSucceeded(name, address) {
  for (const [kind, id] of attemptKeys(name, address)) {
    const a = attempts.get(id);
    if (kind === 'pair') attempts.delete(id);
    else if (a) a.count--;
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [id, a] of attempts) if (a.until <= now) attempts.delete(id);
}, 60_000).unref();

// ---------- sessions ----------

function cookieToken(req, scope) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const [k, v] = part.trim().split('=');
    if (k === SCOPES[scope].cookie) return v;
  }
  return null;
}

function setCookie(req, res, scope, token, ms) {
  const secure = req.socket.encrypted ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${SCOPES[scope].cookie}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${ms / 1000}${secure}`,
  );
}

export function openSession(req, res, name, scope) {
  const now = Date.now();
  for (const [id, s] of Object.entries(db.sessions)) if (s.expires < now) delete db.sessions[id];
  const token = crypto.randomBytes(32).toString('base64url');
  // Remembering the password's hash signs the session out when it changes.
  const { ms } = SCOPES[scope];
  db.sessions[sha(token)] = { user: name, scope, expires: now + ms, credential: findUser(name).hash };
  save();
  setCookie(req, res, scope, token, ms);
  return sha(token);
}

export function closeSession(req, res, scope) {
  const token = cookieToken(req, scope);
  if (token) delete db.sessions[sha(token)];
  save();
  setCookie(req, res, scope, '', 0);
}

// Returns { name, admin, sessionId } or null.
export function currentUser(req, scope) {
  const token = cookieToken(req, scope);
  if (!token) return null;
  const sessionId = sha(token);
  if (!sessionValid(sessionId) || (db.sessions[sessionId].scope ?? 'room') !== scope) return null;
  const { user } = db.sessions[sessionId];
  return { name: user, admin: isAdmin(user), sessionId };
}

export function sessionValid(sessionId) {
  const s = Object.hasOwn(db.sessions, sessionId) ? db.sessions[sessionId] : null;
  return Boolean(s && s.expires > Date.now() && s.credential && s.credential === findUser(s.user)?.hash);
}
