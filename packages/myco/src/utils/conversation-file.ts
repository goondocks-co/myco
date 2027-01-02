/**
 * An agent's conversation file, read as it was written. Codex compresses one it has not touched for about a week and
 * leaves `<name>.zst` in its place: that one is read as the file it was, with its size and its bytes, and nothing is
 * written beside it.
 */
import fs from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';

const PACKED = '.zst';

/** The name a conversation file was written under. */
export const conversationName = (name: string): string => name.endsWith(PACKED) ? name.slice(0, -PACKED.length) : name;

/** `read` of a file, or `readPacked` of the compressed one in its place. Where there is none, the file is missing. */
function either<T>(file: string, read: (file: string) => T, readPacked: (packed: string) => T): T {
  try { return read(file); }
  catch (error) {
    const packed = file + PACKED;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !fs.existsSync(packed)) throw error;
    return readPacked(packed);
  }
}

function slice(file: string, offset: number, length: number): Buffer {
  const fd = fs.openSync(file, 'r');
  try {
    const bytes = Buffer.alloc(length);
    return bytes.subarray(0, fs.readSync(fd, bytes, 0, length, offset));
  } finally { fs.closeSync(fd); }
}

/** The last file unpacked: one is read in many slices, in order. */
let last: { of: string; bytes: Buffer } | undefined;

function unpacked(packed: string): Buffer {
  const { ino, mtimeMs } = fs.statSync(packed);
  const of = `${packed}:${ino}:${mtimeMs}`;
  if (last?.of !== of) last = { of, bytes: zstdDecompressSync(fs.readFileSync(packed)) };
  return last.bytes;
}

/** The size a compressed file had, which its first frame's header says (RFC 8878, 3.1.1.1); unpacked to count where it does not. */
function sizeOf(packed: string): number {
  const header = slice(packed, 0, 18);
  const flags = header[4]!;
  const bytes = [0, 2, 4, 6][flags >> 6]!;
  if (bytes === 0) return unpacked(packed).length;
  return header.readUIntLE(5 + (flags & 32 ? 0 : 1) + [0, 1, 2, 4][flags & 3]!, bytes) + (bytes === 2 ? 256 : 0);
}

/** What the file system says of a conversation file; a compressed one has the size it had. */
export const conversationStat = (file: string): fs.Stats =>
  either(file, (plain) => fs.statSync(plain), (packed) => Object.assign(fs.statSync(packed), { size: sizeOf(packed) }));

/** Whether a conversation file was ever written, compressed since or not. One that cannot be looked at counts as written. */
export function conversationExists(file: string): boolean {
  try { conversationStat(file); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
}

/** At most `length` bytes of a conversation file from `offset`. */
export const conversationSlice = (file: string, offset: number, length: number): Buffer =>
  either(file, (plain) => slice(plain, offset, length), (packed) => unpacked(packed).subarray(offset, offset + length));
