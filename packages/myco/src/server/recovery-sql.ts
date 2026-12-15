import fs from 'node:fs';
import { createHash, type Hash } from 'node:crypto';
import path from 'node:path';
import { checkHostedImportOptions, writeSnapshotImport } from '@goondocks/myco-server/recovery';
import { syncDirectoryForDurability } from '@myco/utils/atomic-write.js';

/**
 * D1 refuses an import file over 5 GB (D1 limits, "Maximum file import (d1 execute) size"); a part over this is refused
 * before the first upload.
 */
export const D1_IMPORT_FILE_BYTES = 5_000_000_000;

export interface RecoveryPart { part: number; file: string; bytes: number; sha256: string }
export interface RecoverySql { tables: number; rows: number; statements: number; bytes: number; parts: RecoveryPart[] }

/**
 * Writes the hosted import of a closed recovery snapshot as private, numbered part files in `destination`, which
 * appears only once every part is whole and flushed.
 */
export function writeRecoverySql(databasePath: string, destination: string, sourceFingerprint?: string, partBytes?: number): RecoverySql {
  checkHostedImportOptions({ sourceFingerprint, partBytes });
  if (fs.existsSync(destination)) throw new Error('recovery SQL destination already exists');
  const partial = destination + '.partial';
  const name = (part: number) => `snapshot-${String(part).padStart(4, '0')}.sql`;
  let current: { fd: number; hash: Hash } | undefined;
  let ownsPartial = false;
  try {
    const written = writeSnapshotImport(databasePath, {
      open(part) {
        if (!ownsPartial) {
          fs.mkdirSync(partial, { mode: 0o700 });
          ownsPartial = true;
        }
        current = { fd: fs.openSync(path.join(partial, name(part)), 'wx', 0o600), hash: createHash('sha256') };
      },
      write(bytes) {
        for (let offset = 0; offset < bytes.length;) {
          const count = fs.writeSync(current!.fd, bytes, offset, bytes.length - offset);
          if (count === 0) throw new Error('recovery SQL write made no progress');
          offset += count;
        }
        current!.hash.update(bytes);
      },
      digest: () => current!.hash.copy().digest('hex'),
      close() {
        fs.fsyncSync(current!.fd);
        fs.closeSync(current!.fd);
        current = undefined;
      },
    }, { sourceFingerprint, partBytes });
    syncDirectoryForDurability(partial);
    fs.renameSync(partial, destination);
    ownsPartial = false;
    syncDirectoryForDurability(path.dirname(destination));
    return { ...written, parts: written.parts.map((part) => ({ ...part, file: path.join(destination, name(part.part)) })) };
  } finally {
    if (current !== undefined) fs.closeSync(current.fd);
    if (ownsPartial) fs.rmSync(partial, { recursive: true, force: true });
  }
}
