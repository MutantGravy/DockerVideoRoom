// The shared web browser: one page that everyone sees and one person at a time
// controls. The browser runs in a separate container (see browser/host.js) and
// is steered with the Chrome DevTools Protocol.
//
// Websites see the home's internet address, so a stolen room password must not
// be enough to use it: it can only be started from the admin page, which doesn't
// work from outside. The security log keeps the names of the sites and who had
// control, but never whole addresses or what people type.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { config } from './config.js';
import { HttpError } from './http.js';
import { logEvent } from './security.js';
import { db } from './store.js';
import { refusal } from './webproxy.js';

const WIDTH = 1280;
const HEIGHT = 800;
// The browser sends up to three pictures before it waits for an answer, so this
// makes about 12 a second.
const ANSWER_MS = 240;
const ADMIN_GONE_MS = 60_000;
const IDLE_MS = 30 * 60 * 1000;
const MOST_TABS = 8;
const SOUND_PAGE = 'chrome-extension://pfjdacjcmekkhaaanljgnjcdpifflagb/sound.html'; // see browser/sound
const file = path.join(config.linkDir, 'browser.sock');

let room = null; // { clients, send, note, pause }
let available = false;
let session = null;
let view = 'video'; // which tab the admin has everyone looking at
let adminTimer = null;

// ---------- what the pages are told ----------

const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
};

// A page without a title is called by its address, which not everyone may see.
const titleOf = ({ title, url }) => (title && !/^about:/.test(title) && !url.includes(title) ? title : hostOf(url)) || 'New tab';

// `owner` is one sign-in of an admin who was in the room when the browser was
// started. Somebody who signs in with that name later on only gets to watch,
// until the browser is moved to them on the admin page.
const isOwner = (client) => Boolean(session?.owner && client.user.sessionId === session.owner);
// With `everyone`, all who are in the room can steer, also those who come later.
const steers = (client) => session?.everyone || client.user.name === session?.controller && (session.controller !== session.admin || isOwner(client));
const whoSteers = (s) => (s.everyone ? 'Everyone' : s.controller);

// Addresses can contain sign-in codes, so only the person in control gets them
// whole. When that is everyone, only the admin does.
function describe(client) {
  if (!session) return { type: 'browser', available, view, open: false };
  const mine = steers(client);
  const whole = session.everyone ? isOwner(client) : mine;
  const show = (url) => (/^https?:/.test(url) ? (whole ? url : hostOf(url)) : '');
  const page = session.pages.get(session.active);
  return {
    type: 'browser', available, view, open: true, ready: session.ready, controller: session.controller, everyone: session.everyone, mine, owner: isOwner(client),
    url: show(page?.url ?? ''), loading: Boolean(page?.loading), dialog: session.dialog,
    tabs: [...session.pages].map(([id, p]) => ({ id, title: titleOf(p), active: id === session.active })),
  };
}

let telling = null;
function tell() {
  telling ??= setTimeout(() => {
    telling = null;
    for (const c of room.clients) room.send(c, describe(c));
  }, 50);
}
// With everyone in control, this only concerns the one who did something last.
const tellController = (msg) => {
  for (const c of room.clients) if (session?.everyone ? c === session.actor : steers(c)) room.send(c, msg);
};
const complain = (text) => tellController({ type: 'error', text });

// ---------- pictures ----------
// Whoever has a slow connection skips pictures instead of falling behind, but
// always gets the newest one in the end.

function showPicture(client, picture) {
  client.nextPicture = picture;
  if (client.sendingPicture || !client.watchingBrowser) return;
  const next = () => {
    const now = client.nextPicture;
    client.nextPicture = null;
    if (!now || !client.watchingBrowser || client.ws.readyState !== client.ws.OPEN) return void (client.sendingPicture = false);
    client.sendingPicture = true;
    client.ws.send(now, { binary: true }, () => next());
  };
  next();
}

// Sound can't wait, so whoever is too far behind misses some of it.
function sendSound(packet) {
  for (const c of watchers()) {
    if (c.wantsSound && c.ws.bufferedAmount < 400_000) c.ws.send(packet, { binary: true });
  }
}

const watchers = () => [...room.clients].filter((c) => c.watchingBrowser);

