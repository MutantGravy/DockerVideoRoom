const $ = (id) => document.getElementById(id);
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const day = (ms) => new Date(ms).toLocaleDateString([], { year: 'numeric', month: 'long', day: 'numeric' });

let state = null;

async function api(method, url, body) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new Error('Can’t reach the server. Check that it is running and try again.');
  }
  const data = await res.json().catch(() => ({}));
  if (res.ok) return data;
  if (res.status === 401 && state) {
    state = null;
    show('login');
  }
  throw Object.assign(new Error(data.error || 'Something went wrong.'), { data });
}

function show(id) {
  for (const page of ['setup', 'login', 'admin']) $(page).hidden = page !== id;
}

// Runs `action` when the form is sent, and shows its error or its answer.
function onSubmit(id, action) {
  $(id).addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const button = form.querySelector('.primary');
    const error = form.querySelector('.error');
    const good = form.querySelector('.good');
    error.textContent = '';
    if (good) good.textContent = '';
    button.disabled = true;
    try {
      const said = await action(form.elements, form);
      if (good && said) good.textContent = said;
    } catch (err) {
      error.textContent = err.message;
    } finally {
      button.disabled = Boolean(id === 'le-form' && state?.letsencrypt.working);
    }
  });
}
const same = (a, b) => {
  if (a.value !== b.value) throw new Error('The two passwords are different.');
};

// ---------- showing the current state ----------

const roomAddress = () => {
  const { address, outsidePort } = state.settings;
  const port = outsidePort === 443 ? '' : `:${outsidePort}`;
  if (address) return address + port;
  const name = !state.certificate.temporary && state.certificate.names.find((n) => !n.includes('*') && /[a-z]/i.test(n));
  return name ? `https://${name}${port}` : '';
};

// The admin page moved to another port: follow it there. Signing in carries over.
function follow(before, next) {
  if (!before || before.http === next.ports.http) return false;
  document.body.replaceChildren(el('p', 'moving', `Moving to port ${next.ports.http}…`));
  setTimeout(() => location.assign(`http://${location.hostname}:${next.ports.http}/`), 600);
  return true;
}

function render(next, { settings = false } = {}) {
  if (follow(state?.ports, next)) return;
  state = next;
  $('title').textContent = state.settings.roomName;
  document.title = `${state.settings.roomName} admin`;
  renderUsers();
  renderCertificate();
  // Only when asked, so that saving one form doesn't undo typing in another.
  if (settings) {
    const form = $('settings-form').elements;
    for (const [name, value] of Object.entries(state.settings)) if (form[name]) form[name].value = value;
    fillInviteDays(state.settings.inviteDays);
    $('sites-form').elements.sites.value = state.settings.browserSites.join('\n');
    form.httpPort.value = state.ports.http;
    form.httpsPort.value = state.ports.https;
  }
  showSpace(state.freeGB);
  renderBans(state.bans);
  renderTools();
  renderBrowser(state.browser);
  loadLog();
  $('port-warning').textContent = state.ports.httpsError && `The room is not running. ${state.ports.httpsError}`;
  $('port-warning').hidden = !state.ports.httpsError;
  document.querySelector('.forward').textContent = `port ${state.ports.https} on this server (${location.hostname})`;
  renderLetsEncrypt(settings);
  $('le-port').textContent = `Your outside port is ${state.settings.outsidePort}, but Let’s Encrypt only checks port 443. Forward port 443 to the room as well, or upload your own certificate.`;
  $('le-port').hidden = state.settings.outsidePort === 443;
  $('settings-form').elements.address.placeholder = roomAddress().replace(/:\d+$/, '') || 'https://watch.example.com';
  $('password-form').elements.username.value = state.me;
  if (next.invite) showInvite(next.invite);
  show('admin');
}

const showSpace = (gb) => document.querySelectorAll('.space').forEach((p) => {
  p.textContent = `The server has ${gb >= 10 ? Math.floor(gb) : gb.toFixed(1)} GB free. A video needs about twice its size while it is converted.`;
});

