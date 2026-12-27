import Hls from '/hls.js';
import { playSound, setSoundLevel, wakeSound } from '/sound.js';

const $ = (id) => document.getElementById(id);
const video = $('video');
const stage = $('stage');

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const icon = (name) => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
};
const setIcon = (button, name, label) => {
  button.querySelector('use').setAttribute('href', `#i-${name}`);
  button.title = label;
  button.setAttribute('aria-label', label);
};
const clock = (seconds) => {
  const s = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s % 60).padStart(2, '0')}`;
};

let me = null;
let videos = [];
let playback = { videoId: null, playing: false, ended: false, position: 0, serverTime: 0 };
let clockOffset = 0; // server clock minus this computer's clock

// ---------- notices ----------

let noticeTimer;
function notice(text, stay = false) {
  clearTimeout(noticeTimer);
  $('notice').textContent = text;
  $('notice').hidden = !text;
  if (text && !stay) noticeTimer = setTimeout(() => ($('notice').hidden = true), 5000);
}

async function api(method, url, body) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body && JSON.stringify(body),
    });
  } catch {
    throw Object.assign(new Error('Can’t reach the server. Check your connection and try again.'), { status: 0 });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong.'), { status: res.status, data });
  return data;
}

// ---------- signing in and out ----------

function showLogin() {
  me = null;
  disconnect();
  browser = { available: false, open: false, view: 'video' };
  show('video');
  renderBrowser();
  loadVideo(null);
  notice('');
  $('settings').close();
  $('clear').close();
  $('room').hidden = true;
  $('login').hidden = false;
  showForm('login-form');
  $('login-form').elements.username.focus();
}

function showRoom() {
  $('login').hidden = true;
  $('room').hidden = false;
  connect();
}

const signInForms = ['login-form', 'invite-form', 'password-form'];
function showForm(id) {
  for (const f of signInForms) $(f).hidden = f !== id;
  document.querySelectorAll('#login .error').forEach((p) => (p.textContent = ''));
}
function showInvite() {
  showForm('invite-form');
  $('invite-form').elements.code.focus();
}

function onSubmit(id, action) {
  $(id).addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const button = form.querySelector('.primary');
    const error = form.querySelector('.error');
    error.textContent = '';
    button.disabled = true;
    try {
      await action(form.elements);
    } catch (err) {
      error.textContent = err.message;
    } finally {
      button.disabled = false;
    }
  });
}

onSubmit('login-form', async ({ username, password }) => {
  await api('POST', '/api/login', { username: username.value, password: password.value });
  $('login-form').reset();
  showRoom();
});

// An invite code is checked first, then swapped for a password of their own.
onSubmit('invite-form', async ({ code }) => {
  const { name } = await api('POST', '/api/invite', { code: code.value });
  showForm('password-form');
  $('invited-name').textContent = name;
  $('password-form').elements.username.value = name;
  $('password-form').elements.password.focus();
});
onSubmit('password-form', async ({ password, again }) => {
  if (password.value !== again.value) throw new Error('The two passwords are different.');
  await api('POST', '/api/invite', { code: $('invite-form').elements.code.value, password: password.value });
  $('password-form').reset();
  $('invite-form').reset();
  showRoom();
});
$('have-code').addEventListener('click', showInvite);
document.querySelectorAll('.back').forEach((b) => b.addEventListener('click', showLogin));

$('settings-open').addEventListener('click', () => {
  $('settings-form').reset();
  $('settings-form').querySelector('.error').textContent = '';
  $('settings-name').textContent = me?.name ?? '';
  $('settings-form').elements.username.value = me?.name ?? '';
  $('settings').showModal();
});
$('settings-close').addEventListener('click', () => $('settings').close());
onSubmit('settings-form', async ({ current, password, again }) => {
  if (password.value !== again.value) throw new Error('The two new passwords are different.');
  try {
    await api('POST', '/api/password', { current: current.value, password: password.value });
  } catch (err) {
    if (err.status !== 401) throw err;
    $('settings').close();
    return showLogin();
  }
  $('settings-form').reset();
  $('settings').close();
  notice('Your password was changed.');
});

$('logout').addEventListener('click', async () => {
  if (uploads.some((u) => u.active) && !$('logout').dataset.sure) {
    $('logout').dataset.sure = '1';
    notice('A video is still uploading. Press Sign out again to stop it and leave.');
    setTimeout(() => delete $('logout').dataset.sure, 5000);
    return;
  }
  for (const u of [...uploads]) u.cancel();
  await api('POST', '/api/logout').catch(() => {});
  showLogin();
});

// ---------- connection ----------

let ws = null;
let retry = 0;
let retryTimer;
let bestTrip = Infinity;

function connect() {
  clearTimeout(retryTimer);
  const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws = socket;
  socket.binaryType = 'arraybuffer';
  socket.onmessage = (e) => {
    if (typeof e.data !== 'string') return new Uint8Array(e.data, 0, 1)[0] === 1 ? hearPacket(e.data) : showPicture(e.data);
    const msg = JSON.parse(e.data);
    handlers[msg.type]?.(msg);
  };
  socket.onclose = async () => {
    if (ws !== socket) return;
    ws = null;
    try {
      await api('GET', '/api/me');
    } catch (err) {
      if (err.status === 401) return showLogin();
    }
    if (ws || $('room').hidden) return;
    notice('Connection lost. Reconnecting…', true);
    retryTimer = setTimeout(connect, Math.min(10_000, 500 * 2 ** retry++));
  };
}

function disconnect() {
  clearTimeout(retryTimer);
  const old = ws;
  ws = null;
  old?.close();
}

function send(msg) {
  if (ws?.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(msg));
  return true;
}

const ping = () => send({ type: 'ping', sent: performance.now() });
setInterval(ping, 10_000);

const handlers = {
  cleared() {
    $('messages').replaceChildren();
    lastMessage = null;
    for (const u of uploads.filter((u) => u.active)) u.cancel('Stopped, because the admin cleared the playlist');
  },
  welcome(msg) {
    if (retry) notice('');
    retry = 0;
    me = msg.me;
    // A first guess at the clock difference, refined by the pings below.
    bestTrip = Infinity;
    clockOffset = msg.playback.serverTime - Date.now();
    for (let i = 0; i < 4; i++) setTimeout(ping, i * 250);
    $('messages').replaceChildren();
    lastMessage = null;
    msg.chat.forEach((m) => addMessage(m, true));
    $('messages').scrollTop = $('messages').scrollHeight;
    handlers.people(msg);
    handlers.youtube({ on: msg.youtube });
    renderLists(msg.lists);
    videos = msg.videos;
    playback = msg.playback;
    renderPlaylist();
    applyPlayback();
    watchBrowser(true);
  },
  me(msg) {
    me = msg.me;
    renderPlaylist();
    renderBrowser();
  },
  pong(msg) {
    const trip = performance.now() - msg.sent;
    // The quickest round trip gives the most accurate clock comparison.
    if (trip > bestTrip * 1.5 + 5) return;
    bestTrip = Math.min(bestTrip, trip);
    clockOffset = msg.serverTime + trip / 2 - Date.now();
  },
  people(msg) {
    const n = msg.people.length;
    $('people').textContent = n === 1 ? 'Only you are here' : `${n} here: ${msg.people.join(', ')}`;
    $('people').title = msg.people.join(', ');
    people = msg.people;
    renderBrowser();
  },
  playlist(msg) {
    videos = msg.videos;
    lighterArrived();
    renderPlaylist();
    renderControls();
  },
  progress(msg) {
    const v = videos.find((x) => x.id === msg.id);
    if (!v) return;
    v.progress = msg.progress;
    const detail = document.querySelector(`#playlist-items li[data-id="${v.id}"] .detail`);
    if (detail) detail.textContent = describe(v);
    renderControls();
  },
  playback(msg) {
    // Somebody moved the video, so go there at once, however far it is.
    const before = targetPosition();
    const sameVideo = msg.videoId === playback.videoId;
    playback = msg;
    if (sameVideo && Math.abs(targetPosition() - before) > 1) mustJump = true;
    renderPlaylist();
    applyPlayback();
  },
  chat(msg) {
    addMessage(msg.message);
  },
  error(msg) {
    notice(msg.text);
  },
  browser(msg) {
    const moved = msg.view !== browser.view;
    browser = msg;
    // The admin moves everyone; until the next time each person can look elsewhere.
    if (moved || !msg.available) show(msg.view);
    renderBrowser();
  },
  pointer(msg) {
    showPointer(msg);
  },
  choices(msg) {
    showChoices(msg);
  },
  lists(msg) {
    renderLists(msg.lists);
  },
  youtube(msg) {
    $('youtube-form').hidden = !msg.on;
    if (!msg.on) $('youtube-ask').hidden = true;
  },
};

