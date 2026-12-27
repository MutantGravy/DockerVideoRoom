// yt-dlp, Deno and FFmpeg: separate programs that the admin can download and
// update. They come from where their makers publish them, are checked against
// the published checksums and have to pass a test run before they are used.
// They live in the data folder, so they survive an update of the room itself.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { config } from './config.js';
import { HttpError } from './http.js';
import { freeSpace } from './space.js';
import { fromLayer, fromZip } from './unpack.js';

const exec = promisify(execFile);
const arm = process.arch === 'arm64';
const supported = arm || process.arch === 'x64';
const STALL_MS = 60_000;
const SPACE_NEEDED = 1024 ** 3;

// ---------- downloading ----------

async function get(url, options = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(STALL_MS), ...options });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return res;
}

// Saves a file and makes sure that it is exactly what was published.
async function download(url, target, sha256, onProgress, headers = {}) {
  const abort = new AbortController();
  let timer;
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => abort.abort(new Error('The download stalled')), STALL_MS);
  };
  alive();
  try {
    const res = await get(url, { headers, signal: abort.signal });
    const total = Number(res.headers.get('content-length')) || 0;
    const hash = crypto.createHash('sha256');
    let received = 0;
    const count = new Transform({
      transform(piece, _, done) {
        alive();
        hash.update(piece);
        received += piece.length;
        if (total) onProgress(received / total);
        done(null, piece);
      },
    });
    await pipeline(Readable.fromWeb(res.body), count, fs.createWriteStream(target, { mode: 0o755 }), { signal: abort.signal });
    if (hash.digest('hex') !== sha256) throw new Error('The download doesn’t match its published checksum');
  } finally {
    clearTimeout(timer);
  }
}

// GitHub forwards "latest" to an address that names the version.
async function latestRelease(repository, file) {
  const res = await fetch(`https://github.com/${repository}/releases/latest/download/${file}`, {
    method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(STALL_MS),
  });
  const tag = /\/releases\/download\/([\w.-]+)\//.exec(res.headers.get('location') || '')?.[1];
  if (!tag) throw new Error(`github.com answered ${res.status}`);
  return { version: tag.replace(/^v/, ''), base: `https://github.com/${repository}/releases/download/${tag}` };
}
async function checksum(url, file) {
  const lines = (await (await get(url)).text()).split('\n').map((l) => l.trim().split(/\s+\*?/));
  const sum = lines.find((l) => l[1] === file)?.[0];
  if (!/^[0-9a-f]{64}$/.test(sum || '')) throw new Error(`No checksum was published for ${file}`);
  return sum;
}

// ---------- the three programs ----------
// `find` looks up the newest version. `fetch` puts it into a folder. `test`
// runs it from there and returns the version it reports.

const YTDLP_FILE = arm ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux';
const DENO_FILE = `deno-${arm ? 'aarch64' : 'x86_64'}-unknown-linux-gnu.zip`;

// The newest FFmpeg build and the newest base image are both on Docker Hub,
// where every file is named by its checksum.
async function dockerHub(image) {
  const { token } = await (await get(`https://auth.docker.io/token?service=registry.docker.io&scope=repository:${image}:pull`)).json();
  const headers = { Authorization: `Bearer ${token}` };
  const url = `https://registry-1.docker.io/v2/${image}`;
  const read = async (address, accept) => (await get(`${url}/${address}`, { headers: { ...headers, ...accept } })).json();
  const types = ['oci.image.index.v1', 'oci.image.manifest.v1', 'docker.distribution.manifest.list.v2', 'docker.distribution.manifest.v2'];
  const manifest = (reference) => read(`manifests/${reference}`, { Accept: types.map((t) => `application/vnd.${t}+json`).join(', ') });
  return {
    url, headers, read,
    async manifestFor(tag) {
      const found = await manifest(tag);
      if (!found.manifests) return found;
      const mine = found.manifests.find((m) => m.platform?.os === 'linux' && m.platform.architecture === (arm ? 'arm64' : 'amd64'));
      if (!mine) throw new Error('There is no version for this kind of computer');
      return manifest(mine.digest);
    },
  };
}

const run = async (file, args, folder) => (await exec(file, args, {
  timeout: 90_000, maxBuffer: 4e6, env: { PATH: process.env.PATH, HOME: folder, TMPDIR: folder },
})).stdout;

