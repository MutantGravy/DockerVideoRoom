// Turns whatever was uploaded into something every current browser can play:
//   master.m3u8               lists what follows, for the player to choose from
//   s0.m3u8, s0.m4s           the picture
//   s1.m3u8, s1.m4s ...       each audio track
//   l0.m3u8, l0.m4s ...       smaller pictures for slow connections, made later
//   sub0.vtt, sub1.json ...   embedded subtitles, as text or as pictures
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { db } from './store.js';
import { program } from './tools.js';

// Uploaded files are untrusted. Playlist-style formats can point FFmpeg at
// other files or web addresses, so only real media containers are accepted.
const SAFE_INPUT = [
  '-protocol_whitelist', 'file',
  '-format_whitelist',
  'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,flv,live_flv,mpegts,mpeg,mpegvideo,m4v,h264,hevc,av1,ivf,asf,ogg,gif,dv,mxf,rm,nut,wtv,swf,nsv,vc1,h263,h261,amv,apng',
];
const FFMPEG = ['-hide_banner', '-nostdin', '-v', 'error', '-y'];

function run(cmd, args, signal, onLine, background = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(program(cmd), args, { stdio: ['ignore', 'pipe', 'pipe'], signal, killSignal: 'SIGKILL' });
    if (background && child.pid) os.setPriority(child.pid, 15); // everything else goes first
    let out = '';
    let err = '';
    let pending = '';
    child.stdout.setEncoding('utf8').on('data', (d) => {
      if (!onLine) return void (out += d);
      const lines = (pending + d).split('\n');
      pending = lines.pop();
      lines.forEach(onLine);
    });
    child.stderr.setEncoding('utf8').on('data', (d) => (err = (err + d).slice(-4000)));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(err.trim().split('\n').slice(-3).join(' | ') || `${cmd} exited with ${code}`));
    });
  });
}

async function probe(file, signal, trusted = false) {
  const json = await run('ffprobe', [
    '-v', 'error', ...(trusted ? [] : SAFE_INPUT),
    '-print_format', 'json', '-show_format', '-show_streams', file,
  ], signal);
  const { streams = [], format = {} } = JSON.parse(json);
  const of = (type) => streams.filter((s) => s.codec_type === type && s.codec_name);
  return {
    video: of('video').find((s) => !s.disposition?.attached_pic),
    // The default track goes first, because the first one plays by default.
    audio: of('audio').sort((a, b) => (b.disposition?.default ?? 0) - (a.disposition?.default ?? 0)),
    subtitles: of('subtitle'),
    container: format.format_name || '',
    duration: Number(format.duration) || 0,
    startTime: Number(format.start_time) || 0,
  };
}

// Files may use the older "bibliographic" language codes browsers don't know.
const LANGUAGE = {
  alb: 'sqi', arm: 'hye', baq: 'eus', bur: 'mya', chi: 'zho', cze: 'ces', dut: 'nld', fre: 'fra', geo: 'kat', ger: 'deu',
  gre: 'ell', ice: 'isl', mac: 'mkd', may: 'msa', per: 'fas', rum: 'ron', slo: 'slk', tib: 'bod', wel: 'cym',
};
function describeTrack({ tags = {}, disposition = {} }) {
  const code = (tags.language || '').toLowerCase();
  return {
    language: /^[a-z]{2,3}$/.test(code) && code !== 'und' ? LANGUAGE[code] ?? code : '',
    title: (tags.title || '').slice(0, 80),
    forced: Boolean(disposition.forced),
  };
}

// ---------- picture and sound ----------

const HDR = new Set(['smpte2084', 'arib-std-b67']);

function videoFilter(v) {
  const max = db.settings.maxHeight;
  const filters = [
    'yadif=deint=interlaced',
    // Fit inside the size limit in either orientation, and keep sizes even.
    `scale=w='trunc(iw*min(1,${max}/min(iw,ih))/2)*2':h='trunc(ih*min(1,${max}/min(iw,ih))/2)*2'`,
  ];
  if (HDR.has(v.color_transfer)) {
    // HDR phone videos look grey and washed out unless they are tone mapped.
    filters.push(
      'zscale=t=linear:npl=100', 'format=gbrpf32le', 'zscale=p=bt709',
      'tonemap=tonemap=hable:desat=0', 'zscale=t=bt709:m=bt709:r=tv',
    );
  }
  filters.push('format=yuv420p');
  return filters.join(',');
}

// Kept in short pieces (HLS), with the sound apart from the picture. That way
// viewers can switch the audio track or the quality without a break.
const PIECES = [
  '-f', 'hls', '-hls_segment_type', 'fmp4', '-hls_flags', 'single_file+independent_segments', '-hls_playlist_type', 'vod',
];
function outputFor(dir, audioCount) {
  const audio = Array.from({ length: audioCount }, (_, i) => `a:${i},agroup:audio${i ? '' : ',default:yes'}`);
  return [
    ...PIECES, '-hls_time', '6',
    '-var_stream_map', audioCount ? `v:0,agroup:audio ${audio.join(' ')}` : 'v:0', path.join(dir, 's%v.m3u8'),
  ];
}