// The request runs on the server; this asks how it is going until it ends.
let watching = false;
function renderLetsEncrypt(fill) {
  const { domain, working, error } = state.letsencrypt;
  const form = $('le-form');
  if (fill && domain) form.elements.domain.value = domain;
  $('le-working').textContent = working ?? '';
  $('le-working').hidden = !working;
  form.querySelector('.primary').disabled = Boolean(working);
  if (!working && error) form.querySelector('.error').textContent = error;
  if (!working || watching) return;
  watching = true;
  form.querySelector('.error').textContent = '';
  form.querySelector('.good').textContent = '';
  setTimeout(async () => {
    watching = false;
    try {
      const next = await api('GET', '/api/status');
      render(next);
      if (!next.letsencrypt.working && !next.letsencrypt.error) {
        form.querySelector('.good').textContent = 'Done. The room has its certificate, and it will renew by itself.';
      }
    } catch (err) {
      form.querySelector('.error').textContent = err.message;
      form.querySelector('.primary').disabled = false;
    }
  }, 1500);
}

function renderCertificate() {
  const { temporary, names, issuer, starts, expires, chainMissing } = state.certificate;
  const daysLeft = Math.floor((expires - Date.now()) / 86_400_000);
  let warning = '';
  if (temporary) warning = 'The room is using a temporary certificate, so browsers show a security warning. Get a certificate below to remove it.';
  else if (daysLeft < 0) warning = 'This certificate has expired. Install a new one now.';
  else if (state.letsencrypt.auto) {
    // Renewal starts with a third of the lifetime left, so this means it failed.
    if (expires - Date.now() < (expires - starts) / 4) {
      warning = `This certificate expires on ${day(expires)} and hasn’t renewed by itself. Press Get certificate to see why.`;
    }
  } else if (daysLeft < 21) warning = `This certificate expires in ${daysLeft} ${daysLeft === 1 ? 'day' : 'days'}. Install a new one soon.`;
  else if (chainMissing) warning = 'The chain file is missing, so some phones may refuse the link. Install the certificate again and include the chain (often called “fullchain” or “ca-bundle”).';
  $('cert-warning').textContent = warning;
  $('cert-warning').hidden = !warning;
  $('cert-info').textContent = temporary ? '' : `For ${names.join(', ') || 'an unnamed site'}. Issued by ${issuer || 'an unknown issuer'}. Expires ${day(expires)}.${
    state.letsencrypt.auto ? ' It renews by itself.' : ''}`;
}

function confirmButton(label, sureLabel, action, errorId = 'users-error') {
  const button = el('button', 'quiet', label);
  button.addEventListener('click', async () => {
    if (!button.classList.contains('sure')) {
      button.classList.add('sure');
      button.textContent = sureLabel;
      setTimeout(() => {
        button.classList.remove('sure');
        button.textContent = label;
      }, 4000);
      return;
    }
    $(errorId).textContent = '';
    try {
      render(await action());
    } catch (err) {
      $(errorId).textContent = err.message;
    }
  });
  return button;
}

function renderUsers() {
  $('users').replaceChildren(...state.users.map((u) => {
    const li = el('li');
    const who = el('div', 'who', u.name);
    who.append(el('span', '', u.name === state.me ? 'Admin, this is you'
      : u.admin ? 'Admin'
      : u.status === 'active' ? 'Has a password'
        : u.status === 'invited' ? `Hasn’t used their invite code yet. It ${u.expires === null ? 'has no time limit' : `works until ${day(u.expires)}`}`
          : 'Their invite code has expired'));
    li.append(who);
    const role = (admin) => () => api('POST', '/api/users/admin', { username: u.name, admin });
    if (u.admin && u.name !== state.me) li.append(confirmButton('Not an admin', 'Make a normal user?', role(false)));
    if (!u.admin) {
      const active = u.status === 'active';
      if (active) li.append(confirmButton('Make admin', 'Give full access?', role(true)));
      li.append(
        confirmButton(active ? 'Reset password' : 'New code', active ? 'Sign out and reset?' : 'Replace code?', () => {
          return api('POST', '/api/users/reset', { username: u.name, days: inviteDays() });
        }),
        confirmButton('Remove', 'Remove them?', () => {
          if ($('invite-name').textContent === u.name) $('invite').hidden = true;
          return api('POST', '/api/users/remove', { username: u.name });
        }),
      );
    }
    return li;
  }));
}

// ---------- security log and bans ----------

const when = (ms) => new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const isPublic = (address) => address && !/^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|f[cde]|0:)/i.test(address);