// ---------- keeping everyone at the same moment ----------

const currentVideo = () => videos.find((v) => v.id === playback.videoId);
let loadedId = null;
let lastJump = 0;
let mustJump = false;
let stalls = 0; // how often this video had to stop and load
let jumpedAt = 0; // when the last jump started, until it has loaded
let loadTime = 1; // seconds it takes to get going again after a jump
let scrubbing = false;

function targetPosition() {
  const passed = playback.playing ? (Date.now() + clockOffset - playback.serverTime) / 1000 : 0;
  return Math.min(Math.max(0, playback.position + passed), currentVideo()?.duration ?? Infinity);
}

let hls = null;

// What the last visit learned about this connection. Without that, phones
// start small and computers start large.
const smallScreen = matchMedia('(pointer: coarse)').matches;
const knownSpeed = () => Number(localStorage.getItem('speed')) || (smallScreen ? 1.5e6 : 8e6);

function loadVideo(id) {
  loadedId = id;
  stalls = 0;
  jumpedAt = 0;
  loadedLighter = false;
  hls?.destroy();
  hls = null;
  clearTracks();
  const v = id && currentVideo();
  const url = v && `/media/${id}/${v.file}`;
  if (v && v.file.endsWith('.m3u8') && Hls.isSupported()) {
    loadedLighter = Boolean(v.lighter?.length);
    hls = new Hls({
      startPosition: targetPosition(),
      // Load well ahead, so that a weak moment in the connection goes unnoticed.
      maxBufferLength: 60, maxBufferSize: 150e6, backBufferLength: 30,
      abrEwmaDefaultEstimate: knownSpeed(), testBandwidth: false,
      capLevelToPlayerSize: smallScreen,
    });
    hls.on(Hls.Events.MANIFEST_PARSED, applyQuality);
    hls.on(Hls.Events.LEVEL_SWITCHED, renderQuality);
    hls.on(Hls.Events.FRAG_LOADED, () => localStorage.setItem('speed', Math.round(hls?.bandwidthEstimate || knownSpeed())));
    hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, applyAudioTrack);
    hls.on(Hls.Events.ERROR, (_, data) => {
      if (data.fatal) reloadSoon();
    });
    hls.loadSource(url);
    hls.attachMedia(video);
  } else {
    if (url) video.src = url;
    else video.removeAttribute('src');
    video.load();
  }
  if (v) setUpTracks(v);
}

// Usually a dropped connection. Load the video again and catch up.
function reloadSoon() {
  const failed = loadedId;
  setTimeout(() => {
    if (!failed || loadedId !== failed) return;
    loadedId = null;
    applyPlayback();
  }, 3000);
}

function applyPlayback() {
  const id = playback.videoId;
  if (id !== loadedId) {
    loadVideo(id);
  }
  if (id) {
    keepInStep();
  }
  renderControls();
}

function keepInStep() {
  if (!playback.videoId || $('room').hidden) return;
  if (!playback.playing) {
    if (!video.paused) video.pause();
    video.playbackRate = 1;
    if (video.readyState >= 1 && Math.abs(video.currentTime - targetPosition()) > 0.05 && !video.seeking) {
      video.currentTime = targetPosition();
    }
    return;
  }
  if (video.readyState < 1) return startPlaying();
  const behind = targetPosition() - video.currentTime;
  if (mustJump || Math.abs(behind) > FAR_BEHIND) {
    // Loading at the new place takes a moment, during which the others move on.
    // Jumping again before that is done would only start the loading over.
    if (mustJump || (!video.seeking && Date.now() - lastJump > 8000)) {
      const ready = isLoaded(targetPosition());
      lastJump = Date.now();
      jumpedAt = ready ? 0 : lastJump;
      video.currentTime = Math.min(targetPosition() + (ready || mustJump ? 0 : loadTime), currentVideo()?.duration ?? Infinity);
      mustJump = false;
    }
    video.playbackRate = 1;
  } else {
    // Smaller differences are closed by playing slightly faster or slower. A
    // jump would throw away what is loaded and make a slow connection stall again.
    const most = Math.abs(behind) > 2 ? 0.15 : 0.08;
    const loaded = behind < 0 || aheadLoaded() > 3;
    video.playbackRate = Math.abs(behind) < 0.06 || !loaded ? 1 : 1 + Math.max(-most, Math.min(most, behind * 0.2));
  }
  startPlaying();
}
const FAR_BEHIND = 12; // seconds

function isLoaded(position) {
  for (let i = 0; i < video.buffered.length; i++) {
    if (video.buffered.start(i) <= position && video.buffered.end(i) > position + 2) return true;
  }
  return false;
}
function aheadLoaded() {
  for (let i = 0; i < video.buffered.length; i++) {
    if (video.buffered.start(i) <= video.currentTime + 0.2 && video.buffered.end(i) > video.currentTime) {
      return video.buffered.end(i) - video.currentTime;
    }
  }
  return 0;
}

function startPlaying() {
  if (!video.paused || video.ended || targetPosition() >= (currentVideo()?.duration ?? Infinity)) return;
  video.play().catch((err) => {
    // Browsers only allow sound after a click, so start silently and offer it.
    if (err.name !== 'NotAllowedError' || video.muted) return;
    video.muted = true;
    $('sound-on').hidden = false;
    video.play().catch(() => {});
    renderVolume();
  });
}

