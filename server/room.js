// The shared state of the room: who is here, what is playing, chat, playlist.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { browserActions, browserJoined, browserLeft, browserRoles, moveOwner, startBrowser, stopBrowser } from './browser.js';
import { config } from './config.js';
import { convert, lighterPlan, makeLighter } from './convert.js';
import { currentUser, isAdmin, sessionValid } from './auth.js';
import { HttpError } from './http.js';
import { clientAddress, logEvent } from './security.js';
import { db, save } from './store.js';
import { spareSpace } from './space.js';
import { onToolsChange } from './tools.js';
import { downloadVideo, readLink, readPlaylist, youtubeReady } from './youtube.js';
import { rememberOwnName } from './webproxy.js';

const clients = new Set(); // { ws, user: { name, admin, sessionId }, alive, recent }
const EMPTY_ROOM_GRACE_MS = 10_000;
const CHAT_GRACE_MS = 60_000;

const videoFolder = (id) => path.join(config.videoDir, id);
const sourceFile = (id) => path.join(config.uploadDir, `${id}.source`);
const findVideo = (id) => db.videos.find((v) => v.id === id);

// ---------- sending ----------

function send(client, msg) {
  if (client.ws.readyState === client.ws.OPEN) client.ws.send(JSON.stringify(msg));
}
function broadcast(msg) {
  for (const c of clients) send(c, msg);
}

const people = () => [...new Set([...clients].map((c) => c.user.name))].sort((a, b) => a.localeCompare(b));
const sendPeople = () => broadcast({ type: 'people', people: people() });
const sendPlaylist = () => broadcast({ type: 'playlist', videos: db.videos });

// The chat is never saved, and it is forgotten once everyone has left, so the
// next group doesn't see what the last one watched or wrote.
let chat = [];
let chatTimer = null;

// Nobody is sent what was said before they came. A visit belongs to one sign-in
// and outlasts a reload or a short dropout: session id -> { from, timer }.
const visits = new Map();
let chatCount = 0;

function startVisit(sessionId) {
  if (!visits.has(sessionId)) visits.set(sessionId, { from: chatCount, timer: null });
  const visit = visits.get(sessionId);
  clearTimeout(visit.timer);
  return chat.filter((m) => m.number > visit.from);
}
function endVisit(sessionId) {
  const visit = visits.get(sessionId);
  if (!visit || [...clients].some((c) => c.user.sessionId === sessionId)) return;
  clearTimeout(visit.timer);
  visit.timer = setTimeout(() => visits.delete(sessionId), CHAT_GRACE_MS);
}

function forgetChatWhenEmpty() {
  clearTimeout(chatTimer);
  // The grace period keeps the chat through a reload or a short dropout.
  if (!clients.size) chatTimer = setTimeout(() => (chat = []), CHAT_GRACE_MS);
}

function addChat(entry) {
  const msg = { id: crypto.randomUUID(), number: ++chatCount, at: Date.now(), ...entry };
  chat.push(msg);
  if (chat.length > config.chatLimit) chat.shift();
  broadcast({ type: 'chat', message: msg });
}
// Nobody is told about what happens while the room is empty.
const note = (text) => clients.size && addChat({ system: true, text });

// ---------- playback ----------
// The server owns the clock. `position` was true at `since`; while playing,
// the current position is worked out from the time that has passed.

const pb = db.playback;
pb.position = Number(pb.position) || 0;
// After a restart, hold the video until somebody is back in the room.
let resumeWhenJoined = pb.playing;
pb.playing = false;
let since = Date.now();
let endTimer = null;
let emptyTimer = null;

function currentPosition() {
  const duration = findVideo(pb.videoId)?.duration ?? 0;
  const pos = pb.playing ? pb.position + (Date.now() - since) / 1000 : pb.position;
  return Math.min(Math.max(0, pos), duration);
}

function playbackMessage() {
  return {
    type: 'playback',
    videoId: pb.videoId,
    playing: pb.playing,
    ended: pb.ended,
    position: currentPosition(),
    serverTime: Date.now(),
  };
}

function setPlayback(change, { quiet = false } = {}) {
  const position = change.position ?? currentPosition();
  Object.assign(pb, change, { position });
  since = Date.now();
  clearTimeout(endTimer);
  const video = findVideo(pb.videoId);
  if (pb.playing && video) {
    // A short grace lets slower viewers see the last moments.
    endTimer = setTimeout(videoEnded, Math.max(0, video.duration - position) * 1000 + 700);
  }
  save();
  if (!quiet) broadcast(playbackMessage());
}