function updateScreencast() {
  const s = session;
  if (!s?.ready) return;
  const wanted = watchers().length ? s.active : null;
  if (s.casting === wanted) return;
  const before = s.pages.get(s.casting);
  if (before) s.call('Page.stopScreencast', {}, before.sessionId).catch(() => {});
  s.casting = wanted;
  const page = s.pages.get(wanted);
  if (page) {
    s.call('Page.startScreencast', { format: 'jpeg', quality: 80, maxWidth: WIDTH, maxHeight: HEIGHT, everyNthFrame: 1 }, page.sessionId).catch(() => {});
  }
}

// ---------- the connection to the browser ----------

function open(owner) {
  const socket = net.connect(file);
  const waiting = new Map(); // id -> { resolve, reject }
  let lastId = 0;
  const s = {
    controller: owner.user.name, admin: owner.user.name, owner: owner.user.sessionId, everyone: false, actor: null, holding: null, ready: false, pages: new Map(), active: null, casting: null, dialog: null, choices: null, picture: null,
    movesUnderWay: 0, lastUse: Date.now(),
    call(method, params = {}, sessionId) {
      return new Promise((resolve, reject) => {
        const id = ++lastId;
        waiting.set(id, { resolve, reject });
        socket.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
      });
    },
    end() {
      socket.destroy();
      for (const { reject } of waiting.values()) reject(new Error('The browser was closed'));
      waiting.clear();
    },
  };
  let parts = [];
  let size = 0;
  socket.on('data', (data) => {
    let from = 0;
    for (let at; (at = data.indexOf(0, from)) >= 0; from = at + 1) {
      parts.push(data.subarray(from, at));
      const text = Buffer.concat(parts).toString();
      parts = [];
      size = 0;
      if (session !== s) return;
      const msg = JSON.parse(text);
      if (msg.id) {
        const call = waiting.get(msg.id);
        waiting.delete(msg.id);
        if (msg.error) call?.reject(new Error(msg.error.message));
        else call?.resolve(msg.result);
      } else events[msg.method]?.(s, msg.params, msg.sessionId);
    }
    parts.push(data.subarray(from));
    size += data.length - from;
    if (size > 64e6) socket.destroy();
  });
  socket.on('error', () => {});
  socket.on('close', () => session === s && close('The shared browser stopped. The admin can open it again.'));
  return s;
}