video.addEventListener('loadedmetadata', () => {
  mustJump = Math.abs(targetPosition() - video.currentTime) > 0.5;
  keepInStep();
});
video.addEventListener('waiting', () => {
  $('stage-wait').hidden = false;
  if (playback.playing && !video.seeking) stalls++;
});
video.addEventListener('playing', () => {
  if (jumpedAt) loadTime = Math.min(6, (Date.now() - jumpedAt) / 1000);
  jumpedAt = 0;
});
for (const type of ['playing', 'pause', 'emptied', 'seeked']) {
  video.addEventListener(type, () => ($('stage-wait').hidden = true));
}
video.addEventListener('error', () => {
  if (loadedId && !hls && video.getAttribute('src')) reloadSoon();
});
setInterval(keepInStep, 1000);
setInterval(renderTime, 250);
document.addEventListener('visibilitychange', keepInStep);

// ---------- audio tracks and subtitles (each viewer chooses their own) ----------

let pictures = null; // { fit, cues, base } for subtitles stored as pictures
let subtitleRequest = 0;

const languageName = (code) => {
  try {
    return new Intl.DisplayNames([navigator.language, 'en'], { type: 'language' }).of(code);
  } catch {
    return code;
  }
};
function trackLabel(track, i) {
  const parts = [track.language && languageName(track.language), track.title].filter(Boolean);
  if (parts.length === 2 && parts[1].toLowerCase().includes(parts[0].toLowerCase())) parts.shift();
  return (parts.join(', ') || `Track ${i + 1}`) + (track.forced && !/forced/i.test(track.title) ? ' (forced)' : '');
}

function clearTracks() {
  subtitleRequest++;
  pictures = null;
  $('picture-subtitle').hidden = true;
  video.querySelectorAll('track').forEach((t) => t.remove());
  $('tracks').hidden = true;
  $('tracks-toggle').hidden = true;
  $('tracks-toggle').setAttribute('aria-expanded', false);
}

function setUpTracks(v) {
  // A language picked once is used for later videos that have it too.
  const option = (label, value) => new Option(label, value);
  $('audio-track').replaceChildren(...v.audio.map((t, i) => option(trackLabel(t, i), i)));
  const heard = v.audio.findIndex((t) => t.language && t.language === localStorage.getItem('audio-language'));
  $('audio-track').value = Math.max(0, heard);
  $('subtitle-track').replaceChildren(option('Off', ''), ...v.subtitles.map((t, i) => option(trackLabel(t, i), i)));
  const read = v.subtitles.findIndex((t) => t.language && t.language === localStorage.getItem('subtitle-language'));
  $('subtitle-track').value = read < 0 ? '' : read;
  $('audio-choice').hidden = v.audio.length < 2;
  $('subtitle-choice').hidden = !v.subtitles.length;
  const canChoose = Boolean(v.lighter?.length) && Hls.isSupported();
  $('quality-choice').hidden = !canChoose;
  $('tracks-toggle').hidden = v.audio.length < 2 && !v.subtitles.length && !canChoose;
  renderQuality();
  applyAudioTrack();
  applySubtitle();
}

function applyAudioTrack() {
  const i = Number($('audio-track').value);
  if (hls) {
    if (hls.audioTracks.length > i && hls.audioTrack !== i) hls.audioTrack = i;
  } else if (video.audioTracks?.length > i) {
    // iPhones and iPads that play HLS by themselves
    for (let n = 0; n < video.audioTracks.length; n++) video.audioTracks[n].enabled = n === i;
  }
}

async function applySubtitle() {
  const request = ++subtitleRequest;
  const v = currentVideo();
  const choice = $('subtitle-track').value;
  pictures = null;
  $('picture-subtitle').hidden = true;
  video.querySelectorAll('track').forEach((t) => t.remove());
  if (!v || choice === '') return;
  const { file, language } = v.subtitles[choice];
  const base = `/media/${v.id}/`;
  if (file.endsWith('.vtt')) {
    const track = el('track');
    track.kind = 'subtitles';
    track.label = trackLabel(v.subtitles[choice], Number(choice));
    if (language) track.srclang = language;
    track.src = base + file;
    video.append(track);
    track.track.mode = 'showing';
    return;
  }
  try {
    const data = await api('GET', base + file);
    if (request === subtitleRequest) pictures = { ...data, base };
  } catch {
    if (request === subtitleRequest) notice('Those subtitles could not be loaded.');
  }
}

function showPictureSubtitle() {
  const img = $('picture-subtitle');
  if (!pictures) return;
  const { cues, base, fit } = pictures;
  const t = video.currentTime;
  // Find the last cue that has started.
  let low = 0;
  let high = cues.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (cues[mid][0] <= t) low = mid + 1;
    else high = mid;
  }
  const cue = cues[low - 1];
  if (low < cues.length) new Image().src = base + cues[low][2]; // fetch the next one early
  if (!cue || t >= cue[1] || !video.videoWidth) return void (img.hidden = true);
  if (img.dataset.name !== base + cue[2]) {
    img.dataset.name = base + cue[2];
    img.src = base + cue[2];
  }
  // Line the picture up with the visible video, inside any black bars.
  const scale = Math.min(video.clientWidth / video.videoWidth, video.clientHeight / video.videoHeight);
  const width = video.videoWidth * scale;
  const height = fit === 'fill' || !img.naturalWidth ? video.videoHeight * scale : (width * img.naturalHeight) / img.naturalWidth;
  Object.assign(img.style, {
    width: `${width}px`,
    height: `${height}px`,
    left: `${video.offsetLeft + (video.clientWidth - width) / 2}px`,
    top: `${video.offsetTop + (video.clientHeight - height) / 2}px`,
  });
  img.hidden = false;
}
setInterval(showPictureSubtitle, 100);

// ---------- quality (each viewer chooses their own) ----------
// "Auto" leaves it to the player, which measures the connection.

let loadedLighter = false; // whether the player knows about the lighter versions

const levelFor = (name) => hls?.levels.findIndex((l) => l.url[0].endsWith(`/${name}.m3u8`)) ?? -1;

function renderQuality() {
  const v = currentVideo();
  if (!v?.lighter?.length) return;
  const now = hls && !$('tracks').hidden && hls.autoLevelEnabled ? hls.levels[hls.currentLevel] : null;
  const height = now && Math.min(now.width, now.height);
  const wanted = localStorage.getItem('quality') ?? '';
  const names = [['', height ? `Auto (now ${height}p)` : 'Auto'], ['s0', 'Original'], ...v.lighter.map((l) => [l.name, `${l.height}p`])];
  $('quality').replaceChildren(...names.map(([name, label]) => new Option(label, name)));
  $('quality').value = chosenVersion(v, wanted);
}

// The choice is remembered as a height, because videos differ in what they have.
const chosenVersion = (v, wanted) => (wanted === 's0' || !wanted ? wanted
  : (v.lighter.find((l) => l.height <= Number(wanted)) ?? v.lighter.at(-1)).name);

function applyQuality() {
  const v = currentVideo();
  if (!hls || !v?.lighter?.length) return;
  hls.nextLevel = levelFor(chosenVersion(v, localStorage.getItem('quality') ?? ''));
  renderQuality();
}