const TOOLS = {
  'yt-dlp': {
    files: ['yt-dlp'],
    find: () => latestRelease('yt-dlp/yt-dlp', 'SHA2-256SUMS'),
    async fetch({ base }, folder, onProgress) {
      const sum = await checksum(`${base}/SHA2-256SUMS`, YTDLP_FILE);
      await download(`${base}/${YTDLP_FILE}`, path.join(folder, 'yt-dlp'), sum, onProgress);
    },
    test: async (folder, scratch) => (await run(path.join(folder, 'yt-dlp'), ['--ignore-config', '--version'], scratch)).trim(),
  },

  deno: {
    files: ['deno'],
    find: () => latestRelease('denoland/deno', `${DENO_FILE}.sha256sum`),
    async fetch({ base }, folder, onProgress) {
      const zip = path.join(folder, 'deno.zip');
      await download(`${base}/${DENO_FILE}`, zip, await checksum(`${base}/${DENO_FILE}.sha256sum`, DENO_FILE), onProgress);
      await fromZip(zip, 'deno', path.join(folder, 'deno'));
      fs.rmSync(zip);
    },
    async test(folder, scratch) {
      const deno = path.join(folder, 'deno');
      if ((await run(deno, ['eval', 'console.log(6 * 7)'], scratch)).trim() !== '42') throw new Error('It gave a wrong answer');
      return /^deno (\S+)/.exec(await run(deno, ['--version'], scratch))?.[1];
    },
  },

  // The same build that the image starts with.
  ffmpeg: {
    files: ['ffmpeg', 'ffprobe'],
    async find() {
      const hub = await dockerHub('mwader/static-ffmpeg');
      const { tags } = await hub.read('tags/list');
      const tag = tags.filter((t) => /^\d+(\.\d+)+(-\d+)?$/.test(t)).sort(compareVersions).at(-1);
      if (!tag) throw new Error('No version was found');
      return { version: tag.replace(/-\d+$/, ''), tag, hub };
    },
    async fetch({ tag, hub }, folder, onProgress) {
      const { layers } = await hub.manifestFor(tag);
      const total = layers.reduce((sum, l) => sum + l.size, 0);
      let before = 0;
      for (const { digest, mediaType, size } of layers) {
        const sum = /^sha256:([0-9a-f]{64})$/.exec(digest)?.[1];
        if (!sum) throw new Error('A file has no usable checksum');
        const layer = path.join(folder, 'layer');
        await download(`${hub.url}/blobs/${digest}`, layer, sum, (part) => onProgress((before + part * size) / total), hub.headers);
        await fromLayer(layer, mediaType, ['ffmpeg', 'ffprobe'], folder);
        fs.rmSync(layer);
        before += size;
      }
    },
    // Uses the parts of FFmpeg that converting a video depends on.
    async test(folder, scratch) {
      const made = path.join(scratch, 'test.mp4');
      await run(path.join(folder, 'ffmpeg'), [
        '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=d=1:s=320x240', '-f', 'lavfi', '-i', 'sine=d=1',
        '-vf', 'format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv,'
          + 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p',
        '-c:v', 'libx264', '-c:a', 'aac', made,
      ], scratch);
      const { streams } = JSON.parse(await run(path.join(folder, 'ffprobe'), ['-v', 'error', '-show_streams', '-print_format', 'json', made], scratch));
      if (streams.map((s) => s.codec_name).sort().join() !== 'aac,h264') throw new Error('It could not convert a video');
      if (!/ libwebp /.test(await run(path.join(folder, 'ffmpeg'), ['-hide_banner', '-encoders'], scratch))) {
        throw new Error('It can’t handle picture subtitles');
      }
      return ffmpegVersion(path.join(folder, 'ffmpeg'), scratch);
    },
  },
};
const ffmpegVersion = async (file, scratch) => /^ffmpeg version (\S+)/.exec(await run(file, ['-version'], scratch))?.[1];

function compareVersions(a, b) {
  const [x, y] = [a, b].map((v) => v.split(/[.-]/).map(Number));
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  }
  return 0;
}

// ---------- installing ----------

const state = Object.fromEntries(Object.keys(TOOLS).map((name) => [name, { version: '', newest: '', working: '', error: '', said: '' }]));
let builtIn = ''; // the version of FFmpeg in the image
let changed = () => {};

const folderOf = (name) => path.join(config.toolsDir, name);

// Where a program is, or null. FFmpeg falls back to the one in the image.
export function program(file) {
  const name = file === 'ffprobe' ? 'ffmpeg' : file;
  if (state[name].version) return path.join(folderOf(name), file);
  return name === 'ffmpeg' ? file : null;
}

const versionOf = (name) => state[name].version || (name === 'ffmpeg' ? builtIn : '');
const newer = (newest, version) => (newest && version && compareVersions(newest, version) > 0 ? newest : '');

export const toolStatus = () => ({
  programs: Object.entries(state).map(([name, s]) => ({
    name, ...s, version: versionOf(name), newest: newer(s.newest, versionOf(name)), builtIn: name === 'ffmpeg' && !s.version,
  })),
  node: { version: process.versions.node, newest: newer(newestNode, process.versions.node) },
});

// ---------- looking for newer versions ----------
// Done while the admin page is open, at most twice a day.

const CHECK_MS = 12 * 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;
let newestNode = '';
let nextCheck = 0;

// Node.js runs the room itself, so it comes with the base image. This reads the
// version in the image that the Dockerfile starts from.
async function findNode() {
  const hub = await dockerHub('library/node');
  const { config: about } = await hub.manifestFor('lts-slim');
  const { config: { Env } } = await hub.read(`blobs/${about.digest}`);
  return /^NODE_VERSION=([\d.]+)$/m.exec(Env.join('\n'))?.[1] ?? '';
}