async function makePlayable(input, dir, info, signal, onProgress) {
  const { video, audio, container, duration } = info;

  const encode = (copy) => run('ffmpeg', [
    ...FFMPEG, ...SAFE_INPUT, '-i', input,
    '-map', `0:${video.index}`, ...audio.flatMap((a) => ['-map', `0:${a.index}`]),
    '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
    ...(copy
      ? ['-c:v', 'copy']
      : ['-vf', videoFilter(video), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21',
         '-fpsmax', '60', '-force_key_frames', 'expr:gte(t,n_forced*2)']),
    ...audio.flatMap((a, i) => (copy && a.codec_name === 'aac'
      ? [`-c:a:${i}`, 'copy']
      : [`-c:a:${i}`, 'aac', `-b:a:${i}`, '192k', `-ac:a:${i}`, '2'])),
    '-max_muxing_queue_size', '4096', '-progress', 'pipe:1', ...outputFor(dir, audio.length),
  ], signal, (line) => {
    const m = /^out_time_us=(\d+)/.exec(line);
    if (m && duration) onProgress(Math.min(0.99, Number(m[1]) / 1e6 / duration));
  });

  // Ordinary H.264 only needs repackaging, which takes seconds, not minutes.
  const canCopy = video.codec_name === 'h264'
    && ['yuv420p', 'yuvj420p'].includes(video.pix_fmt)
    && /mov|matroska|flv|mpegts/.test(container)
    && !['tt', 'bb', 'tb', 'bt'].includes(video.field_order);
  if (!canCopy) return encode(false);
  try {
    await encode(true);
  } catch (err) {
    if (signal.aborted) throw err;
    await encode(false);
  }
}