// Positions are only saved on changes otherwise, so a restart would rewind.
setInterval(() => {
  if (pb.playing) setPlayback({}, { quiet: true });
}, 15_000).unref();

function playVideo(id) {
  resumeWhenJoined = clients.size === 0;
  setPlayback({ videoId: id, playing: clients.size > 0, position: 0, ended: false });
  dropOldFiles();
}

function neighbour(step) {
  const ready = db.videos.filter((v) => v.status === 'ready' || v.id === pb.videoId);
  const i = ready.findIndex((v) => v.id === pb.videoId);
  return i < 0 ? null : ready[i + step] ?? null;
}

function videoEnded() {
  const next = neighbour(1);
  if (next) playVideo(next.id);
  else setPlayback({ playing: false, ended: true, position: findVideo(pb.videoId)?.duration ?? 0 });
}

function roomMaybeEmpty() {
  clearTimeout(emptyTimer);
  if (clients.size) return;
  // The grace period keeps a page reload from pausing the video.
  emptyTimer = setTimeout(() => {
    if (clients.size || !pb.playing) return;
    resumeWhenJoined = true;
    setPlayback({ playing: false });
  }, EMPTY_ROOM_GRACE_MS);
}

// ---------- playlist and conversion ----------

let job = null; // { id, abort }

export function addVideo({ id, title, addedBy, size }) {
  fs.renameSync(path.join(config.uploadDir, `${id}.part`), sourceFile(id));
  db.videos.push({ id, title, addedBy, addedAt: Date.now(), size, status: 'waiting', progress: 0, duration: 0 });
  save();
  sendPlaylist();
  note(`${addedBy} added “${title}”`);
  convertNext();
}

// ---------- YouTube ----------

let fetching = null; // { id, abort }
const WAITING_EACH = 10;

// `whole` answers whether a link to a video inside a playlist means all of it.
// Without an answer the page is told to ask.
export function addYoutube(user, link, whole) {
  if (!youtubeReady()) throw new HttpError(409, 'YouTube links are switched off at the moment.');
  const { video: youtube, list } = readLink(link);
  if (youtube && list && typeof whole !== 'boolean') return { ask: true };
  if (list && (whole || !youtube)) return addList(user, list, youtube);
  const same = db.videos.find((v) => v.youtube === youtube && v.status !== 'failed');
  if (same) throw new HttpError(409, `“${same.title}” is already in the playlist.`);
  const pending = db.videos.filter((v) => v.addedBy === user.name && (v.status === 'queued' || v.status === 'downloading'));
  if (pending.length >= WAITING_EACH) throw new HttpError(429, `You already have ${WAITING_EACH} videos waiting. Add more when they are done.`);
  queueVideo(youtube, 'YouTube video', user.name);
  fetchNext();
  return {};
}

function queueVideo(youtube, title, addedBy, listId) {
  const video = {
    id: crypto.randomUUID(), youtube, title, addedBy, addedAt: Date.now(),
    size: 0, status: 'queued', progress: 0, duration: 0, listId,
  };
  db.videos.push(video);
  save();
  sendPlaylist();
  return video;
}

// ---------- YouTube playlists ----------
// A playlist waits in `db.lists` and hands over one video at a time, so that
// the room's own playlist only shows what is there or on its way.

const reading = new Map(); // list id -> AbortController
const STRANGE_FAILURES = 3; // in a row, before the rest of a playlist is given up

const listInfo = () => db.lists.map(({ id, addedBy, title, total, done, videos }) => ({ id, addedBy, title, total, done, reading: !videos }));
const sendLists = () => broadcast({ type: 'lists', lists: listInfo() });

function addList(user, youtube, start) {
  if (db.lists.some((l) => l.youtube === youtube)) throw new HttpError(409, 'That playlist is already being added.');
  if (db.lists.some((l) => l.addedBy === user.name)) {
    throw new HttpError(429, 'Your last playlist is still being added. Wait until it is done, or cancel the rest of it.');
  }
  // `done` counts every video that had its turn, `added` those that worked.
  const list = { id: crypto.randomUUID(), youtube, start, addedBy: user.name, title: '', videos: null, total: 0, done: 0, added: 0, failures: 0 };
  db.lists.push(list);
  save();
  sendLists();
  openList(list);
  return { list: true };
}

