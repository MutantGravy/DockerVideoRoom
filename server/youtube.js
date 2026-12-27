// Gets YouTube videos with yt-dlp. Only YouTube addresses are accepted, and
// only the video's ID is taken from them, so nobody in the room can use this
// to make the server open other addresses.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { HttpError } from './http.js';
import { freeSpace, spareSpace } from './space.js';
import { db } from './store.js';
import { program } from './tools.js';

const HOSTS = /^((www|m|music)\.)?youtube\.com$|^(www\.)?youtube-nocookie\.com$|^youtu\.be$/;
const SILENT_MS = 10 * 60 * 1000;

export const youtubeReady = () => Boolean(program('yt-dlp'));

export function videoIdFrom(link) {
  const typed = typeof link === 'string' ? link.trim().slice(0, 2000) : '';
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(typed) ? typed : `https://${typed}`);
  } catch {}
  if (!url || !HOSTS.test(url.hostname)) throw new HttpError(400, 'Paste a link to a YouTube video.');
  const id = url.hostname === 'youtu.be'
    ? url.pathname.slice(1)
    : url.pathname === '/watch' ? url.searchParams.get('v') : /^\/(?:shorts|live|embed|v)\/([^/]+)/.exec(url.pathname)?.[1];
  if (/^[\w-]{11}$/.test(id || '')) return id;
  throw new HttpError(400, url.searchParams.has('list')
    ? 'That is a link to a whole playlist. Open one video and paste its link.'
    : 'That link doesn’t lead to a video. Open the video on YouTube and copy its link.');
}

// ---------- cookies ----------
// A cookies file works like a password for the YouTube account it came from.
// It is never sent back to any page or written to a log.

let cookiesAt = 0; // tells a new upload from the one a download started with

export function cookieStatus() {
  try {
    const text = fs.readFileSync(config.cookiesFile, 'utf8');
    return { savedAt: fs.statSync(config.cookiesFile).mtimeMs, signedIn: /\t(LOGIN_INFO|__Secure-3PAPISID|SAPISID)\t/.test(text) };
  } catch {
    return null;
  }
}

function writeCookies(text) {
  const tmp = `${config.cookiesFile}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, config.cookiesFile);
}

export function saveCookies(text) {
  if (typeof text !== 'string') throw new HttpError(400, 'Choose your cookies.txt file.');
  // Browser add-ons often export every site. Only YouTube's are kept.
  const lines = text.split(/\r?\n/).filter((line) => {
    const parts = line.split('\t');
    return parts.length === 7 && /(^|\.)youtube\.com$/i.test(parts[0].replace(/^#HttpOnly_/, ''));
  });
  if (!lines.length) {
    throw new HttpError(400, /\t(TRUE|FALSE)\t/.test(text)
      ? 'That file has no YouTube cookies. Export it while a YouTube page is open.'
      : 'That isn’t a cookies.txt file. Export the cookies in the “Netscape” format.');
  }
  writeCookies(`# Netscape HTTP Cookie File\n${lines.join('\n')}\n`);
  cookiesAt = Date.now();
}

export function removeCookies() {
  fs.rmSync(config.cookiesFile, { force: true });
  cookiesAt = Date.now();
}

// ---------- downloading ----------

