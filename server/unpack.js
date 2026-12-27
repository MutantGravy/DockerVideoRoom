// Takes single programs out of the archives they are published in.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

// Finds one file in a ZIP through the list at the end of the archive.
export async function fromZip(archive, name, target, signal) {
  const file = await fs.promises.open(archive);
  try {
    const { size } = await file.stat();
    const read = async (length, position) => {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, position);
      if (bytesRead < length) throw new Error('The archive is cut short');
      return buffer;
    };
    const tail = await read(Math.min(size, 65_557), Math.max(0, size - 65_557));
    const end = tail.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
    if (end < 0) throw new Error('This is not a ZIP archive');
    const list = await read(tail.readUInt32LE(end + 12), tail.readUInt32LE(end + 16));
    for (let at = 0; at + 46 <= list.length && list.readUInt32LE(at) === 0x02014b50;) {
      const nameLength = list.readUInt16LE(at + 28);
      if (list.toString('utf8', at + 46, at + 46 + nameLength) === name) {
        const method = list.readUInt16LE(at + 10);
        const packed = list.readUInt32LE(at + 20);
        const offset = list.readUInt32LE(at + 42);
        const local = await read(30, offset);
        const start = offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
        if (method !== 0 && method !== 8) throw new Error('The archive uses an unknown compression');
        await pipeline(
          fs.createReadStream(archive, { start, end: start + packed - 1 }),
          ...(method === 8 ? [zlib.createInflateRaw()] : []),
          fs.createWriteStream(target, { mode: 0o755 }),
          { signal },
        );
        return;
      }
      at += 46 + nameLength + list.readUInt16LE(at + 30) + list.readUInt16LE(at + 32);
    }
    throw new Error(`The archive has no ${name}`);
  } finally {
    await file.close();
  }
}

// Unpacks the named files of one container image layer, if it has them.
export async function fromLayer(archive, mediaType, names, folder, signal) {
  const unpack = /gzip$/.test(mediaType) ? [zlib.createGunzip()] : /zstd$/.test(mediaType) ? [zlib.createZstdDecompress()] : [];
  const tar = spawn('tar', ['-x', '-C', folder, '--no-same-owner', '--wildcards', ...names.flatMap((n) => [n, `./${n}`])], {
    stdio: ['pipe', 'ignore', 'ignore'], signal,
  });
  // tar also reports the names it did not find; the caller checks the result.
  const closed = new Promise((resolve, reject) => tar.on('close', resolve).on('error', reject));
  await Promise.all([closed, pipeline(fs.createReadStream(archive), ...unpack, tar.stdin, { signal }).catch((err) => {
    if (err.code !== 'EPIPE') throw err;
  })]);
}