async function openList(list) {
  const abort = new AbortController();
  reading.set(list.id, abort);
  const folder = path.join(config.uploadDir, `${list.id}.youtube`);
  try {
    fs.rmSync(folder, { recursive: true, force: true });
    fs.mkdirSync(folder);
    const most = db.settings.maxListVideos;
    const found = await readPlaylist({ list: list.youtube, start: list.start }, most, folder, abort.signal);
    Object.assign(list, { title: found.title, videos: found.videos, total: found.videos.length });
    const limited = found.total > found.videos.length ? `, the first ${found.videos.length} of ${found.total}` : `, ${found.videos.length === 1 ? '1 video' : `${found.videos.length} videos`}`;
    note(`${list.addedBy} is adding the YouTube playlist “${list.title}”${limited}`);
  } catch (err) {
    if (!abort.signal.aborted) {
      console.error(`Could not read the YouTube playlist ${list.youtube}:`, err.message);
      endList(list, `The YouTube playlist could not be added. ${err.message}.`);
    }
  }
  reading.delete(list.id);
  // After a restart it is read again, see startRoom.
  if (shuttingDown) return;
  fs.rm(folder, { recursive: true, force: true, maxRetries: 3 }, (err) => err && console.error('Could not tidy up:', err.message));
  save();
  sendLists();
  fetchNext();
}

function endList(list, text) {
  const at = db.lists.indexOf(list);
  if (at < 0) return;
  db.lists.splice(at, 1);
  save();
  sendLists();
  note(text);
}

// The next video from a playlist that isn't in the room yet. Playlists take
// turns, so that a long one doesn't hold up the others.
function nextFromLists() {
  for (const list of [...db.lists]) {
    while (list.videos?.length) {
      const { youtube, title } = list.videos.shift();
      list.done++;
      const gone = /^\[(private|deleted) video\]$/i.test(title);
      if (gone || db.videos.some((v) => v.youtube === youtube && v.status !== 'failed')) continue;
      db.lists.splice(db.lists.indexOf(list), 1);
      db.lists.push(list);
      const video = queueVideo(youtube, title || 'YouTube video', list.addedBy, list.id);
      sendLists();
      return video;
    }
    if (list.videos) {
      const left = list.total - list.added;
      endList(list, `The YouTube playlist “${list.title}” is done. ${list.added} added${left ? `, ${left} left out because they were unavailable or already here` : ''}.`);
    }
  }
}

// One at a time, which is also what YouTube minds the least. Single videos go
// before the rest of a playlist.
async function fetchNext() {
  if (fetching || shuttingDown) return;
  const video = db.videos.find((v) => v.status === 'queued') ?? nextFromLists();
  if (!video) return;
  const abort = new AbortController();
  fetching = { id: video.id, abort };
  Object.assign(video, { status: 'downloading', progress: 0 });
  sendPlaylist();
  const list = db.lists.find((l) => l.id === video.listId);
  const folder = path.join(config.uploadDir, `${video.id}.youtube`);
  let named = Boolean(video.listId); // the playlist was announced as a whole
  let lastSent = 0;
  try {
    fs.rmSync(folder, { recursive: true, force: true });
    fs.mkdirSync(folder);
    const file = await downloadVideo(video, folder, abort.signal, ({ title, size }) => {
      Object.assign(video, { title: title || video.title, size });
      save();
      sendPlaylist();
      if (!named) note(`${video.addedBy} added “${video.title}” from YouTube`);
      named = true;
    }, (progress) => {
      video.progress = progress;
      if (Date.now() - lastSent < 700) return;
      lastSent = Date.now();
      broadcast({ type: 'progress', id: video.id, progress });
    });
    fs.renameSync(file, sourceFile(video.id));
    Object.assign(video, { status: 'waiting', progress: 0, size: fs.statSync(sourceFile(video.id)).size });
    if (list) Object.assign(list, { added: list.added + 1, failures: 0 });
  } catch (err) {
    if (!abort.signal.aborted) {
      console.error(`Could not get ${video.youtube} from YouTube:`, err.message);
      if (list) skipFromList(list, video, err);
      else {
        Object.assign(video, { status: 'failed', error: err.message });
        note(`“${video.title}” could not be added. ${err.message}.`);
      }
    }
  }
  // After a restart the download starts again, see startRoom.
  if (shuttingDown) return;
  fs.rm(folder, { recursive: true, force: true, maxRetries: 3 }, (err) => err && console.error('Could not tidy up:', err.message));
  fetching = null;
  save();
  sendPlaylist();
  convertNext();
  fetchNext();
}

