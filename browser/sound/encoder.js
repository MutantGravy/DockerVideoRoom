// Packs 40 ms of stereo sound at a time as IMA ADPCM, 4 bits per sample. Every
// browser can unpack that with a few lines of code (see public/sound.js).
// A packet is: 1, 0, then for each channel the last value (16 bits), the step
// (8 bits) and a 0, then one byte per moment with left in the low half.
const LENGTH = 1920;
const QUIET = 0.0003;
const QUIET_PACKETS = 25; // a second of silence, after which nothing is sent
const STEPS = Int16Array.from({ length: 89 }, (_, i) => [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190,
  209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499,
  2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385,
  24623, 27086, 29794, 32767,
][i]);
const NEXT = [-1, -1, -1, -1, 2, 4, 6, 8];

function encode(channel, sample) {
  const step = STEPS[channel.step];
  let left = Math.round(Math.max(-1, Math.min(1, sample)) * 32767) - channel.value;
  let code = 0;
  if (left < 0) {
    code = 8;
    left = -left;
  }
  let change = step >> 3;
  for (let bit = 4, part = step; bit; bit >>= 1, part >>= 1) {
    if (left < part) continue;
    code |= bit;
    left -= part;
    change += part;
  }
  channel.value = Math.max(-32768, Math.min(32767, channel.value + (code & 8 ? -change : change)));
  channel.step = Math.max(0, Math.min(88, channel.step + NEXT[code & 7]));
  return code;
}

registerProcessor('encoder', class extends AudioWorkletProcessor {
  channels = [{ value: 0, step: 0 }, { value: 0, step: 0 }];
  at = 0;
  loudest = 0;
  quiet = QUIET_PACKETS;

  begin() {
    this.packet = new Uint8Array(10 + LENGTH);
    this.packet[0] = 1;
    const view = new DataView(this.packet.buffer);
    this.channels.forEach(({ value, step }, i) => {
      view.setInt16(2 + i * 4, value, true);
      view.setUint8(4 + i * 4, step);
    });
    this.at = 0;
    this.loudest = 0;
  }

  process([[left, right = left]]) {
    for (let i = 0; i < 128; i++) {
      if (!this.at) this.begin();
      const l = left ? left[i] : 0;
      const r = right ? right[i] : 0;
      this.loudest = Math.max(this.loudest, Math.abs(l), Math.abs(r));
      this.packet[10 + this.at] = encode(this.channels[0], l) | (encode(this.channels[1], r) << 4);
      if (++this.at < LENGTH) continue;
      this.at = 0;
      this.quiet = this.loudest > QUIET ? 0 : this.quiet + 1;
      if (this.quiet < QUIET_PACKETS) this.port.postMessage(this.packet, [this.packet.buffer]);
    }
    return true;
  }
});