async function loadLog() {
  try {
    const { entries, bans, browser } = await api('GET', '/api/log');
    renderBans(bans);
    renderBrowser(browser);
    const banned = new Set(bans.map((b) => b.address));
    const all = $('log-all').checked;
    const shown = entries.filter((e) => all || e.level === 'alert');
    $('log-empty').hidden = shown.length > 0;
    $('log').replaceChildren(...shown.map((e) => {
      const li = el('li', e.level);
      const what = el('div', 'what', e.text);
      if (e.count > 1) what.append(' ', el('span', 'times', `×${e.count}`));
      if (e.address) what.append(el('span', 'from', `From ${e.address}`));
      li.append(el('time', '', when(e.last ?? e.at)), what);
      if (e.level === 'alert' && isPublic(e.address) && !banned.has(e.address)) {
        const ban = el('button', 'quiet', 'Ban');
        ban.setAttribute('aria-label', `Ban ${e.address}`);
        ban.addEventListener('click', () => {
          $('ban-form').elements.address.value = e.address;
          $('ban-form').scrollIntoView({ block: 'center', behavior: 'smooth' });
          $('ban-form').elements.hours.focus();
        });
        li.append(ban);
      }
      return li;
    }));
  } catch {}
}
$('log-all').addEventListener('change', loadLog);
setInterval(() => {
  if (state && !document.hidden) loadLog();
}, 10_000);

function renderBans(bans) {
  $('bans').replaceChildren(...bans.map((b) => {
    const li = el('li');
    const what = el('div', 'what', b.address);
    what.append(el('span', 'why', `${b.why}. ${b.until ? `Until ${when(b.until)}` : 'Until you lift it'}`));
    const lift = el('button', 'quiet', 'Lift ban');
    lift.setAttribute('aria-label', `Lift the ban on ${b.address}`);
    lift.addEventListener('click', async () => render(await api('POST', '/api/bans/remove', { address: b.address })));
    li.append(what, lift);
    return li;
  }));
}

// ---------- shared web browser ----------

function renderBrowser({ available, open, controller, admins }) {
  $('browser-state').textContent = !available
    ? 'Not available, because its container isn’t running. It comes with docker-compose.yml.'
    : open ? `It is open, and ${controller === 'Everyone' ? 'everyone' : controller} has control.` : 'It is closed.';
  $('browser-start').hidden = open;
  $('browser-start').disabled = !available;
  $('browser-close').hidden = !open;
  // Only needed when an admin is in the room more than once, or there are several.
  $('browser-admins').hidden = admins.length < 1 || (admins.length === 1 && admins[0].owner);
  $('browser-admins').querySelector('ul').replaceChildren(...admins.map((a) => {
    const li = el('li');
    const who = el('div', 'who', a.name);
    who.append(el('span', '', `From ${a.address}, in the room since ${when(a.since)}`));
    li.append(who);
    if (a.owner) li.append(el('span', '', 'Has the browser'));
    else {
      const move = el('button', '', 'Give the browser');
      move.addEventListener('click', async () => {
        $('browser-error').textContent = '';
        try {
          render(await api('POST', '/api/browser/owner', { id: a.id }));
        } catch (err) {
          $('browser-error').textContent = err.message;
        }
      });
      li.append(move);
    }
    return li;
  }));
}
for (const action of ['start', 'close']) {
  $(`browser-${action}`).addEventListener('click', async () => {
    $('browser-error').textContent = '';
    try {
      render(await api('POST', `/api/browser/${action}`));
    } catch (err) {
      $('browser-error').textContent = err.message;
    }
  });
}
onSubmit('sites-form', async (form) => {
  const next = await api('POST', '/api/browser/sites', { sites: form.sites.value });
  render(next);
  form.sites.value = next.settings.browserSites.join('\n');
  return next.settings.browserSites.length ? 'Saved. Other sites are blocked.' : 'Saved. Every public website is allowed.';
});

// ---------- invites ----------

const inviteDays = () => ($('invite-days').value === 'other' ? $('invite-number').value : $('invite-days').value);
function fillInviteDays(days) {
  const listed = [...$('invite-days').options].some((o) => o.value === String(days));
  $('invite-days').value = listed ? days : 'other';
  if (!listed) $('invite-number').value = days;
  $('invite-other').hidden = listed;
  $('invite-number').disabled = listed;
}
$('invite-days').addEventListener('change', () => {
  $('invite-other').hidden = $('invite-days').value !== 'other';
  $('invite-number').disabled = $('invite-other').hidden;
});