function skipFromList(list, video, err) {
  db.videos.splice(db.videos.indexOf(video), 1);
  list.failures = err.strange ? list.failures + 1 : 0;
  if (err.endsList || list.failures >= STRANGE_FAILURES) {
    endList(list, `The YouTube playlist “${list.title}” stopped after ${list.added} of ${list.total} videos. ${err.message}.`);
  } else note(`Skipped “${video.title}”. ${err.message}.`);
}

async function convertNext() {
  if (job) return;
  const video = db.videos.find((v) => v.status === 'waiting');
  if (!video) return;
  const abort = new AbortController();
  job = { id: video.id, abort };
  video.status = 'converting';
  video.progress = 0;
  sendPlaylist();
  const tmp = path.join(config.uploadDir, `${video.id}.converting`);
  let lastSent = 0;
  try {
    fs.mkdirSync(tmp, { recursive: true });
    const info = await convert(sourceFile(video.id), tmp, abort.signal, (progress) => {
      video.progress = progress;
      if (Date.now() - lastSent < 700) return;
      lastSent = Date.now();
      broadcast({ type: 'progress', id: video.id, progress });
    });
    fs.renameSync(tmp, videoFolder(video.id));
    Object.assign(video, info, { status: 'ready', progress: 1 });
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (!abort.signal.aborted) {
      console.error(`Could not convert "${video.title}":`, err.message);
      video.status = 'failed';
      video.error = err.message === 'NO_VIDEO'
        ? 'There is no video in this file'
        : /No space left/i.test(err.message)
          ? 'The server ran out of disk space'
          : 'This file could not be read as a video';
      note(`“${video.title}” could not be added. ${video.error}.`);
    }
  }
  // When the server is shutting down the source is kept, to try again later.
  if (shuttingDown) return;
  fs.rmSync(sourceFile(video.id), { force: true });
  job = null;
  save();
  sendPlaylist();
  if (video.status === 'ready' && findVideo(video.id)) {
    // Start it right away unless something is already on the screen.
    if (!findVideo(pb.videoId) || pb.ended) playVideo(video.id);
  }
  convertNext();
  lightenNext();
}

function removeVideo(video) {
  if (video.id === pb.videoId) {
    const next = neighbour(1);
    if (next) playVideo(next.id);
    else setPlayback({ videoId: null, playing: false, position: 0, ended: false });
  }
  discard(video);
  sendPlaylist();
  lightenNext();
}

// Takes a video off the playlist, stops any work on it and deletes its files.
function discard(video) {
  db.videos.splice(db.videos.indexOf(video), 1);
  save();
  if (fetching?.id === video.id) fetching.abort.abort();
  if (lightening?.id === video.id) lightening.abort.abort();
  postponed.clear();
  if (job?.id === video.id) job.abort.abort();
  else fs.rmSync(sourceFile(video.id), { force: true });
  fs.rm(videoFolder(video.id), { recursive: true, force: true, maxRetries: 3 }, (err) => err && console.error('Could not delete video:', err.message));
}

export function clearPlaylist(user) {
  // The chat names videos too. Pages empty theirs and stop their own uploads when they hear this.
  chat = [];
  broadcast({ type: 'cleared' });
  resumeWhenJoined = false;
  setPlayback({ videoId: null, playing: false, position: 0, ended: false });
  for (const abort of reading.values()) abort.abort();
  db.lists.splice(0);
  for (const video of [...db.videos]) discard(video);
  save();
  sendLists();
  sendPlaylist();
  note(`${user.name} cleared the playlist and the chat`);
}

// ---------- lighter versions for slow connections ----------
// Made one at a time in the background. `lighter` is missing until a video has
// had its turn, and an empty list means that it needs none.

let lightening = null; // { id, abort }