$('quality').addEventListener('change', () => {
  const name = $('quality').value;
  localStorage.setItem('quality', name === 's0' || !name ? name : currentVideo().lighter.find((l) => l.name === name).height);
  if (loadedLighter) applyQuality();
  else reloadHere();
});

function reloadHere() {
  const showing = !$('tracks').hidden;
  loadedId = null;
  applyPlayback();
  if (showing) showTracks(true);
}

// Lighter versions appeared while the video was on. Whoever has trouble
// switches over at once; the others have no reason to be interrupted.
function lighterArrived() {
  const v = currentVideo();
  if (!v?.lighter?.length || v.id !== loadedId || loadedLighter || !$('quality-choice').hidden) return;
  const struggling = stalls > 1 || (playback.playing && (video.readyState < 3 || targetPosition() - video.currentTime > 2));
  if (struggling) return reloadHere();
  $('quality-choice').hidden = !Hls.isSupported();
  $('tracks-toggle').hidden = false;
  renderQuality();
}

const showTracks = (open) => {
  $('tracks').hidden = !open;
  if (open) renderQuality();
  $('tracks-toggle').setAttribute('aria-expanded', open);
};
$('tracks-toggle').addEventListener('click', () => showTracks($('tracks').hidden));
document.addEventListener('pointerdown', (e) => {
  if (!$('tracks').hidden && !e.target.closest('#tracks, #tracks-toggle')) showTracks(false);
});
const remember = (name, track) => localStorage.setItem(name, track?.language ?? '');
$('audio-track').addEventListener('change', () => {
  remember('audio-language', currentVideo()?.audio[$('audio-track').value]);
  applyAudioTrack();
});
$('subtitle-track').addEventListener('change', () => {
  remember('subtitle-language', currentVideo()?.subtitles[$('subtitle-track').value]);
  applySubtitle();
});
video.addEventListener('loadedmetadata', applyAudioTrack);

// ---------- controls ----------

function renderTime() {
  const duration = currentVideo()?.duration ?? 0;
  if (!scrubbing) {
    $('seek').value = targetPosition() === Infinity ? 0 : targetPosition();
    $('time').textContent = `${clock(duration ? targetPosition() : 0)} / ${clock(duration)}`;
  }
  $('seek').style.setProperty('--fill', `${duration ? ($('seek').value / duration) * 100 : 0}%`);
}

function renderControls() {
  const v = currentVideo();
  const playable = videos.filter((x) => x.status === 'ready');
  const i = playable.indexOf(v);
  $('previous').disabled = i <= 0;
  $('next').disabled = i < 0 || i === playable.length - 1;
  $('play').disabled = !v;
  if (playback.ended) setIcon($('play'), 'replay', 'Play again');
  else if (playback.playing) setIcon($('play'), 'pause', 'Pause for everyone');
  else setIcon($('play'), 'play', 'Play for everyone');
  $('seek').disabled = !v;
  $('seek').max = v?.duration ?? 0;
  $('now').textContent = v?.title ?? '';
  $('now').title = v?.title ?? '';
  video.style.visibility = v ? 'visible' : 'hidden';

  const pending = videos.find((x) => ['converting', 'waiting', 'downloading', 'queued'].includes(x.status));
  $('stage-empty').hidden = Boolean(v);
  if (!v) {
    $('stage-empty').innerText = pending
      ? `Getting “${pending.title}” ready.\n${describe(pending)}`
      : videos.some((x) => x.status === 'ready')
        ? 'Nothing is on the screen.\nPick a video from the playlist, or add a new one.'
        : 'Nothing is on the screen yet.\nThe first video you add starts playing for everyone.';
  }
  renderTime();
}

const control = (type, extra = {}) => {
  if (!send({ type, videoId: playback.videoId, ...extra })) notice('Not connected. Try again in a moment.');
};
const togglePlay = () => playback.videoId && control(playback.playing ? 'pause' : 'play');

$('play').addEventListener('click', togglePlay);
video.addEventListener('click', togglePlay);
$('previous').addEventListener('click', () => control('previous'));
$('next').addEventListener('click', () => control('next'));
$('seek').addEventListener('input', () => {
  scrubbing = true;
  $('time').textContent = `${clock($('seek').value)} / ${clock(currentVideo()?.duration)}`;
});
$('seek').addEventListener('change', () => {
  scrubbing = false;
  control('seek', { position: Number($('seek').value) });
});

function renderVolume() {
  const silent = video.muted || video.volume === 0;
  setIcon($('mute'), silent ? 'muted' : 'sound', silent ? 'Turn on sound' : 'Mute');
  $('volume').value = silent ? 0 : video.volume;
  $('volume').style.setProperty('--fill', `${$('volume').value * 100}%`);
  if (!silent) $('sound-on').hidden = true;
}
const unmute = () => {
  video.muted = false;
  if (video.volume === 0) video.volume = 1;
  renderVolume();
};
$('sound-on').addEventListener('click', unmute);
$('mute').addEventListener('click', () => {
  if (video.muted || video.volume === 0) return unmute();
  video.muted = true;
  renderVolume();
});
$('volume').addEventListener('input', () => {
  video.volume = Number($('volume').value);
  video.muted = false;
  localStorage.setItem('volume', video.volume);
  renderVolume();
});
const savedVolume = Number(localStorage.getItem('volume') ?? 1);
video.volume = savedVolume >= 0 && savedVolume <= 1 ? savedVolume : 1;
renderVolume();

$('fullscreen').addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else if (stage.requestFullscreen) stage.requestFullscreen().catch(() => {});
  else video.webkitEnterFullscreen?.(); // iPhone
});
let idleTimer;
stage.addEventListener('pointermove', () => {
  stage.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => stage.classList.add('idle'), 3000);
});

// Keyboard and headphone buttons act on the room, like the buttons on screen.
navigator.mediaSession?.setActionHandler('play', () => control('play'));
navigator.mediaSession?.setActionHandler('pause', () => control('pause'));
document.addEventListener('keydown', (e) => {
  if ($('room').hidden || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.closest('input, textarea, button, select') || !$('browse').hidden) return;
  if (e.key === ' ' || e.key === 'k') {
    e.preventDefault();
    togglePlay();
  } else if (e.key === 'f') $('fullscreen').click();
  else if (e.key === 'm') $('mute').click();
});

// ---------- playlist ----------

function describe(v) {
  if (v.status === 'queued') return 'Waiting to download';
  if (v.status === 'downloading') return v.progress ? `Downloading ${Math.floor(v.progress * 100)}%` : 'Getting it from YouTube';
  if (v.status === 'waiting') return 'Waiting to convert';
  if (v.status === 'converting') return v.progress >= 0.99 ? 'Almost ready' : `Converting ${Math.round(v.progress * 100)}%`;
  if (v.status === 'failed') return v.error;
  return `${v.addedBy} · ${clock(v.duration)}`;
}

$('playlist-toggle').addEventListener('click', () => {
  const open = $('playlist').hidden;
  $('playlist').hidden = !open;
  $('playlist-toggle').setAttribute('aria-expanded', open);
  if (open) document.querySelector('#playlist-items .current')?.scrollIntoView({ block: 'nearest' });
});

