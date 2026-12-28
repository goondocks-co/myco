import { describe, test, expect, spyOn } from 'bun:test';
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "../support/fenced-fs.mjs";
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import {
  atomicWriteFileSync,
  durableRemovePathSync,
  reconcileDurableRemovalTombstonesSync,
} from '../../packages/myco/src/utils/atomic-write.js';


describe('atomicWriteFileSync mode option', () => {
  test.skipIf(process.platform === 'win32')('a replaced file keeps its permission bits unless a mode is named', () => {
    const dir = mkdtempSync(join(tmpdir(), 'myco-atomic-mode-'));
    const file = join(dir, 'settings.json');
    writeFileSync(file, '{}');
    fs.chmodSync(file, 0o600);
    atomicWriteFileSync(file, '{"a":1}');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    atomicWriteFileSync(file, '{"a":2}', { mode: 0o644 });
    expect(statSync(file).mode & 0o777).toBe(0o644);
  });

  test.skipIf(process.platform === 'win32')(
    'does not accept a replacement parent after durable removal publication',
    () => {
      const container = mkdtempSync(join(tmpdir(), 'myco-atomic-remove-parent-replace-'));
      const dir = join(container, 'store');
      const relocated = join(container, 'relocated-store');
      fs.mkdirSync(dir);
      const target = join(dir, 'secrets.env');
      writeFileSync(target, 'TOKEN=retired\n');
      const originalRename = fs.renameSync.bind(fs);
      const originalRemove = fs.rmSync.bind(fs);
      let publishedTombstone: string | undefined;
      let replacementActive = false;
      const replacementRemovals: string[] = [];
      const renameSpy = spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
        originalRename(source, destination);
        if (String(source) === target) {
          publishedTombstone = String(destination);
          originalRename(dir, relocated);
          fs.mkdirSync(dir);
          replacementActive = true;
        }
      });
      const removeSpy = spyOn(fs, 'rmSync').mockImplementation(((removedPath, options) => {
        if (replacementActive && String(removedPath).startsWith(`${dir}${sep}`)) {
          replacementRemovals.push(String(removedPath));
        }
        return originalRemove(removedPath, options);
      }) as typeof fs.rmSync);

      try {
        expect(() => durableRemovePathSync(target)).toThrow();
      } finally {
        removeSpy.mockRestore();
        renameSpy.mockRestore();
      }

      expect(publishedTombstone).toBeDefined();
      expect(replacementRemovals).toEqual([]);
      expect(readdirSync(dir)).toEqual([]);
      expect(readFileSync(
        join(relocated, basename(publishedTombstone!)),
        'utf-8',
      )).toBe('TOKEN=retired\n');
    },
  );

  test.skipIf(process.platform === 'win32')(
    'does not accept or durability-sync a replacement parent after atomic publication',
    () => {
      const container = mkdtempSync(join(tmpdir(), 'myco-atomic-write-parent-replace-'));
      const dir = join(container, 'store');
      const relocated = join(container, 'relocated-store');
      fs.mkdirSync(dir);
      const target = join(dir, 'secrets.env');
      const originalOpen = fs.openSync.bind(fs);
      const originalRename = fs.renameSync.bind(fs);
      let replacementActive = false;
      const replacementOpens: string[] = [];
      const openSpy = spyOn(fs, 'openSync').mockImplementation(
        ((openedPath: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
          if (replacementActive
            && (String(openedPath) === dir || String(openedPath).startsWith(`${dir}${sep}`))) {
            replacementOpens.push(String(openedPath));
          }
          return originalOpen(openedPath, flags, mode);
        }) as typeof fs.openSync,
      );
      const renameSpy = spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
        originalRename(source, destination);
        if (String(destination) === target) {
          originalRename(dir, relocated);
          fs.mkdirSync(dir);
          writeFileSync(target, 'TOKEN=replacement\n');
          replacementActive = true;
        }
      });

      try {
        expect(() => atomicWriteFileSync(
          target,
          'TOKEN=published\n',
          { mode: 0o600, durable: true },
        )).toThrow();
      } finally {
        renameSpy.mockRestore();
        openSpy.mockRestore();
      }

      expect(replacementOpens).toEqual([]);
      expect(readFileSync(target, 'utf-8')).toBe('TOKEN=replacement\n');
      expect(readFileSync(join(relocated, 'secrets.env'), 'utf-8'))
        .toBe('TOKEN=published\n');
    },
  );

  test('targeted tombstone reconciliation does not remove another capability’s tombstone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'myco-atomic-targeted-reconcile-'));
    const secretTombstone = join(dir, '.myco-remove-secrets.env-123-token');
    const unrelatedTombstone = join(dir, '.myco-remove-membership.json-123-token');
    writeFileSync(secretTombstone, 'TOKEN=retired\n');
    writeFileSync(unrelatedTombstone, '{}\n');

    reconcileDurableRemovalTombstonesSync(dir, 'secrets.env');

    expect(existsSync(secretTombstone)).toBe(false);
    expect(existsSync(unrelatedTombstone)).toBe(true);
  });

  test('retries partial writes until the complete buffer is published', () => {
    const dir = mkdtempSync(join(tmpdir(), 'myco-atomic-partial-write-'));
    const finalPath = join(dir, 'secrets.env');
    const content = 'TOKEN=complete-secret\n';
    const originalWrite = fs.writeSync.bind(fs);
    const writeSpy = spyOn(fs, 'writeSync').mockImplementation(
      ((fd: number, buffer: Uint8Array, offset?: number | null, length?: number | null) => {
        const from = offset ?? 0;
        const take = length ?? buffer.byteLength - from;
        return originalWrite(fd, buffer, from, Math.min(take, 3), null);
      }) as typeof fs.writeSync,
    );
    let writeCalls = 0;

    try {
      atomicWriteFileSync(finalPath, content, { mode: 0o600 });
      writeCalls = writeSpy.mock.calls.length;
    } finally {
      writeSpy.mockRestore();
    }

    expect(writeCalls).toBeGreaterThan(1);
    expect(readFileSync(finalPath, 'utf-8')).toBe(content);
  });

  test('rejects zero-progress writes without changing the target or retaining a tempfile', () => {
    const dir = mkdtempSync(join(tmpdir(), 'myco-atomic-zero-write-'));
    const finalPath = join(dir, 'secrets.env');
    writeFileSync(finalPath, 'TOKEN=old\n');
    const writeSpy = spyOn(fs, 'writeSync').mockReturnValue(0);

    try {
      expect(() => atomicWriteFileSync(finalPath, 'TOKEN=new\n', { mode: 0o600 }))
        .toThrow(/zero bytes/);
    } finally {
      writeSpy.mockRestore();
    }

    expect(readFileSync(finalPath, 'utf-8')).toBe('TOKEN=old\n');
    expect(readdirSync(dir).filter((name) => name.startsWith('secrets.env.tmp-'))).toEqual([]);
  });
});