async function lightenNext() {
  if (lightening || shuttingDown) return;
  const waiting = db.videos.filter((v) => v.status === 'ready' && !v.lighter && !postponed.has(v.id));
  // What people are watching matters most, then what they added last.
  const video = waiting.find((v) => v.id === pb.videoId) ?? waiting.at(-1);
  if (!video) return;
  const abort = new AbortController();
  lightening = { id: video.id, abort };
  const tmp = path.join(config.uploadDir, `${video.id}.lighter`);
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp);
    const { sizes, bytes } = await lighterPlan(videoFolder(video.id), video.file, abort.signal);
    if (sizes.length && spareSpace() < bytes + 2e9) {
      postponed.add(video.id);
    } else if (!sizes.length) {
      video.lighter = [];
    } else {
      const lighter = await makeLighter(videoFolder(video.id), tmp, video, sizes, abort.signal);
      // Someone may still be watching the old file, so it goes later.
      if (video.file === 'video.mp4') Object.assign(video, { file: 'master.m3u8', oldFile: 'video.mp4' });
      video.lighter = lighter;
    }
  } catch (err) {
    if (!abort.signal.aborted) {
      console.error(`No lighter version of "${video.title}":`, err.message);
      postponed.add(video.id);
    }
  }
  if (shuttingDown) return;
  fs.rmSync(tmp, { recursive: true, force: true });
  if (abort.signal.aborted) fs.rm(videoFolder(video.id), { recursive: true, force: true, maxRetries: 3 }, () => {});
  lightening = null;
  save();
  if (video.lighter?.length) sendPlaylist();
  lightenNext();
}
const postponed = new Set(); // tried again after a restart or when space is freed

function dropOldFiles() {
  for (const v of db.videos) {
    if (!v.oldFile || v.id === pb.videoId) continue;
    fs.rmSync(path.join(videoFolder(v.id), v.oldFile), { force: true });
    delete v.oldFile;
  }
}

// ---------- messages from the page ----------

// Two people pressing Next at about the same time should move the room on
// once, not twice. `videoId` is what the person was watching when they pressed.
let lastSkip = { client: null, at: 0 };

function skip(client, msg, step) {
  if (msg.videoId !== pb.videoId) return;
  if (lastSkip.client !== client && Date.now() - lastSkip.at < 1000) return;
  const video = neighbour(step);
  if (!video) return;
  lastSkip = { client, at: Date.now() };
  playVideo(video.id);
}

const actions = {
  chat(client, msg) {
    const text = typeof msg.text === 'string' ? msg.text.trim().slice(0, 2000) : '';
    if (!text) return;
    const now = Date.now();
    client.recent = client.recent.filter((t) => now - t < 5000);
    if (client.recent.length >= 8) return send(client, { type: 'error', text: 'You are sending messages too fast.' });
    client.recent.push(now);
    addChat({ from: client.user.name, text });
  },
  play(_, msg) {
    if (msg.videoId !== pb.videoId || findVideo(pb.videoId)?.status !== 'ready') return;
    setPlayback(pb.ended ? { playing: true, ended: false, position: 0 } : { playing: true });
  },
  pause(_, msg) {
    if (msg.videoId === pb.videoId && pb.playing) setPlayback({ playing: false });
  },
  seek(_, msg) {
    const video = findVideo(pb.videoId);
    if (!video || msg.videoId !== pb.videoId || !Number.isFinite(msg.position)) return;
    const position = Math.min(Math.max(0, msg.position), video.duration);
    setPlayback({ position, ended: false, playing: pb.playing || pb.ended });
  },
  next(client, msg) {
    skip(client, msg, 1);
  },
  previous(client, msg) {
    skip(client, msg, -1);
  },
  select(client, msg) {
    const video = findVideo(msg.videoId);
    if (video?.status !== 'ready') return;
    playVideo(video.id);
    note(`${client.user.name} put on “${video.title}”`);
  },
  remove(client, msg) {
    const video = findVideo(msg.videoId);
    if (!video) return;
    if (!client.user.admin && video.addedBy !== client.user.name) {
      return send(client, { type: 'error', text: 'Only the person who added a video, or the admin, can remove it.' });
    }
    removeVideo(video);
    note(`${client.user.name} removed “${video.title}”`);
  },
  cancelList(client, msg) {
    const list = db.lists.find((l) => l.id === msg.listId);
    if (!list) return;
    if (!client.user.admin && list.addedBy !== client.user.name) {
      return send(client, { type: 'error', text: 'Only the person who added a playlist, or the admin, can cancel it.' });
    }
    reading.get(list.id)?.abort();
    endList(list, `${client.user.name} cancelled the rest of the YouTube playlist${list.title && ` “${list.title}”`}`);
    const underWay = db.videos.find((v) => v.listId === list.id && (v.status === 'queued' || v.status === 'downloading'));
    if (underWay) removeVideo(underWay);
  },
  ...browserActions,
  ping(client, msg) {
    send(client, { type: 'pong', sent: msg.sent, serverTime: Date.now() });
  },
};