$('clear-open').addEventListener('click', () => {
  $('clear-form').querySelector('.error').textContent = '';
  $('clear').showModal();
});
$('clear-cancel').addEventListener('click', () => $('clear').close());
onSubmit('clear-form', async () => {
  await api('DELETE', '/api/playlist');
  $('clear').close();
});

function renderPlaylist() {
  $('clear-open').hidden = !me?.admin || (!videos.length && !$('lists').children.length);
  $('playlist-count').textContent = videos.length || '';
  $('playlist-empty').hidden = videos.length > 0;
  const focused = document.activeElement?.closest?.('#playlist-items button');
  const focusKey = focused && [focused.closest('li').dataset.id, focused.classList[0]];
  $('playlist-items').replaceChildren(...videos.map((v, i) => {
    const li = el('li', v.status);
    li.dataset.id = v.id;
    const isCurrent = v.id === playback.videoId;
    if (isCurrent) li.classList.add('current');

    const pick = el('button', 'pick');
    pick.disabled = v.status !== 'ready';
    pick.title = v.status === 'ready' ? `Play “${v.title}” for everyone` : v.title;
    if (isCurrent) pick.setAttribute('aria-current', 'true');
    const number = el('span', 'number', isCurrent ? undefined : i + 1);
    if (isCurrent) number.append(icon('play'));
    pick.append(number, el('span', 'title', v.title), el('span', 'detail', describe(v)));
    pick.addEventListener('click', () => {
      if (!send({ type: 'select', videoId: v.id })) notice('Not connected. Try again in a moment.');
    });
    li.append(pick);

    if (me && (me.admin || v.addedBy === me.name)) {
      const remove = el('button', 'remove quiet', 'Remove');
      remove.setAttribute('aria-label', `Remove ${v.title}`);
      remove.addEventListener('click', () => {
        if (remove.classList.contains('sure')) return void send({ type: 'remove', videoId: v.id });
        remove.classList.add('sure');
        remove.textContent = 'Delete it?';
        setTimeout(() => {
          remove.classList.remove('sure');
          remove.textContent = 'Remove';
        }, 4000);
      });
      li.append(remove);
    }
    return li;
  }));
  if (focusKey) document.querySelector(`#playlist-items li[data-id="${focusKey[0]}"] .${focusKey[1]}`)?.focus();
}

// ---------- uploads ----------

const uploads = [];
let uploading = false;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function sendPiece(up, url, piece, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    up.xhr = xhr;
    xhr.open('PUT', url);
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status === 200) resolve(data);
      else reject(Object.assign(new Error(data.error || 'The server refused the upload.'), { status: xhr.status, data }));
    };
    xhr.onerror = () => reject(Object.assign(new Error('Connection lost.'), { status: 0 }));
    xhr.onabort = xhr.onerror;
    xhr.send(piece);
  });
}

async function uploadFile(up) {
  const { file } = up;
  const { id, chunkBytes } = await api('POST', '/api/uploads', { name: file.name, size: file.size });
  up.id = id;
  let sent = 0;
  let failures = 0;
  while (sent < file.size && !up.cancelled) {
    try {
      const piece = file.slice(sent, sent + chunkBytes);
      const result = await sendPiece(up, `/api/uploads/${id}?offset=${sent}`, piece, (n) => up.show((sent + n) / file.size));
      sent = result.received;
      failures = 0;
    } catch (err) {
      if (up.cancelled) break;
      if (err.status === 409) sent = err.data.received;
      else if (err.status >= 400 && err.status < 500) throw err;
      if (++failures > 40) throw new Error('The connection kept dropping. Try the upload again.');
      if (err.status !== 409) up.say('Connection lost. Trying again…');
      await wait(Math.min(15_000, 1000 * failures));
    }
  }
}

async function runUploads() {
  if (uploading) return;
  uploading = true;
  for (let up; (up = uploads.find((u) => u.active)); ) {
    try {
      up.show(0);
      await uploadFile(up);
      if (up.cancelled && up.id) api('DELETE', `/api/uploads/${up.id}`).catch(() => {});
      up.end();
    } catch (err) {
      if (err.status === 401) showLogin();
      if (up.cancelled) up.end();
      else up.fail(err.message);
    }
  }
  uploading = false;
}

function addUpload(file) {
  const row = el('li');
  const detail = el('span', 'detail', 'Waiting');
  const button = el('button', 'quiet', 'Cancel');
  const bar = el('progress');
  bar.max = 1;
  bar.value = 0;
  row.append(el('span', 'title', file.name), detail, button, bar);
  $('uploads').append(row);

  const up = {
    file, active: true, cancelled: false,
    say: (text) => (detail.textContent = text),
    show(part) {
      const p = Math.min(1, part);
      bar.value = p;
      detail.textContent = `Uploading ${Math.floor(p * 100)}%`;
    },
    finish() {
      up.active = false;
      uploads.splice(uploads.indexOf(up), 1);
      row.remove();
    },
    fail(message) {
      up.active = false;
      row.className = 'failed';
      bar.remove();
      up.say(message);
      button.textContent = 'Dismiss';
    },
    end: () => (up.reason ? up.fail(up.reason) : up.finish()),
    // With a reason the row stays, to tell the person why it stopped.
    cancel(reason) {
      if (reason) up.reason = reason;
      if (!up.active || !uploading || uploads.find((u) => u.active) !== up) return up.end();
      up.cancelled = true;
      up.xhr?.abort();
    },
  };
  button.addEventListener('click', () => up.cancel());
  uploads.push(up);
}

function addFiles(files) {
  const wrong = [];
  for (const file of files) {
    if (/^(image\/(?!gif)|audio\/|text\/|application\/pdf)/.test(file.type) && !/\.m?ts$/i.test(file.name)) wrong.push(file.name);
    else addUpload(file);
  }
  if (wrong.length) notice(`Not a video: ${wrong.join(', ')}`);
  runUploads();
}

$('upload').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', () => {
  addFiles($('file').files);
  $('file').value = '';
});

// `whole` is only sent once the person has chosen between video and playlist.
async function addFromYoutube(whole) {
  const buttons = document.querySelectorAll('#youtube-form button, #youtube-ask button');
  for (const b of buttons) b.disabled = true;
  try {
    const added = await api('POST', '/api/youtube', { link: $('youtube-link').value, whole });
    $('youtube-ask').hidden = !added.ask;
    if (!added.ask) {
      $('youtube-link').value = '';
      notice(added.list
        ? 'The server is reading the playlist. Its videos are added one after the other.'
        : 'Added to the playlist. The server is getting it from YouTube.');
    }
  } catch (err) {
    $('youtube-ask').hidden = true;
    if (err.status === 401) showLogin();
    else notice(err.message);
  } finally {
    for (const b of buttons) b.disabled = false;
  }
  if (!$('youtube-ask').hidden) $('ask-one').focus();
}
$('youtube-form').addEventListener('submit', (e) => {
  e.preventDefault();
  addFromYoutube();
});
$('youtube-link').addEventListener('input', () => ($('youtube-ask').hidden = true));
$('ask-one').addEventListener('click', () => addFromYoutube(false));
$('ask-all').addEventListener('click', () => addFromYoutube(true));
$('ask-cancel').addEventListener('click', () => {
  $('youtube-ask').hidden = true;
  $('youtube-link').value = '';
});