function showInvite({ name, code, expires }) {
  $('invite-name').textContent = name;
  $('invite-code').textContent = code;
  const address = roomAddress();
  $('copy-link').hidden = !address;
  $('invite-help').textContent = `Send it to ${name}. It works once, ${expires === null ? 'with no time limit' : `until ${day(expires)}`}, and lets them create their own password. `
    + `You won’t be able to see it again here, but you can always make a new one.${
      address ? '' : ' To get a link you can send, fill in the web address under Room settings.'}`;
  $('invite').hidden = false;
  $('invite').scrollIntoView({ block: 'nearest' });
}

// The modern clipboard is not available on plain HTTP pages.
function copy(button, text) {
  const box = el('textarea');
  box.value = text;
  document.body.append(box);
  box.select();
  const done = document.execCommand('copy');
  box.remove();
  const label = button.textContent;
  button.textContent = done ? 'Copied' : 'Select the code and copy it';
  setTimeout(() => (button.textContent = label), 1800);
}
$('copy-code').addEventListener('click', (e) => copy(e.target, $('invite-code').textContent));
$('copy-link').addEventListener('click', (e) => copy(e.target, `${roomAddress()}/#invite=${$('invite-code').textContent}`));
$('invite-done').addEventListener('click', () => {
  $('invite').hidden = true;
  $('invite-code').textContent = '';
});

// ---------- forms ----------

let setupPorts = null;
onSubmit('setup-form', async ({ roomName, maxUploadGB, httpPort, httpsPort, username, password, again }, form) => {
  same(password, again);
  const next = await api('POST', '/api/setup', {
    roomName: roomName.value, maxUploadGB: maxUploadGB.value, httpPort: httpPort.value, httpsPort: httpsPort.value,
    username: username.value, password: password.value,
  });
  if (follow(setupPorts, next)) return;
  form.reset();
  render(next, { settings: true });
});

onSubmit('login-form', async ({ username, password }, form) => {
  const next = await api('POST', '/api/login', { username: username.value, password: password.value });
  form.reset();
  render(next, { settings: true });
});

onSubmit('user-form', async ({ username }) => {
  const next = await api('POST', '/api/users', { username: username.value, days: inviteDays() });
  username.value = '';
  render(next);
});

const asBase64 = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result.split(',')[1] ?? '');
  reader.onerror = () => reject(new Error(`${file.name} could not be read.`));
  reader.readAsDataURL(file);
});
onSubmit('cert-form', async ({ files, passphrase }, form) => {
  const chosen = [...files.files];
  if (chosen.reduce((sum, f) => sum + f.size, 0) > 1_000_000) throw new Error('Those files are too large to be a certificate.');
  const next = await api('POST', '/api/certificate', {
    files: await Promise.all(chosen.map(asBase64)),
    passphrase: passphrase.value,
  });
  form.reset();
  render(next);
  return 'Installed. The room is using it now.';
});

onSubmit('ban-form', async ({ address, hours }, form) => {
  const next = await api('POST', '/api/bans', { address: address.value, hours: hours.value });
  form.reset();
  render(next);
});

onSubmit('le-form', async ({ domain, agree }) => {
  render(await api('POST', '/api/letsencrypt', { domain: domain.value, agree: agree.checked }));
});

// ---------- YouTube, tools and cookies ----------

const ABOUT = {
  'yt-dlp': ['Downloads YouTube videos.', 'https://github.com/yt-dlp/yt-dlp', 'GPL 3 or later'],
  deno: ['Helps yt-dlp with YouTube. Recommended.', 'https://github.com/denoland/deno', 'MIT License'],
  ffmpeg: ['Converts videos.', 'https://github.com/wader/static-ffmpeg', 'GPL 3 or later'],
};
const TOOL_NAMES = { ffmpeg: 'FFmpeg', deno: 'Deno' };

