// Plays the shared browser's sound, which arrives in packets of 40 ms (see
// browser/sound/encoder.js). Web Audio plays them one after the other.
const RATE = 48000;
const STEPS = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190,
  209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499,
  2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385,
  24623, 27086, 29794, 32767,
];
const NEXT = [-1, -1, -1, -1, 2, 4, 6, 8];
const LONGEST_WAIT = 0.6;

let context = null;
let volume = null;
let level = 1;
let playAt = 0;
let wait = 0.2; // how much is kept in hand, more on a shaky connection

function unpack(data) {
  const view = new DataView(data);
  const length = data.byteLength - 10;
  const buffer = context.createBuffer(2, length, RATE);
  for (const c of [0, 1]) {
    const out = buffer.getChannelData(c);
    let value = view.getInt16(2 + c * 4, true);
    let step = view.getUint8(4 + c * 4);
    for (let i = 0; i < length; i++) {
      const code = (view.getUint8(10 + i) >> (c * 4)) & 15;
      const size = STEPS[step];
      const change = (size >> 3) + (code & 4 ? size : 0) + (code & 2 ? size >> 1 : 0) + (code & 1 ? size >> 2 : 0);
      value = Math.max(-32768, Math.min(32767, value + (code & 8 ? -change : change)));
      step = Math.max(0, Math.min(88, step + NEXT[code & 7]));
      out[i] = value / 32768;
    }
  }
  return buffer;
}

// Browsers only allow sound after a click or tap, so this is called from those.
export function wakeSound() {
  if (!context) {
    // Otherwise an iPhone's silent switch also silences this.
    if (navigator.audioSession) navigator.audioSession.type = 'playback';
    context = new AudioContext();
    volume = context.createGain();
    volume.gain.value = level;
    volume.connect(context.destination);
  }
  if (context.state !== 'running') context.resume().catch(() => {});
}

export function setSoundLevel(value) {
  level = value;
  if (volume) volume.gain.value = value;
}

// Returns false when the browser doesn't allow sound yet.
export function playSound(data) {
  if (context?.state !== 'running') return false;
  const now = context.currentTime;
  if (playAt < now) {
    // It ran dry. If that happened in the middle of something, keep more in hand.
    if (now - playAt < 1) wait = Math.min(LONGEST_WAIT, wait + 0.05);
    playAt = now + wait;
  }
  if (playAt - now > wait + 0.35) return true; // too far behind the picture, so this one is left out
  const source = context.createBufferSource();
  source.buffer = unpack(data);
  source.connect(volume);
  source.start(playAt);
  playAt += source.buffer.duration;
  return true;
}