// YouTube playlists that are still being added.
function renderLists(lists) {
  const focused = document.activeElement?.closest?.('#lists li')?.dataset.id;
  $('lists').replaceChildren(...lists.map((l) => {
    const li = el('li');
    li.dataset.id = l.id;
    li.append(
      el('span', 'title', l.title || 'YouTube playlist'),
      el('span', 'detail', l.reading ? 'Reading the playlist' : `Video ${l.done} of ${l.total}`),
    );
    if (me && (me.admin || l.addedBy === me.name)) {
      const cancel = el('button', 'quiet', l.reading ? 'Cancel' : 'Cancel the rest');
      cancel.addEventListener('click', () => {
        if (!send({ type: 'cancelList', listId: l.id })) notice('Not connected. Try again in a moment.');
      });
      li.append(cancel);
    }
    return li;
  }));
  renderPlaylist();
  if (focused) document.querySelector(`#lists li[data-id="${focused}"] button`)?.focus();
}

// The whole page accepts a drop, so a near miss does not open the file instead.
const hasFiles = (e) => e.dataTransfer?.types.includes('Files');
let dragTimer;
addEventListener('dragover', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  if ($('room').hidden) return void (e.dataTransfer.dropEffect = 'none');
  e.dataTransfer.dropEffect = 'copy';
  document.body.classList.add('dragging');
  clearTimeout(dragTimer);
  dragTimer = setTimeout(() => document.body.classList.remove('dragging'), 250);
});
addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  document.body.classList.remove('dragging');
  if (!$('room').hidden) addFiles(e.dataTransfer.files);
});
addEventListener('beforeunload', (e) => {
  if (uploads.some((u) => u.active)) e.preventDefault();
});

// ---------- shared web browser ----------
// The server sends pictures of the page. The person in control sends back what
// they do with the mouse and keyboard.

let people = [];
let browser = { available: false, open: false, view: 'video' };
let shown = 'video';
const inControl = () => Boolean(browser.open && browser.ready && browser.mine);
const steer = (action, extra) => inControl() && send({ type: 'browserDo', do: action, ...extra });

let watching = false;
let refusedAt = 0; // since when the browser hasn't allowed sound
function watchBrowser(again) {
  const on = shown === 'browser' && browser.open;
  if (on === watching && !again) return;
  watching = on;
  send({ type: 'browserWatch', on, sound: on && browserVolume() > 0 });
  refusedAt = 0;
  if (!on) $('hear').hidden = true;
}

// Everyone has their own volume here, apart from the one for the videos.
const heard = { level: Number(localStorage.getItem('browser-volume') ?? 1), muted: localStorage.getItem('browser-muted') === '1' };
if (!(heard.level > 0 && heard.level <= 1)) heard.level = 1;
const browserVolume = () => (heard.muted ? 0 : heard.level);

function renderBrowserVolume() {
  const level = browserVolume();
  setSoundLevel(level);
  setIcon($('browser-mute'), level ? 'sound' : 'muted', level ? 'Mute' : 'Turn on sound');
  $('browser-volume').value = level;
  $('browser-volume').style.setProperty('--fill', `${level * 100}%`);
  if (!level) $('hear').hidden = true;
}
function setBrowserVolume(change) {
  const before = browserVolume() > 0;
  Object.assign(heard, change);
  localStorage.setItem('browser-volume', heard.level);
  localStorage.setItem('browser-muted', heard.muted ? '1' : '');
  renderBrowserVolume();
  if (before !== browserVolume() > 0) watchBrowser(true);
}
$('browser-mute').addEventListener('click', () => setBrowserVolume({ muted: !heard.muted }));
$('browser-volume').addEventListener('input', () => {
  const level = Number($('browser-volume').value);
  setBrowserVolume(level ? { level, muted: false } : { muted: true });
});
renderBrowserVolume();

function hearPacket(data) {
  if (!watching || !browserVolume()) return;
  if (playSound(data)) {
    refusedAt = 0;
    $('hear').hidden = true;
    return;
  }
  // Often it works without a tap, only a moment later.
  if (!refusedAt) wakeSound();
  refusedAt ||= Date.now();
  if (Date.now() - refusedAt > 700) $('hear').hidden = false;
}
for (const event of ['click', 'touchend', 'keydown']) {
  document.addEventListener(event, () => {
    if (!browser.available || !me) return;
    wakeSound();
    refusedAt = 0;
    $('hear').hidden = true;
  }, { capture: true, passive: true });
}

function show(name) {
  shown = browser.available ? name : 'video';
  $('watch').hidden = shown !== 'video';
  $('browse').hidden = shown !== 'browser';
  $('view-video').setAttribute('aria-pressed', shown === 'video');
  $('view-browser').setAttribute('aria-pressed', shown === 'browser');
  watchBrowser();
}
for (const name of ['video', 'browser']) {
  $(`view-${name}`).addEventListener('click', () => {
    show(name);
    if (me?.admin) send({ type: 'view', view: name });
  });
}