// What yt-dlp says, and what that means for the people in the room.
const REASONS = [
  [/not a bot|confirm you.re not/i, 'YouTube wants proof that this isn’t a robot. The admin can upload a cookies.txt file on the admin page'],
  [/confirm your age|age.restricted/i, 'YouTube only shows this video to signed-in adults. The admin can upload a cookies.txt file on the admin page'],
  [/private video/i, 'This video is private'],
  [/members.only|join this channel|available to this channel's members/i, 'This video is only for members of the channel'],
  [/requires payment|purchase|rent/i, 'This video has to be paid for'],
  [/live event will begin|premieres in|premiere will begin/i, 'This video hasn’t started yet'],
  [/in your country|country from which|geo.?restrict/i, 'This video isn’t available in the server’s country'],
  [/video unavailable|has been removed|no longer available|does not exist|isn.t available/i, 'This video isn’t available'],
  [/DRM/i, 'This video is copy-protected'],
  [/No space left/i, 'The server ran out of disk space'],
  [/resolve|timed out|unreachable|refused|connection|ProxyError/i, 'The server couldn’t reach YouTube'],
];
const reasonFor = (said) => REASONS.find(([pattern]) => pattern.test(said))?.[1]
  ?? 'YouTube didn’t hand over this video. Updating yt-dlp on the admin page often helps';

let lastProblem = null; // { at, title, text }, shown on the admin page
export const youtubeProblem = () => lastProblem;

const gb = (bytes) => (bytes / 1024 ** 3).toFixed(1);

// Saves the video in `folder` and returns the file. Everything yt-dlp leaves
// behind is in there too. `video` is its entry in the playlist.
export async function downloadVideo(video, folder, signal, onInfo, onProgress) {
  const ytdlp = program('yt-dlp');
  if (!ytdlp) throw new Error('YouTube links are switched off at the moment');
  const temp = path.join(folder, 'temp');
  fs.mkdirSync(temp, { recursive: true });

  // yt-dlp rewrites the cookies when YouTube renews them, so it gets a copy.
  const cookies = path.join(folder, 'cookies.txt');
  const cookiesFrom = cookiesAt;
  const withCookies = fs.existsSync(config.cookiesFile);
  if (withCookies) fs.copyFileSync(config.cookiesFile, cookies);

  const ffmpeg = program('ffmpeg');
  const deno = program('deno');
  const { maxHeight, maxUploadGB } = db.settings;
  const args = [
    '--ignore-config', '--no-playlist', '--use-extractors', 'youtube', '--no-cache-dir', '--no-colors',
    '--socket-timeout', '30', '--retries', '5', '--fragment-retries', '10',
    '--js-runtimes', deno ? `deno:${deno}` : `node:${process.execPath}`,
    ...(path.isAbsolute(ffmpeg) ? ['--ffmpeg-location', path.dirname(ffmpeg)] : []),
    ...(withCookies ? ['--cookies', cookies] : []),
    // H.264 only has to be repackaged afterwards, so it wins at equal size.
    '-f', 'bv*+ba/b', '-S', `res:${maxHeight},vcodec:h264,+hdr,fps,acodec:aac`,
    // Subtitles are a bonus: "-i" keeps a failed one from stopping the video.
    '-i', '--write-subs', '--sub-langs', 'all,-live_chat', '--embed-subs',
    '--merge-output-format', 'mkv', '--remux-video', 'mkv',
    '--no-simulate', '--progress', '--newline',
    '--print', 'before_dl:INFO %(.{title,live_status,filesize,filesize_approx})j',
    '--progress-template', 'download:PART %(progress.downloaded_bytes)s %(info.format_id)s',
    '-P', folder, '-o', 'video.%(ext)s',
    '--', `https://www.youtube.com/watch?v=${video.youtube}`,
  ];

  let stopped = ''; // why the room itself ended the download
  let said = '';
  await new Promise((resolve, reject) => {
    // yt-dlp starts helpers, so it gets a group of its own that ends as one.
    const child = spawn(ytdlp, args, {
      stdio: ['ignore', 'pipe', 'pipe'], detached: true, cwd: temp,
      env: { ...process.env, HOME: temp, TMPDIR: temp, DENO_DIR: temp, PYTHONUNBUFFERED: '1' },
    });
    const kill = () => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    };
    const stop = (why) => {
      stopped ||= why;
      kill();
    };
    signal.addEventListener('abort', kill, { once: true });
    if (signal.aborted) kill();

    let quiet;
    const alive = () => {
      clearTimeout(quiet);
      quiet = setTimeout(() => stop('The download stalled'), SILENT_MS);
    };
    alive();

    // The size is only an estimate for some videos, so the disk is watched too.
    const limit = maxUploadGB * 1024 ** 3;
    const tooBig = `This video is larger than the limit of ${maxUploadGB} GB`;
    const watch = setInterval(() => {
      let bytes = 0;
      for (const f of fs.readdirSync(folder)) bytes += fs.statSync(path.join(folder, f), { throwIfNoEntry: false })?.size ?? 0;
      if (bytes > limit * 2) stop(tooBig); // the parts and the finished file exist together for a moment
      else if (freeSpace() < 500e6) stop('The server ran out of disk space');
    }, 2000);

    let total = 0;
    let finished = 0; // bytes of the parts before the current one
    let part = { format: '', bytes: 0 };
    let pending = '';
    child.stdout.setEncoding('utf8').on('data', (data) => {
      alive();
      const lines = (pending + data).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (line.startsWith('INFO ')) {
          const info = JSON.parse(line.slice(5));
          total = info.filesize || info.filesize_approx || 0;
          if (info.live_status === 'is_live' || info.live_status === 'is_upcoming') stop('Live streams can’t be added. Try again when it has ended');
          else if (total > limit) stop(tooBig);
          else if (spareSpace(video.id) < total * 2) {
            stop(`The server is short of disk space. This video needs about ${gb(total * 2)} GB while it is prepared`);
          }
          onInfo({ title: String(info.title || '').trim().slice(0, 200), size: total });
        } else if (line.startsWith('PART ')) {
          const [, bytes, format] = line.split(' ');
          if (format !== part.format) {
            finished += part.bytes;
            part = { format, bytes: 0 };
          }
          part.bytes = Number(bytes) || part.bytes;
          if (finished + part.bytes > limit) stop(tooBig);
          if (total) onProgress(Math.min(0.99, (finished + part.bytes) / total));
        }
      }
    });
    child.stderr.setEncoding('utf8').on('data', (data) => {
      alive();
      said = (said + data).slice(-8000);
    });
    child.on('error', reject);
    child.on('close', () => {
      clearTimeout(quiet);
      clearInterval(watch);
      signal.removeEventListener('abort', kill);
      resolve();
    });
  });

  signal.throwIfAborted();
  const file = path.join(folder, 'video.mkv');
  if (withCookies && cookiesFrom === cookiesAt && fs.existsSync(cookies)) {
    const renewed = fs.readFileSync(cookies, 'utf8');
    if (/youtube\.com\t/.test(renewed)) writeCookies(renewed);
  }
  if (!stopped && fs.existsSync(file)) return file;

  const line = said.split('\n').filter((l) => /^ERROR/.test(l)).at(-1) ?? said.trim().split('\n').at(-1) ?? '';
  const reason = stopped || reasonFor(line);
  if (!stopped) {
    lastProblem = { at: Date.now(), title: video.title, text: line.replace(/^ERROR:\s*/, '').slice(0, 400) };
  }
  throw new Error(reason);
}