// ---------- connections ----------

const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 });

export function handleUpgrade(req, socket, head) {
  const refuse = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
  const user = currentUser(req, 'room');
  let originHost = null;
  try {
    originHost = new URL(req.headers.origin).host;
  } catch {}
  if (!originHost || originHost !== req.headers.host) {
    logEvent('alert', clientAddress(req), 'Another website tried to connect to the room', 'origin');
    return refuse('403 Forbidden');
  }
  if (!user) return refuse('401 Unauthorized');
  rememberOwnName(req.headers.host);
  wss.handleUpgrade(req, socket, head, (ws) => join(ws, user, clientAddress(req)));
}

function join(ws, user, address) {
  const client = { ws, user, address, since: Date.now(), alive: true, recent: [] };
  clients.add(client);
  clearTimeout(emptyTimer);
  clearTimeout(chatTimer);
  if (resumeWhenJoined) {
    resumeWhenJoined = false;
    if (findVideo(pb.videoId)?.status === 'ready' && !pb.ended) setPlayback({ playing: true }, { quiet: true });
  }
  const seen = startVisit(user.sessionId);
  send(client, {
    type: 'welcome', me: { name: user.name, admin: user.admin },
    videos: db.videos, chat: seen, people: people(), playback: playbackMessage(), youtube: youtubeReady(), lists: listInfo(),
  });
  sendPeople();
  browserJoined(client);

  ws.on('pong', () => (client.alive = true));
  ws.on('error', () => {});
  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (msg && Object.hasOwn(actions, msg.type)) actions[msg.type](client, msg);
  });
  ws.on('close', () => {
    clients.delete(client);
    endVisit(client.user.sessionId);
    sendPeople();
    browserLeft();
    roomMaybeEmpty();
    forgetChatWhenEmpty();
  });
}

// Keeps a device connected when it gets a new session.
export function moveSession(from, to) {
  for (const c of clients) if (c.user.sessionId === from) c.user.sessionId = to;
  if (visits.has(from)) visits.set(to, { from: visits.get(from).from, timer: null });
  visits.delete(from);
  endVisit(to);
  moveOwner(from, to);
}

// Somebody became an admin on the admin page, or no longer is one.
export function rolesChanged() {
  for (const c of clients) {
    const { name } = c.user;
    c.user.admin = isAdmin(name);
    send(c, { type: 'me', me: { name, admin: c.user.admin } });
  }
  sendLists();
  browserRoles();
}

// Drops people whose connection died or whose account was changed or removed.
export function dropStaleSessions() {
  for (const c of clients) if (!sessionValid(c.user.sessionId)) c.ws.close(4001, 'signed out');
}
setInterval(() => {
  dropStaleSessions();
  for (const c of clients) {
    if (!c.alive) {
      c.ws.terminate();
      continue;
    }
    c.alive = false;
    c.ws.ping();
  }
}, 25_000).unref();

// ---------- starting and stopping ----------

let shuttingDown = false;

export function startRoom() {
  onToolsChange(() => broadcast({ type: 'youtube', on: youtubeReady() }));
  for (const v of db.videos) {
    if (v.status === 'downloading') v.status = 'queued';
    if (v.status === 'waiting' || v.status === 'converting') {
      const exists = fs.existsSync(sourceFile(v.id));
      v.status = exists ? 'waiting' : 'failed';
      if (!exists) v.error = 'The upload was lost. Please add it again';
    }
  }
  startBrowser({ clients, send, note, pause: () => pb.playing && setPlayback({ playing: false }) });
  dropOldFiles();
  save();
  convertNext();
  for (const list of db.lists) if (!list.videos) openList(list);
  fetchNext();
  lightenNext();
}

export function stopRoom() {
  // Remember that it was playing, so it carries on after a restart.
  Object.assign(pb, { position: currentPosition(), playing: pb.playing || resumeWhenJoined });
  clearTimeout(endTimer);
  shuttingDown = true;
  job?.abort.abort();
  fetching?.abort.abort();
  for (const abort of reading.values()) abort.abort();
  lightening?.abort.abort();
  stopBrowser();
  for (const c of clients) c.ws.close(1001, 'restarting');
}