function renderBrowser() {
  $('views').hidden = !browser.available;
  $('browser-off').hidden = Boolean(browser.open && browser.ready);
  $('browser-on').hidden = !browser.open || !browser.ready;
  $('browser-off-text').textContent = browser.open ? 'Opening the browser…'
    : me?.admin ? 'To open the shared browser, press “Start the browser” on the admin page, on your home network. Everyone in the room then sees the page you open, including anything private on it.'
      : 'The admin hasn’t opened the shared browser yet.';
  watchBrowser();
  if (!browser.open) {
    $('picture').getContext('2d').clearRect(0, 0, 1280, 800);
    $('pointer').hidden = true;
    $('typing').value = '';
    $('browser-address').value = '';
  }
  if (!browser.open || !browser.ready) return;

  const mine = inControl();
  $('screen').classList.toggle('mine', mine);
  if (mine && !browser.everyone) $('pointer').hidden = true;
  if (!mine) $('choices').hidden = true;
  for (const id of ['browser-back', 'browser-forward', 'browser-reload', 'browser-go', 'browser-new']) $(id).hidden = !mine;
  $('browser-address').readOnly = !mine;
  if (document.activeElement !== $('browser-address') || !mine) $('browser-address').value = browser.url;
  $('browser-hint').hidden = !mine || $('youtube-form').hidden || !youtubeVideo(browser.url);
  $('browser-bar').classList.toggle('loading', browser.loading);
  $('browser-tabs').replaceChildren(...browser.tabs.map((t) => {
    const li = el('li', t.active ? 'active' : '');
    const pick = el('button', 'quiet name', t.title);
    pick.title = t.title;
    pick.disabled = !mine;
    if (t.active) pick.setAttribute('aria-current', 'true');
    pick.addEventListener('click', () => steer('tab', { id: t.id }));
    li.append(pick);
    if (mine && browser.tabs.length > 1) {
      const x = el('button', 'quiet close', '×');
      x.setAttribute('aria-label', `Close ${t.title}`);
      x.addEventListener('click', () => steer('closeTab', { id: t.id }));
      li.append(x);
    }
    return li;
  }));

  $('browser-address').placeholder = mine ? 'Search or type a web address' : 'You can only watch at the moment';
  $('browser-who').textContent = browser.everyone ? 'Everyone is in control'
    : mine ? 'You are in control'
    : `${browser.controller} is in control${browser.controller === me?.name ? ' on another sign-in. To use this one, choose it on the admin page' : ''}`;
  $('browser-keyboard').hidden = !mine || !matchMedia('(pointer: coarse)').matches;
  $('browser-close').hidden = !browser.owner;
  $('browser-return').hidden = !mine || browser.owner || browser.everyone;
  $('browser-give').hidden = !browser.owner;
  if (document.activeElement !== $('browser-people')) {
    const everyone = el('option', '', 'Everyone');
    everyone.dataset.everyone = '1';
    $('browser-people').replaceChildren(everyone, ...people.map((name) => {
      const option = el('option', '', name === me?.name ? `${name} (you)` : name);
      option.value = name;
      option.selected = !browser.everyone && name === browser.controller;
      return option;
    }));
  }

  const { dialog } = browser;
  const opening = dialog && $('browser-dialog').hidden;
  $('browser-dialog').hidden = !dialog;
  if (dialog) {
    $('dialog-text').textContent = dialog.text;
    $('dialog-value').hidden = dialog.kind !== 'prompt';
    $('dialog-cancel').hidden = dialog.kind === 'alert';
    for (const b of $('browser-dialog').querySelectorAll('button')) b.disabled = !mine;
    if (opening) {
      $('dialog-value').value = dialog.value;
      // Nobody is pulled out of what they are writing.
      if (mine && !document.activeElement.matches('#chat-text, #browser-address')) $('browser-dialog').querySelector(dialog.kind === 'prompt' ? 'input' : 'button').focus();
    }
  }
}

let drawing = false;
let nextPicture = null;
async function showPicture(data) {
  nextPicture = data;
  if (drawing) return;
  drawing = true;
  while (nextPicture) {
    const now = nextPicture;
    nextPicture = null;
    try {
      const image = await createImageBitmap(new Blob([now], { type: 'image/jpeg' }));
      if (browser.open) $('picture').getContext('2d').drawImage(image, 0, 0, 1280, 800);
      image.close();
    } catch {}
  }
  drawing = false;
}

let pointerTimer;
function showPointer({ x, y, down }) {
  const pointer = $('pointer');
  pointer.hidden = false;
  pointer.style.left = `${x * 100}%`;
  pointer.style.top = `${y * 100}%`;
  if (down) {
    pointer.classList.remove('click');
    void pointer.offsetWidth; // starts the ring again for every click
    pointer.classList.add('click');
  }
  clearTimeout(pointerTimer);
  pointerTimer = setTimeout(() => (pointer.hidden = true), 8000);
}

function showChoices({ x, y, options }) {
  const list = $('choices');
  list.replaceChildren(...options.map((o, index) => {
    const li = el('li');
    const button = el('button', 'quiet', o.text || ' ');
    button.disabled = o.off;
    if (o.on) button.setAttribute('aria-current', 'true');
    button.addEventListener('click', () => {
      list.hidden = true;
      steer('choose', { index });
      focusTyping();
    });
    li.append(button);
    return li;
  }));
  list.hidden = false;
  list.style.left = `${Math.min(x, 0.7) * 100}%`;
  list.style.top = y > 0.6 ? 'auto' : `${y * 100}%`;
  list.style.bottom = y > 0.6 ? `${(1 - y) * 100}%` : 'auto';
  (list.querySelector('[aria-current]') ?? list.querySelector('button'))?.focus();
}
$('choices').addEventListener('keydown', (e) => {
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (e.key === 'Escape') {
    $('choices').hidden = true;
    focusTyping();
  } else if (step) {
    const all = [...$('choices').querySelectorAll('button:enabled')];
    all[all.indexOf(document.activeElement) + step]?.focus();
  } else return;
  e.preventDefault();
});

$('browser-close').addEventListener('click', () => {
  const button = $('browser-close');
  if (button.classList.contains('sure')) return void send({ type: 'browserClose' });
  button.classList.add('sure');
  button.textContent = 'Close and sign out everywhere?';
  setTimeout(() => {
    button.classList.remove('sure');
    button.textContent = 'Close browser';
  }, 4000);
});
$('browser-people').addEventListener('change', () => {
  const [chosen] = $('browser-people').selectedOptions;
  send({ type: 'browserControl', name: chosen.value, everyone: Boolean(chosen.dataset.everyone) });
  $('browser-people').blur();
});
$('browser-return').addEventListener('click', () => send({ type: 'browserControl' }));
$('browser-bar').addEventListener('submit', (e) => {
  e.preventDefault();
  steer('go', { url: $('browser-address').value });
  focusTyping();
});
// YouTube often ends videos in a browser that runs on a server.
function youtubeVideo(address) {
  try {
    const url = new URL(address);
    const id = /(^|\.)youtube\.com$/.test(url.hostname) && (url.pathname === '/watch' ? url.searchParams.get('v') : /^\/shorts\/([^/]+)/.exec(url.pathname)?.[1]);
    return /^[\w-]{11}$/.test(id || '') ? `https://www.youtube.com/watch?v=${id}` : null;
  } catch {
    return null;
  }
}
$('hint-add').addEventListener('click', async () => {
  $('hint-add').disabled = true;
  try {
    await api('POST', '/api/youtube', { link: youtubeVideo(browser.url), whole: false });
    $('view-video').click();
    notice('Added to the playlist. The server is getting it from YouTube.');
  } catch (err) {
    if (err.status === 401) showLogin();
    else notice(err.message);
  }
  $('hint-add').disabled = false;
});
$('browser-address').addEventListener('focus', () => inControl() && $('browser-address').select());
$('browser-back').addEventListener('click', () => steer('history', { step: -1 }));
$('browser-forward').addEventListener('click', () => steer('history', { step: 1 }));
$('browser-reload').addEventListener('click', () => steer('history', { step: 0 }));
$('browser-new').addEventListener('click', () => {
  steer('newTab');
  $('browser-address').focus();
});
$('browser-dialog').addEventListener('submit', (e) => {
  e.preventDefault();
  steer('dialog', { accept: true, value: $('dialog-value').value });
});
$('dialog-cancel').addEventListener('click', () => steer('dialog', { accept: false }));
$('browser-keyboard').addEventListener('click', () => $('typing').focus());
const focusTyping = () => inControl() && !matchMedia('(pointer: coarse)').matches && $('typing').focus({ preventScroll: true });