async function start(owner) {
  const s = open(owner);
  session = s;
  tell();
  const giveUp = setTimeout(() => session === s && close('The shared browser didn’t start. Try again in a moment.'), 30_000);
  try {
    const { userAgent } = await s.call('Browser.getVersion');
    // It is steered by a person, so it introduces itself as an ordinary browser.
    s.userAgent = userAgent.replace('HeadlessChrome', 'Chrome');
    await s.call('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true });
    await s.call('Target.setDiscoverTargets', { discover: true });
    await s.call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    await s.call('Target.createTarget', { url: SOUND_PAGE, background: true });
  } catch (err) {
    if (session === s) close('The shared browser didn’t start. Try again in a moment.');
    console.error('Could not start the shared browser:', err.message);
  } finally {
    clearTimeout(giveUp);
  }
}

function close(text) {
  if (!session) return;
  const s = session;
  session = null;
  view = 'video';
  logEvent('info', '', 'The shared browser was closed');
  clearTimeout(adminTimer);
  adminTimer = null;
  s.end();
  for (const c of room.clients) c.nextPicture = null;
  tell();
  if (text) room.note(text);
}

const pageOf = (s, sessionId) => {
  for (const [id, page] of s.pages) if (page.sessionId === sessionId) return [id, page];
  return [];
};

function activate(s, id) {
  if (!s.pages.has(id)) return;
  s.active = id;
  s.dialog = s.pages.get(id).dialog ?? null;
  s.choices = null;
  s.call('Page.bringToFront', {}, s.pages.get(id).sessionId).catch(() => {});
  updateScreencast();
  tell();
}

// The page that records the sound is a tab nobody sees.
async function startSound(s, run, sessionId) {
  s.soundPage = sessionId;
  try {
    await Promise.all([run('Runtime.enable'), run('Runtime.addBinding', { name: 'sendSound' }), run('Runtime.runIfWaitingForDebugger')]);
    let state;
    for (let tries = 0; tries < 50 && !state; tries++) {
      await new Promise((r) => setTimeout(r, 200));
      // Fails while the page is still loading.
      const answer = await run('Runtime.evaluate', { expression: 'start()', awaitPromise: true, userGesture: true }).catch(() => null);
      state = answer?.result.value;
    }
    if (state !== 'running') throw new Error(`the recorder is ${state ?? 'not loading'}`);
  } catch (err) {
    if (session === s) console.error('The shared browser has no sound:', err.message);
  }
}

const events = {
  'Runtime.bindingCalled'(s, { name, payload }, sessionId) {
    if (sessionId !== s.soundPage || name !== 'sendSound') return;
    s.lastUse = Date.now(); // watching something counts as use
    sendSound(Buffer.from(payload, 'base64'));
  },
  async 'Target.attachedToTarget'(s, { sessionId, targetInfo }) {
    const run = (method, params) => s.call(method, params, sessionId);
    // Chromium keeps some hidden pages of its own.
    if (targetInfo.type !== 'page' || targetInfo.url.startsWith('chrome://')) {
      await run('Runtime.runIfWaitingForDebugger').catch(() => {});
      return;
    }
    if (targetInfo.url === SOUND_PAGE) return startSound(s, run, sessionId);
    if (s.pages.size >= MOST_TABS) {
      s.call('Target.closeTarget', { targetId: targetInfo.targetId }).catch(() => {});
      return complain(`There can be up to ${MOST_TABS} tabs. Close one first.`);
    }
    s.pages.set(targetInfo.targetId, { sessionId, url: targetInfo.url, title: targetInfo.title, loading: false });
    try {
      await Promise.all([
        run('Page.enable'),
        run('Emulation.setUserAgentOverride', { userAgent: s.userAgent }),
        run('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false }),
        run('Emulation.setFocusEmulationEnabled', { enabled: true }),
        run('Page.setInterceptFileChooserDialog', { enabled: true }),
        run('Fetch.enable', { patterns: [{ resourceType: 'Document' }] }),
        run('Runtime.runIfWaitingForDebugger'),
      ]);
    } catch {
      return; // it was closed straight away
    }
    if (session !== s) return;
    s.ready = true;
    activate(s, targetInfo.targetId);
  },
  'Target.targetDestroyed'(s, { targetId }) {
    if (!s.pages.delete(targetId)) return;
    if (!s.pages.size) s.call('Target.createTarget', { url: 'about:blank' }).catch(() => {});
    else if (s.active === targetId) activate(s, [...s.pages.keys()].at(-1));
    tell();
  },
  'Page.frameStartedLoading'(s, { frameId }) {
    const page = s.pages.get(frameId); // the main frame has the same ID as its page
    if (page) page.loading = true;
    tell();
  },
  'Page.frameStoppedLoading'(s, { frameId }) {
    const page = s.pages.get(frameId);
    if (page) page.loading = false;
    tell();
    readTitle(s);
  },
  'Page.frameNavigated'(s, { frame }) {
    const page = s.pages.get(frame.id);
    if (!page) return;
    s.choices = null;
    page.url = frame.unreachableUrl || frame.url;
    page.title = '';
    const opened = !frame.unreachableUrl && !refusal(hostOf(page.url).replace(/:\d+$/, ''));
    if (opened && /^https?:/.test(page.url)) logSite(s, hostOf(page.url));
    if (frame.unreachableUrl && frame.unreachableUrl === page.trying) return; // the next try is on its way
    if (frame.unreachableUrl || refusal(hostOf(page.url).replace(/:\d+$/, ''))) explain(page.url);
    tell();
    readTitle(s);
  },
  'Page.navigatedWithinDocument'(s, { frameId, url }) {
    const page = s.pages.get(frameId);
    if (page) page.url = url;
    tell();
  },
  // Pages have to be on the admin's list, if there is one. What such a page
  // loads for itself is let through, or most sites wouldn't work.
  'Fetch.requestPaused'(s, { requestId, request, frameId }, sessionId) {
    const stop = s.pages.has(frameId) && !onList(request.url);
    s.call(stop ? 'Fetch.failRequest' : 'Fetch.continueRequest', { requestId, ...(stop && { errorReason: 'BlockedByClient' }) }, sessionId).catch(() => {});
  },
  'Page.screencastFrame'(s, { data, sessionId: frame }, sessionId) {
    setTimeout(() => session === s && s.call('Page.screencastFrameAck', { sessionId: frame }, sessionId).catch(() => {}), ANSWER_MS);
    if (pageOf(s, sessionId)[0] !== s.active) return;
    s.picture = Buffer.from(data, 'base64');
    for (const c of watchers()) showPicture(c, s.picture);
  },
  'Page.javascriptDialogOpening'(s, { type, message, defaultPrompt }, sessionId) {
    const [id, page] = pageOf(s, sessionId);
    if (!page) return;
    if (type === 'beforeunload') return void s.call('Page.handleJavaScriptDialog', { accept: true }, sessionId).catch(() => {});
    page.dialog = { kind: type, text: message.slice(0, 1000), value: (defaultPrompt ?? '').slice(0, 1000) };
    if (id === s.active) s.dialog = page.dialog;
    tell();
  },
  'Page.javascriptDialogClosed'(s, _, sessionId) {
    const [id, page] = pageOf(s, sessionId);
    if (page) page.dialog = null;
    if (id === s.active) s.dialog = null;
    tell();
  },
  'Page.fileChooserOpened': () => complain('Files can’t be uploaded in the shared browser.'),
  'Browser.downloadWillBegin': () => complain('Files can’t be downloaded in the shared browser.'),
};

// Pages can change their title whenever they like, so it is also looked up regularly.
async function readTitle(s) {
  const page = s.pages.get(s.active);
  if (!page) return;
  try {
    const { currentIndex, entries } = await s.call('Page.getNavigationHistory', {}, page.sessionId);
    const { title } = entries[currentIndex];
    if (session !== s || title === page.title) return;
    page.title = title.slice(0, 200);
    tell();
  } catch {}
}

function onList(url) {
  const sites = db.settings.browserSites;
  const host = hostOf(url).replace(/:\d+$/, '');
  return !sites.length || !/^https?:/.test(url) || sites.some((s) => host === s || host.endsWith(`.${s}`));
}

function logSite(s, host, blocked = false) {
  const by = s.everyone ? s.actor : [...room.clients].find(steers);
  const text = blocked ? `Shared browser: ${host} was blocked` : `Shared browser: ${host} was opened`;
  const who = s.everyone ? `Everyone had control, and ${by?.user.name ?? 'nobody'} used it last` : `${s.controller} had control`;
  logEvent(blocked ? 'alert' : 'info', by?.address ?? '', `${text}. ${who}`, `browser ${blocked} ${host} ${who}`);
}

function explain(url) {
  const host = hostOf(url).replace(/:\d+$/, '');
  const why = refusal(host);
  if (session && (!onList(url) || why === 'BLOCKED')) logSite(session, host, true);
  complain(!onList(url) ? `${host} isn’t on the list of allowed sites. The admin can add it on the admin page.`
    : why === 'BLOCKED' ? `${host} can’t be opened. The shared browser only reaches public websites, not devices on the home network.`
    : why === 'NOT_FOUND' ? `${host} could not be found. Check the address.`
      : `${host || 'The page'} could not be opened.`);
}

// ---------- what the person in control does ----------

// Turns what somebody typed into an address, or a search.
export function addressFrom(typed) {
  const text = String(typed ?? '').trim().slice(0, 4000);
  if (!text) return null;
  if (/^https?:\/\//i.test(text)) return URL.canParse(text) ? text : null;
  if (/^[a-z][a-z0-9+.-]*:(?!\d+(\/|$))/i.test(text)) return null; // file:, chrome:, javascript: and so on
  if (!/\s/.test(text) && /^[^/?#]*[^/?#.]\.[^/?#.]|^\[|^localhost\b/i.test(text) && URL.canParse(`https://${text}`)) return `https://${text}`;
  return `https://duckduckgo.com/?q=${encodeURIComponent(text)}`;
}

const number = (n, max) => (Number.isFinite(n) ? Math.min(Math.max(0, n), max) : 0);
const text = (t, max) => (typeof t === 'string' ? t.slice(0, max) : '');
const BUTTONS = { left: 1, right: 2, middle: 4 };

// The list of a <select> opens in a window of its own, which isn't in the
// picture. So its choices are sent to the page of the person in control.
async function choicesAt(s, page, x, y) {
  try {
    const { backendNodeId } = await s.call('DOM.getNodeForLocation', { x: Math.round(x), y: Math.round(y) }, page.sessionId);
    const { object } = await s.call('DOM.resolveNode', { backendNodeId }, page.sessionId);
    const { result } = await s.call('Runtime.callFunctionOn', {
      objectId: object.objectId, returnByValue: true,
      functionDeclaration: `function () {
        const s = this.closest?.('select');
        if (!s || s.disabled || s.multiple || s.size > 1) return null;
        s.focus();
        return [...s.options].slice(0, 1000).map((o) => ({ text: o.label.slice(0, 200), off: o.disabled || Boolean(o.closest('optgroup')?.disabled), on: o.selected }));
      }`,
    }, page.sessionId);
    return result.value ? { objectId: object.objectId, options: result.value } : null;
  } catch {
    return null;
  }
}

const doing = {
  go(s, page, msg) {
    const url = addressFrom(msg.url);
    if (!url) return complain('Only web addresses can be opened, such as example.com.');
    const typedScheme = /^https?:/i.test(String(msg.url).trim());
    // Without "https://" in front, an old site without encryption is fine too.
    const fallback = !typedScheme && url.startsWith('https://') && !refusal(new URL(url).hostname);
    page.trying = fallback ? url : null;
    page.loading = true;
    tell();
    s.call('Page.navigate', { url }, page.sessionId).then(({ errorText }) => {
      page.loading = false;
      if (errorText && errorText !== 'net::ERR_ABORTED' && fallback) {
        s.call('Page.navigate', { url: url.replace('https:', 'http:') }, page.sessionId).catch(() => {});
      }
      tell();
    }, () => {});
  },
  async history(s, page, msg) {
    if (msg.step === 0) return s.call('Page.reload', {}, page.sessionId);
    const { currentIndex, entries } = await s.call('Page.getNavigationHistory', {}, page.sessionId);
    const entry = entries[currentIndex + (msg.step > 0 ? 1 : -1)];
    if (entry) await s.call('Page.navigateToHistoryEntry', { entryId: entry.id }, page.sessionId);
  },
  async mouse(s, page, msg, client) {
    // Two people can't press or drag at the same time.
    if (s.holding && s.holding.client !== client && s.holding.until > Date.now() && msg.kind !== 'wheel') return;
    if (msg.kind === 'down') s.holding = { client, until: Date.now() + 5000 };
    if (msg.kind === 'up') s.holding = null;
    const x = number(msg.x, WIDTH - 1);
    const y = number(msg.y, HEIGHT - 1);
    const modifiers = number(msg.modifiers, 15);
    const button = BUTTONS[msg.button] ? msg.button : 'left';
    const event = (type, extra) => s.call('Input.dispatchMouseEvent', { type, x, y, modifiers, ...extra }, page.sessionId);
    for (const c of watchers()) if (c !== client) room.send(c, { type: 'pointer', x: x / WIDTH, y: y / HEIGHT, down: msg.kind === 'down' });
    if (msg.kind === 'wheel') return event('mouseWheel', { deltaX: Math.max(-2000, Math.min(2000, Number(msg.dx) || 0)), deltaY: Math.max(-2000, Math.min(2000, Number(msg.dy) || 0)) });
    if (msg.kind === 'move') {
      if (s.movesUnderWay > 2) return;
      s.movesUnderWay++;
      return event('mouseMoved', msg.held ? { button, buttons: BUTTONS[button] } : {}).finally(() => s.movesUnderWay--);
    }
    const extra = { button, buttons: msg.kind === 'down' ? BUTTONS[button] : 0, clickCount: Math.min(3, Math.max(1, Math.trunc(msg.count) || 1)) };
    if (msg.kind === 'up') {
      if (s.skipUp) return void (s.skipUp = false);
      return event('mouseReleased', extra);
    }
    if (msg.kind !== 'down') return;
    if (button === 'left') {
      s.choices = await choicesAt(s, page, x, y);
      if (s.choices) {
        s.choices.client = client;
        s.skipUp = true;
        return void room.send(client, { type: 'choices', x: x / WIDTH, y: y / HEIGHT, options: s.choices.options });
      }
    }
    return event('mousePressed', extra);
  },
  async choose(s, page, msg, client) {
    const { choices } = s;
    if (choices?.client !== client) return;
    s.choices = null;
    if (!choices || !Number.isInteger(msg.index) || !choices.options[msg.index] || choices.options[msg.index].off) return;
    await s.call('Runtime.callFunctionOn', {
      objectId: choices.objectId, arguments: [{ value: msg.index }], userGesture: true,
      functionDeclaration: `function (i) {
        const s = this.closest('select');
        if (s.selectedIndex === i) return;
        s.selectedIndex = i;
        s.dispatchEvent(new Event('input', { bubbles: true }));
        s.dispatchEvent(new Event('change', { bubbles: true }));
      }`,
    }, page.sessionId);
  },
  key(s, page, msg) {
    const typed = text(msg.text, 4);
    const down = msg.kind === 'down';
    return s.call('Input.dispatchKeyEvent', {
      type: !down ? 'keyUp' : typed ? 'keyDown' : 'rawKeyDown',
      key: text(msg.key, 40), code: text(msg.code, 40), windowsVirtualKeyCode: number(Math.trunc(msg.keyCode), 255),
      modifiers: number(msg.modifiers, 15), autoRepeat: Boolean(msg.repeat), ...(down && typed && { text: typed, unmodifiedText: typed }),
    }, page.sessionId);
  },
  type: (s, page, msg) => s.call('Input.insertText', { text: text(msg.text, 20_000) }, page.sessionId),
  dialog: (s, page, msg) => page.dialog && s.call('Page.handleJavaScriptDialog', { accept: Boolean(msg.accept), promptText: text(msg.value, 2000) }, page.sessionId),
  newTab: (s) => s.call('Target.createTarget', { url: 'about:blank' }),
  tab: (s, _, msg) => activate(s, msg.id),
  closeTab: (s, _, msg) => s.pages.has(msg.id) && s.call('Target.closeTarget', { targetId: msg.id }),
};

// One after the other, so that a click and the typing after it stay in order.
let queue = Promise.resolve();
let queued = 0;

export const browserActions = {
  // The tabs at the top. The admin's choice moves everyone; others only look.
  view(client, msg) {
    if (!client.user.admin || !['video', 'browser'].includes(msg.view) || msg.view === view) return;
    view = msg.view;
    if (view === 'browser' && session) room.pause();
    tell();
  },
  browserClose(client) {
    if (isOwner(client)) close(`${client.user.name} closed the shared browser`);
  },
  // The admin can give control to anyone and take it back. Others can only
  // hand it back to the admin.
  browserControl(client, msg) {
    if (!session) return;
    const everyone = isOwner(client) && msg.everyone === true;
    const names = [...room.clients].map((c) => c.user.name);
    const to = everyone ? session.admin
      : isOwner(client) ? (msg.name || session.admin)
        : steers(client) && !session.everyone ? session.admin : null;
    if (!to || !names.includes(to) || (to === session.controller && everyone === session.everyone)) return;
    Object.assign(session, { controller: to, everyone, actor: client, holding: null, choices: null });
    room.note(everyone ? 'Everyone can now use the browser' : `${to} now controls the browser`);
    logEvent('info', client.address, `${whoSteers(session)} got control of the shared browser`);
    tell();
  },
  browserWatch(client, msg) {
    client.watchingBrowser = Boolean(msg.on);
    client.wantsSound = Boolean(msg.sound);
    if (!client.watchingBrowser) client.nextPicture = null;
    else if (session?.picture) showPicture(client, session.picture);
    updateScreencast();
  },
  browserDo(client, msg) {
    const s = session;
    if (!s?.ready || !steers(client) || !Object.hasOwn(doing, msg.do)) return;
    s.lastUse = Date.now();
    // Whoever only moves the mouse doesn't open anything.
    if (msg.do !== 'mouse' || msg.kind === 'down') s.actor = client;
    if (queued > 200) return;
    queued++;
    const act = () => {
      const page = s.pages.get(s.active);
      return session === s && page && Promise.race([doing[msg.do](s, page, msg, client), new Promise((r) => setTimeout(r, 1500))]);
    };
    // A page that is stuck, or shows a message box, must not block the way out.
    if (['dialog', 'tab', 'closeTab', 'newTab', 'go', 'history'].includes(msg.do)) {
      Promise.resolve().then(act).catch(() => {}).finally(() => queued--);
    } else queue = queue.then(act).catch(() => {}).finally(() => queued--);
  },
};

// ---------- people coming and going ----------

// Closes the browser if the admin who has it stays away.
function checkOwner() {
  if (!session) return;
  if ([...room.clients].some(isOwner)) {
    clearTimeout(adminTimer);
    adminTimer = null;
  } else {
    adminTimer ??= setTimeout(() => close('The shared browser was closed because the admin isn’t in the room'), ADMIN_GONE_MS);
  }
}

// The admin changed their password on this device.
export function moveOwner(from, to) {
  if (session?.owner === from) session.owner = to;
}

export function browserJoined(client) {
  checkOwner();
  room.send(client, describe(client));
}

const adminsHere = () => [...room.clients].filter((c) => c.user.admin);
// Tells two sign-ins apart on the admin page without giving away either.
const shortId = (client) => client.user.sessionId.slice(0, 16);

export function browserStatus() {
  const here = new Map(session ? adminsHere().map((c) => [shortId(c), { id: shortId(c), name: c.user.name, address: c.address, since: c.since, owner: isOwner(c) }]) : []);
  return { available, open: Boolean(session), controller: session && whoSteers(session), admins: [...here.values()] };
}

// Somebody became an admin, or no longer is one.
export function browserRoles() {
  if ([...room.clients].some((c) => isOwner(c) && !c.user.admin)) close('The shared browser was closed');
  tell();
}

export const adminBrowser = {
  start(name, address) {
    if (!available) throw new HttpError(409, 'The shared browser’s container isn’t running.');
    if (session) return;
    // The one who pressed the button, if possible from the same place.
    const fits = (c) => (c.user.name === name ? 2 : 0) + (c.address === address ? 1 : 0);
    const owner = adminsHere().sort((a, b) => fits(a) - fits(b)).at(-1);
    if (!owner) throw new HttpError(409, 'No admin is in the room. Sign in to the room with an admin’s username first, then start the browser.');
    view = 'browser';
    room.pause();
    room.note(`${owner.user.name} opened the shared browser`);
    logEvent('info', address, `${name} opened the shared browser`);
    start(owner);
    checkOwner();
    tell();
  },
  moveTo(id, address) {
    const owner = adminsHere().find((c) => shortId(c) === id);
    if (!session || !owner) throw new HttpError(409, 'That sign-in is no longer in the room.');
    const { name, sessionId } = owner.user;
    Object.assign(session, { owner: sessionId, admin: name, controller: name, everyone: false, choices: null });
    logEvent('info', address, `${name} got control of the shared browser`);
    checkOwner();
    tell();
  },
  close(name) {
    close(`${name} closed the shared browser`);
  },
};

export function browserLeft() {
  updateScreencast();
  if (!session) return;
  checkOwner();
  if (![...room.clients].some((c) => c.user.name === session.controller)) session.controller = session.admin;
  tell();
}

function look() {
  const probe = net.connect(file);
  const is = (now) => {
    probe.destroy();
    if (now === available) return;
    available = now;
    tell();
  };
  probe.on('connect', () => is(true));
  probe.on('error', () => is(false));
}

export function startBrowser(what) {
  room = what;
  if (!fs.existsSync(config.linkDir)) return;
  look();
  setInterval(() => session?.ready && watchers().length && readTitle(session), 1000).unref();
  setInterval(() => {
    look();
    if (session && Date.now() - session.lastUse > IDLE_MS) close('The shared browser was closed because nobody used it for half an hour');
  }, 10_000).unref();
}

export const stopBrowser = () => session?.end();