// The real length of what was made, which can differ from what the upload claims.
async function madeDuration(dir) {
  const playlist = await fs.readFile(path.join(dir, 's0.m3u8'), 'utf8');
  return [...playlist.matchAll(/^#EXTINF:([\d.]+)/gm)].reduce((sum, m) => sum + Number(m[1]), 0);
}

// Lists the picture sizes and audio tracks for the player. It picks a size by
// how much data each one needs, so that is measured from the finished files.
async function writeMaster(dir, audioCount, lighter, signal) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS'];
  const sound = { peak: 0, average: 0 };
  for (let i = 1; i <= audioCount; i++) {
    const { peak, average } = await dataRate(path.join(dir, `s${i}.m3u8`));
    sound.peak = Math.max(sound.peak, peak);
    sound.average = Math.max(sound.average, average);
    lines.push(`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="audio_${i}",DEFAULT=${i === 1 ? 'YES' : 'NO'},AUTOSELECT=YES,URI="s${i}.m3u8"`);
  }
  for (const name of ['s0', ...lighter.map((l) => l.name)]) {
    const { peak, average } = await dataRate(path.join(dir, `${name}.m3u8`));
    const { video } = await probe(path.join(dir, `${name}.m4s`), signal, true);
    const codec = `avc1.${[PROFILE[video.profile] ?? 0x6400, video.level].map((n, i) => n.toString(16).padStart(i ? 2 : 4, '0')).join('')}`;
    lines.push(
      `#EXT-X-STREAM-INF:BANDWIDTH=${peak + sound.peak},AVERAGE-BANDWIDTH=${average + sound.average},`
      + `RESOLUTION=${video.width}x${video.height},CODECS="${codec}${audioCount ? ',mp4a.40.2' : ''}"${audioCount ? ',AUDIO="audio"' : ''}`,
      `${name}.m3u8`,
    );
  }
  const file = path.join(dir, 'master.m3u8');
  await fs.writeFile(`${file}.tmp`, `${lines.join('\n')}\n`);
  await fs.rename(`${file}.tmp`, file);
}
const PROFILE = { 'Constrained Baseline': 0x42e0, Baseline: 0x4200, Main: 0x4d40, High: 0x6400 };

// Bits per second, on average and in the most demanding piece.
async function dataRate(playlist) {
  const pieces = [...(await fs.readFile(playlist, 'utf8')).matchAll(/^#EXTINF:([\d.]+).*\n#EXT-X-BYTERANGE:(\d+)/gm)]
    .map((m) => ({ seconds: Number(m[1]), bits: Number(m[2]) * 8 }));
  const sum = (key) => pieces.reduce((total, p) => total + p[key], 0);
  return {
    peak: Math.round(Math.max(1, ...pieces.filter((p) => p.seconds > 0.5).map((p) => p.bits / p.seconds))),
    average: Math.round(sum('bits') / (sum('seconds') || 1)) || 1,
  };
}

// ---------- lighter versions ----------
// A phone on a weak connection can't keep up with a full-size film, so smaller
// copies are made after the video is ready. The player then switches by itself.

const LIGHTER = [
  { height: 720, rate: 2800, quality: 23 },
  { height: 480, rate: 1000, quality: 25 },
];

// Which copies are worth making, and about how much space they take.
export async function lighterPlan(dir, file, signal) {
  const picture = path.join(dir, file === 'video.mp4' ? file : 's0.m4s');
  const info = await probe(picture, signal, true);
  const [{ size }, duration] = [await fs.stat(picture), info.duration || 1];
  const rate = (size * 8) / duration / 1000;
  const shortSide = Math.min(info.video.width, info.video.height);
  const sizes = LIGHTER.filter((l) => rate > l.rate * 1.5 && shortSide >= l.height * 0.75);
  const copies = sizes.reduce((sum, l) => sum + (l.rate * 1000 * duration) / 8, 0);
  return { sizes, bytes: copies + (file === 'video.mp4' ? size : 0) };
}

// Works in `tmp` and moves the results next to the video at the end. Videos
// from before this existed are one MP4 file, which is cut into pieces first.
export async function makeLighter(dir, tmp, { file, audio }, sizes, signal) {
  let input = path.join(dir, 's0.m4s');
  if (file === 'video.mp4') {
    await run('ffmpeg', [
      ...FFMPEG, '-i', path.join(dir, file), '-map', '0:v:0', ...audio.flatMap((_, i) => ['-map', `0:a:${i}`]),
      '-c', 'copy', ...outputFor(tmp, audio.length),
    ], signal, undefined, true);
    input = path.join(tmp, 's0.m4s');
  }
  const lighter = sizes.map(({ height }, i) => ({ name: `l${i}`, height }));
  // Frames that refer to later ones need a head start. Where the original has
  // none, FFmpeg would delay the picture, and it would no longer fit the sound.
  const { video } = await probe(input, signal, true);
  const [frames, seconds] = (video.avg_frame_rate || '').split('/').map(Number);
  const headStart = Number(video.start_time) * (frames / seconds) >= 1.9;
  if (sizes.length) {
    const scaled = sizes.map(({ height }, i) => (
      `[c${i}]scale=w='trunc(iw*min(1,${height}/min(iw,ih))/2)*2':h='trunc(ih*min(1,${height}/min(iw,ih))/2)*2',format=yuv420p[o${i}]`));
    await run('ffmpeg', [
      // The original times are kept, because the sound is shared.
      ...FFMPEG, '-copyts', '-i', input,
      '-filter_complex', `[0:v:0]split=${sizes.length}${sizes.map((_, i) => `[c${i}]`).join('')};${scaled.join(';')}`,
      ...sizes.flatMap(({ rate, quality }, i) => [
        '-map', `[o${i}]`, `-c:v:${i}`, 'libx264', `-preset:v:${i}`, 'veryfast', `-profile:v:${i}`, 'high', `-crf:v:${i}`, String(quality),
        `-maxrate:v:${i}`, `${rate}k`, `-bufsize:v:${i}`, `${rate * 2}k`, ...(headStart ? [] : [`-bf:v:${i}`, '0']),
      ]),
      '-fps_mode', 'passthrough', '-force_key_frames', 'expr:gte(t,n_forced*2)', '-map_metadata', '-1',
      ...PIECES, '-hls_time', '4', '-var_stream_map', sizes.map((_, i) => `v:${i}`).join(' '), path.join(tmp, 'l%v.m3u8'),
    ], signal, undefined, true);
  }
  for (const f of await fs.readdir(tmp)) await fs.rename(path.join(tmp, f), path.join(dir, f));
  await writeMaster(dir, audio.length, lighter, signal);
  return lighter;
}

// ---------- subtitles ----------

const PICTURE_SUBTITLES = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle', 'xsub']);

// Runs one FFmpeg pass for all tracks. If that fails, each track is tried
// alone, so that one damaged track does not take the others with it.
async function perTrack(tracks, signal, pass) {
  if (!tracks.length) return;
  try {
    await pass(tracks);
  } catch (err) {
    if (signal.aborted) throw err;
    for (const track of tracks) {
      try {
        await pass([track]);
      } catch (e) {
        if (signal.aborted) throw e;
        console.error(`Skipped a ${track.codec_name} subtitle track:`, e.message);
      }
    }
  }
}

async function pictureCues(input, track, info, duration, dir, signal) {
  const folder = path.join(dir, `pictures${track.number}`);
  const frames = (await fs.readdir(folder).catch(() => []))
    .map((file) => ({ file, at: Number(file.replace('.webp', '')) / 1000 }))
    .filter((f) => f.at >= 0 && f.at <= duration)
    .sort((a, b) => a.at - b.at);

  // DVD and TV subtitles say how long they stay up instead of being cleared.
  const ends = new Map();
  if (track.codec_name !== 'hdmv_pgs_subtitle') {
    const json = await run('ffprobe', [
      '-v', 'error', ...SAFE_INPUT, '-select_streams', String(track.index),
      '-show_entries', 'subtitle=pts_time,end_display_time', '-show_frames', '-print_format', 'json', input,
    ], signal);
    for (const s of JSON.parse(json).frames ?? []) {
      const shown = Number(s.end_display_time) / 1000;
      if (shown > 0 && shown < 60) {
        const at = Number(s.pts_time) - info.startTime;
        ends.set(Math.round(at * 10), at + shown);
      }
    }
  }

  const cues = [];
  const saved = new Set();
  for (const [i, { file, at }] of frames.entries()) {
    const data = await fs.readFile(path.join(folder, file));
    const name = `p${crypto.createHash('sha256').update(data).digest('hex').slice(0, 24)}.webp`;
    if (!saved.has(name)) {
      await fs.writeFile(path.join(dir, name), data);
      saved.add(name);
    }
    const next = frames[i + 1]?.at ?? duration;
    const tick = Math.round(at * 10);
    const stop = ends.get(tick) ?? ends.get(tick - 1) ?? ends.get(tick + 1) ?? Infinity;
    const end = Math.min(next, stop);
    const last = cues.at(-1);
    if (last && last[2] === name && at - last[1] < 0.01) last[1] = end;
    else if (end > at) cues.push([at, end, name]);
  }
  await fs.rm(folder, { recursive: true, force: true });
  return cues;
}

async function extractSubtitles(input, dir, info, duration, signal) {
  const tracks = info.subtitles.map((s, number) => ({ ...s, number }));
  const isPicture = (t) => PICTURE_SUBTITLES.has(t.codec_name);
  const result = [];

  await perTrack(tracks.filter((t) => !isPicture(t)), signal, (some) => run('ffmpeg', [
    ...FFMPEG, ...SAFE_INPUT, '-i', input,
    ...some.flatMap((t) => ['-map', `0:${t.index}`, '-c:s', 'webvtt', '-f', 'webvtt', path.join(dir, `sub${t.number}.vtt`)]),
  ], signal));

  await perTrack(tracks.filter(isPicture), signal, async (some) => {
    for (const t of some) await fs.mkdir(path.join(dir, `pictures${t.number}`), { recursive: true });
    await run('ffmpeg', [
      ...FFMPEG, ...SAFE_INPUT, '-i', input,
      '-filter_complex', some.map((t) => `[0:${t.index}]scale='min(1280,iw)':-2,format=rgba[t${t.number}]`).join(';'),
      ...some.flatMap((t) => [
        '-map', `[t${t.number}]`, '-fps_mode', 'passthrough', '-enc_time_base', '1:1000',
        '-c:v', 'libwebp', '-lossless', '1', '-quality', '0', '-compression_level', '0', // the fastest choice
        '-f', 'image2', '-frame_pts', '1', path.join(dir, `pictures${t.number}`, '%d.webp'),
      ]),
    ], signal);
  });

  for (const track of tracks) {
    try {
      let file = `sub${track.number}.vtt`;
      if (isPicture(track)) {
        const cues = await pictureCues(input, track, info, duration, dir, signal);
        if (!cues.length) continue;
        file = `sub${track.number}.json`;
        // Blu-ray pictures match the full-width frame; the others fill the video.
        const fit = track.codec_name === 'hdmv_pgs_subtitle' ? 'width' : 'fill';
        await fs.writeFile(path.join(dir, file), JSON.stringify({ fit, cues }));
      } else if (!(await fs.readFile(path.join(dir, file), 'utf8')).includes('-->')) {
        await fs.rm(path.join(dir, file));
        continue;
      }
      result.push({ ...describeTrack(track), file });
    } catch (err) {
      if (signal.aborted) throw err;
      if (err.code !== 'ENOENT') console.error('Skipped a subtitle track:', err.message);
    }
  }
  return result;
}

// ---------- everything together ----------

// Fills `dir` with the playable files. Aborting the signal stops FFmpeg.
export async function convert(input, dir, signal, onProgress) {
  const info = await probe(input, signal);
  if (!info.video) throw new Error('NO_VIDEO');

  await makePlayable(input, dir, info, signal, onProgress);
  const duration = await madeDuration(dir);
  if (!duration) throw new Error('Conversion produced no playable video');

  await writeMaster(dir, info.audio.length, [], signal);

  return {
    file: 'master.m3u8',
    duration,
    audio: info.audio.map(describeTrack),
    subtitles: await extractSubtitles(input, dir, info, duration, signal),
  };
}