// The mouse. A finger scrolls when it moves and clicks when it doesn't.
const picture = $('picture');
const modifiersOf = (e) => (e.altKey ? 1 : 0) | (e.ctrlKey || e.metaKey ? 2 : 0) | (e.shiftKey ? 8 : 0);
const placeOf = (e) => {
  const box = picture.getBoundingClientRect();
  return { x: ((e.clientX - box.left) / box.width) * 1280, y: ((e.clientY - box.top) / box.height) * 800, modifiers: modifiersOf(e) };
};
const buttonOf = (e) => ['left', 'middle', 'right'][e.button] ?? 'left';
let held = null;
let touch = null;
let lastMove = 0;
let laterMove;
let clicks = { at: 0, x: 0, y: 0, count: 0 };

function countClick(place) {
  const near = Math.abs(place.x - clicks.x) < 6 && Math.abs(place.y - clicks.y) < 6;
  clicks = { at: Date.now(), x: place.x, y: place.y, count: near && Date.now() - clicks.at < 450 ? clicks.count + 1 : 1 };
  return clicks.count;
}
picture.addEventListener('pointerdown', (e) => {
  if (!inControl()) return;
  e.preventDefault();
  $('choices').hidden = true;
  if (e.pointerType === 'touch') {
    touch = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
    picture.setPointerCapture(e.pointerId);
    return;
  }
  focusTyping();
  picture.setPointerCapture(e.pointerId);
  held = buttonOf(e);
  const place = placeOf(e);
  steer('mouse', { kind: 'down', ...place, button: held, count: countClick(place) });
});
picture.addEventListener('pointermove', (e) => {
  if (!inControl()) return;
  if (e.pointerType === 'touch') {
    if (touch?.id !== e.pointerId) return;
    const dx = touch.x - e.clientX;
    const dy = touch.y - e.clientY;
    if (!touch.moved && Math.hypot(dx, dy) < 8) return;
    const scale = 1280 / picture.getBoundingClientRect().width;
    Object.assign(touch, { x: e.clientX, y: e.clientY, moved: true });
    steer('mouse', { kind: 'wheel', ...placeOf(e), dx: dx * scale, dy: dy * scale });
    return;
  }
  const move = () => {
    lastMove = performance.now();
    steer('mouse', { kind: 'move', ...placeOf(e), held: Boolean(held), button: held });
  };
  clearTimeout(laterMove);
  const wait = 33 - (performance.now() - lastMove);
  if (wait <= 0) move();
  else laterMove = setTimeout(move, wait);
});
picture.addEventListener('pointerup', (e) => {
  clearTimeout(laterMove);
  const place = placeOf(e);
  if (e.pointerType === 'touch') {
    if (touch?.id === e.pointerId && !touch.moved) {
      const count = countClick(place);
      for (const kind of ['move', 'down', 'up']) steer('mouse', { kind, ...place, count });
    }
    touch = null;
  } else if (held) {
    steer('mouse', { kind: 'up', ...place, button: held, count: clicks.count });
    held = null;
  }
});
picture.addEventListener('pointercancel', () => {
  touch = null;
  held = null;
});
picture.addEventListener('contextmenu', (e) => inControl() && e.preventDefault());
picture.addEventListener('wheel', (e) => {
  if (!inControl()) return;
  e.preventDefault();
  const unit = [1, 40, 800][e.deltaMode];
  steer('mouse', { kind: 'wheel', ...placeOf(e), dx: e.deltaX * unit, dy: e.deltaY * unit });
}, { passive: false });

// The keyboard. Keys go over one by one. Whatever a phone's keyboard, an input
// method or a paste puts into the hidden box goes over as text.
const typing = $('typing');
const EMPTY = ' '; // so that deleting on a phone can be noticed
const clearTyping = () => {
  typing.value = EMPTY;
  typing.setSelectionRange(1, 1);
};
const OWN_KEYS = /^(F5|F11|F12)$/;
function key(e, kind) {
  const command = (e.ctrlKey || e.metaKey) && !e.getModifierState('AltGraph');
  if (e.isComposing || ['Dead', 'Process', 'Unidentified'].includes(e.key) || OWN_KEYS.test(e.key)) return;
  if (command && /^[rtnwlpv+=0-]$/i.test(e.key)) return; // these stay with the person's own browser
  e.preventDefault();
  const typed = command ? '' : e.key === 'Enter' ? '\r' : e.key.length === 1 ? e.key : '';
  steer('key', { kind, key: e.key, code: e.code, keyCode: e.keyCode, text: typed, repeat: e.repeat, modifiers: typed && e.key.length === 1 ? (e.shiftKey ? 8 : 0) : modifiersOf(e) });
}
typing.addEventListener('focus', clearTyping);
typing.addEventListener('keydown', (e) => key(e, 'down'));
typing.addEventListener('keyup', (e) => key(e, 'up'));
function sendTyped(e) {
  if (e.isComposing) return;
  if (e.inputType?.startsWith('delete')) {
    for (const kind of ['down', 'up']) steer('key', { kind, key: 'Backspace', code: 'Backspace', keyCode: 8, text: '', modifiers: 0 });
  } else if (typing.value.length > 1) steer('type', { text: typing.value.slice(1) });
  clearTyping();
}
typing.addEventListener('input', sendTyped);
typing.addEventListener('compositionend', () => sendTyped({}));

// ---------- chat ----------

let lastMessage = null;

function addMessage(m, bulk = false) {
  const list = $('messages');
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  const li = el('li');
  if (m.system) {
    li.className = 'system';
    li.textContent = m.text;
  } else {
    const same = lastMessage && !lastMessage.system && lastMessage.from === m.from && m.at - lastMessage.at < 180_000;
    if (same) li.classList.add('same');
    if (m.from === me?.name) li.classList.add('mine');
    if (!same) {
      const at = new Date(m.at);
      const today = at.toDateString() === new Date().toDateString();
      const time = el('time', '', at.toLocaleString([], today
        ? { hour: 'numeric', minute: '2-digit' }
        : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }));
      time.dateTime = at.toISOString();
      li.append(el('span', 'who', m.from), time);
    }
    li.append(el('div', 'text', m.text));
  }
  lastMessage = m;
  list.append(li);
  while (list.children.length > 500) list.firstChild.remove();
  if (!bulk && (atBottom || m.from === me?.name)) list.scrollTop = list.scrollHeight;
}

const chatText = $('chat-text');
const fitChatText = () => {
  chatText.style.height = 'auto';
  chatText.style.height = `${chatText.scrollHeight + 2}px`;
};
chatText.addEventListener('input', fitChatText);
chatText.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $('chat-form').requestSubmit();
  }
});
$('chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!chatText.value.trim()) return;
  if (!send({ type: 'chat', text: chatText.value })) return notice('Not connected. Your message was not sent.');
  chatText.value = '';
  fitChatText();
  chatText.focus();
});

// ---------- start ----------

const inviteLink = /^#invite=([\w-]+)$/.exec(location.hash);
if (inviteLink) history.replaceState(null, '', '/'); // keep the code out of history
if (inviteLink) {
  showLogin();
  $('invite-form').elements.code.value = inviteLink[1];
  showInvite();
  $('invite-form').requestSubmit();
} else {
  api('GET', '/api/me').then(showRoom, showLogin);
}