export async function lookForUpdates() {
  if (Date.now() < nextCheck) return;
  nextCheck = Date.now() + CHECK_MS;
  const later = (err) => {
    console.error('Could not look for updates:', err.cause?.code ?? err.message);
    nextCheck = Date.now() + RETRY_MS;
  };
  await Promise.all([
    findNode().then((version) => (newestNode = version)).catch(later),
    ...Object.entries(TOOLS).filter(([name]) => versionOf(name)).map(([name, tool]) => (
      tool.find().then(({ version }) => (state[name].newest = version)).catch(later))),
  ]);
}

export function onToolsChange(listener) {
  changed = listener;
}

function checkName(name) {
  if (!Object.hasOwn(TOOLS, name)) throw new HttpError(404, 'Not found');
  if (state[name].working) throw new HttpError(409, 'That is already being downloaded.');
}

// Runs on after this returns; `toolStatus` tells how it is going.
export function updateTool(name, done) {
  checkName(name);
  if (!supported) throw new HttpError(400, 'These programs can only be downloaded on Intel, AMD and 64-bit ARM computers.');
  if (freeSpace() < SPACE_NEEDED) throw new HttpError(507, 'The server needs at least 1 GB of free space for this.');
  const s = state[name];
  Object.assign(s, { working: 'Looking for the newest version…', error: '', said: '' });
  install(name).then((version) => {
    s.said = version ? `Now using version ${version}.` : 'You already have the newest version.';
    if (version) done(version);
  }, (err) => {
    const reason = err.cause?.code ? `the server couldn’t reach the download site (${err.cause.code})` : (err.stderr || err.message).trim().split('\n')[0].replace(/\.$/, '');
    console.error(`Could not update ${name}:`, reason);
    s.error = `That didn’t work: ${reason}. ${program(name) ? 'The version you had is still in use.' : 'Try again later.'}`;
  }).finally(() => {
    s.working = '';
  });
}

async function install(name) {
  const tool = TOOLS[name];
  const s = state[name];
  const found = await tool.find();
  s.newest = found.version;
  if (found.version === versionOf(name)) return null;

  const fresh = `${folderOf(name)}.new`;
  const scratch = path.join(fresh, 'scratch');
  const old = `${folderOf(name)}.old`;
  try {
    fs.rmSync(fresh, { recursive: true, force: true });
    fs.mkdirSync(scratch, { recursive: true });
    await tool.fetch(found, fresh, (part) => {
      s.working = `Downloading version ${found.version}, ${Math.floor(part * 100)}%`;
    });
    s.working = `Testing version ${found.version}…`;
    for (const file of tool.files) fs.chmodSync(path.join(fresh, file), 0o755);
    const version = await tool.test(fresh, scratch);
    if (!version) throw new Error('It didn’t say which version it is');
    fs.rmSync(scratch, { recursive: true, force: true });

    // Programs that are running keep their old file until they finish.
    fs.rmSync(old, { recursive: true, force: true });
    if (fs.existsSync(folderOf(name))) fs.renameSync(folderOf(name), old);
    fs.renameSync(fresh, folderOf(name));
    s.version = version;
    changed();
    return version;
  } finally {
    fs.rmSync(fresh, { recursive: true, force: true });
    fs.rmSync(old, { recursive: true, force: true });
  }
}

export function removeTool(name) {
  checkName(name);
  Object.assign(state[name], { version: '', error: '', said: '' });
  fs.rmSync(folderOf(name), { recursive: true, force: true });
  changed();
}

// Checks what is there. A room update can bring a newer FFmpeg than the one
// that was downloaded; then that one is used.
export async function startTools() {
  for (const f of fs.readdirSync(config.toolsDir)) {
    const name = f.replace(/\.old$/, '');
    // An update was cut off between its two last steps: put the old one back.
    if (name !== f && Object.hasOwn(TOOLS, name) && !fs.existsSync(folderOf(name))) fs.renameSync(path.join(config.toolsDir, f), folderOf(name));
    else if (!Object.hasOwn(TOOLS, f)) fs.rmSync(path.join(config.toolsDir, f), { recursive: true, force: true });
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tools-'));
  builtIn = (await ffmpegVersion('ffmpeg', scratch).catch(() => '')) ?? '';
  await Promise.all(Object.entries(TOOLS).map(async ([name, tool]) => {
    if (!fs.existsSync(folderOf(name))) return;
    try {
      const version = name === 'ffmpeg' ? await ffmpegVersion(path.join(folderOf(name), 'ffmpeg'), scratch) : await tool.test(folderOf(name), scratch);
      if (name === 'ffmpeg' && builtIn && compareVersions(builtIn, version) >= 0) return removeTool(name);
      state[name].version = version;
    } catch (err) {
      console.error(`${name} doesn’t start:`, err.message);
      state[name].error = 'It no longer starts. Download it again.';
    }
  }));
  fs.rmSync(scratch, { recursive: true, force: true });
  changed();
}