let watchingTools = false;
function renderTools() {
  const { programs, node } = state.tools;
  const row = (name, version, newest, about) => {
    const li = el('li');
    const who = el('div', 'who', version ? `${name} ${version}` : name);
    if (newest) who.append(el('strong', 'newest', `Version ${newest} is out`));
    who.append(about);
    li.append(who);
    return li;
  };

  const ytdlp = programs.find((p) => p.name === 'yt-dlp');
  const deno = programs.find((p) => p.name === 'deno');
  $('youtube-state').textContent = !ytdlp.version
    ? 'YouTube links are off. Download yt-dlp and Deno to let everyone in the room add YouTube videos.'
    : `YouTube links are on. Everyone in the room can add videos.${deno.version ? '' : ' Download Deno too, because some videos need it.'}`;

  $('tools').replaceChildren(...programs.map((p) => {
    const [what, link, license] = ABOUT[p.name];
    const about = el('span', '', `${what}${p.builtIn ? ' Came with the room.' : ''} `);
    const source = el('a', '', license);
    Object.assign(source, { href: link, target: '_blank', rel: 'noreferrer' });
    about.append(source);
    const li = row(TOOL_NAMES[p.name] ?? p.name, p.version, p.newest, about);
    if (p.working || p.error || p.said) li.firstChild.append(el('span', p.error ? 'error' : 'good', p.working || p.error || p.said));
    const button = el('button', p.newest || !p.version ? 'primary' : '', p.version ? 'Update' : 'Download');
    button.setAttribute('aria-label', `${button.textContent} ${p.name}`);
    button.disabled = Boolean(p.working);
    const problem = el('span', 'error');
    problem.id = `problem-${p.name}`;
    li.firstChild.append(problem);
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        render(await api('POST', '/api/tools/update', { name: p.name }));
      } catch (err) {
        problem.textContent = err.message;
        button.disabled = false;
      }
    });
    li.append(button);
    if (p.version && !p.builtIn && !p.working) {
      const back = p.name === 'ffmpeg';
      li.append(confirmButton(back ? 'Undo' : 'Remove', back ? 'Use the original?' : 'Remove it?',
        () => api('POST', '/api/tools/remove', { name: p.name }), problem.id));
    }
    return li;
  }), row('Node.js', node.version, node.newest, el('span', '', 'Runs the room. See below for how to update it.')));

  const { cookies, problem } = state.youtube;
  $('cookies-state').replaceChildren();
  if (cookies) {
    $('cookies-state').append(
      `Cookies from ${day(cookies.savedAt)} are in use. ${cookies.signedIn ? '' : 'They don’t belong to a signed-in account, so they may not help. '}`,
      confirmButton('Delete cookies', 'Delete them?', () => api('POST', '/api/cookies/remove'), 'cookies-error'),
    );
  }
  $('youtube-problem').textContent = problem && `The last video that failed was “${problem.title}” on ${new Date(problem.at).toLocaleString()}. yt-dlp said: ${problem.text}`;
  $('youtube-problem').hidden = !problem;

  if (watchingTools || !programs.some((p) => p.working)) return;
  watchingTools = true;
  setTimeout(async () => {
    watchingTools = false;
    // A failed look is simply repeated, as the download goes on by itself.
    const next = await api('GET', '/api/status').catch((err) => (err.status === 401 ? null : state));
    if (next) render(next);
  }, 1000);
}

onSubmit('cookies-form', async ({ file }, form) => {
  if (file.files[0].size > 1_500_000) throw new Error('That file is too large to be a cookies.txt file.');
  const next = await api('POST', '/api/cookies', { text: await file.files[0].text() });
  form.reset();
  render(next);
  return 'Saved. New YouTube downloads use these cookies.';
});

onSubmit('settings-form', async (form) => {
  const next = await api('POST', '/api/settings', {
    roomName: form.roomName.value,
    address: form.address.value,
    maxUploadGB: form.maxUploadGB.value,
    maxHeight: form.maxHeight.value,
    maxListVideos: form.maxListVideos.value,
    httpPort: form.httpPort.value,
    httpsPort: form.httpsPort.value,
    outsidePort: form.outsidePort.value,
  });
  render(next, { settings: true });
  return 'Saved.';
});

onSubmit('password-form', async ({ current, password, again }, form) => {
  same(password, again);
  const next = await api('POST', '/api/password', { current: current.value, password: password.value });
  form.reset();
  render(next);
  return 'Password changed. Other places where you were signed in are signed out.';
});

$('logout').addEventListener('click', async () => {
  await api('POST', '/api/logout').catch(() => {});
  state = null;
  location.reload();
});

// ---------- start ----------

api('GET', '/api/status').then(
  (next) => render(next, { settings: true }),
  (err) => {
    if (!err.data?.setup) return show('login');
    $('setup-form').elements.maxUploadGB.value = err.data.maxUploadGB;
    setupPorts = err.data.ports;
    $('setup-form').elements.httpPort.value = setupPorts.http;
    $('setup-form').elements.httpsPort.value = setupPorts.https;
    showSpace(err.data.freeGB);
    show('setup');
  },
);
