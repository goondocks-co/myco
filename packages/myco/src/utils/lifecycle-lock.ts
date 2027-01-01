/**
 * Single-instance enforcement via OS file locking.
 *
 * The process holding the lock IS the authoritative owner of the
 * resource it gates (Myco daemon, capture buffer writer, etc.).
 * `daemon.json`, HTTP probes, and SQLite write locks are all downstream
 * of this primitive — none of them are consulted as a source of truth
 * for "who owns this."
 *
 * Implementation: `flock(2)` via Bun FFI on macOS and Linux. The lock
 * is released by the kernel on process death (crash, signal, exit) so
 * orphans cannot retain ownership.
 *
 * NFS caveat: `flock(2)` semantics on NFS are historically unreliable
 * across kernel + NFS-server versions. `~/.myco/` is local-disk in the
 * normal install so this is a non-issue for the target deployment.
 * Anyone repurposing the primitive for a path that may live on NFS
 * needs to design for that — a stale silent acquisition would defeat
 * the single-instance guarantee.
 *
 * Two modes: an exclusive lease, which is the single-owner primitive above, and a shared lease, which coexists with
 * other shared leases and excludes every exclusive one. A shared holder owns nothing in the file: it writes no holder
 * record, never truncates, and refuses `update`. Only an exclusive holder writes the record readers see.
 *
 * Windows: `LockFileEx`/`UnlockFileEx` via Bun FFI (kernel32) are the
 * equivalent primitive. The lock is held on a high-offset sentinel byte
 * (LockFileEx is mandatory, not advisory like flock, so the metadata at
 * offset 0 stays readable) and auto-releases when the handle closes on
 * process death.
 */

import fs from 'node:fs';
import { constants as osConstants } from 'node:os';
import path from 'node:path';
import { dlopen, FFIType, suffix, ptr, read } from 'bun:ffi';

// `flock(2)` operation flags. Linux and macOS agree on these values.
const LOCK_SH = 1;
const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;
const LOCK_WAIT_POLL_MS = 10;
const lockWaiter = new Int32Array(new SharedArrayBuffer(4));
const retryableFlockErrnos = new Set([
  osConstants.errno.EAGAIN,
  osConstants.errno.EWOULDBLOCK,
  osConstants.errno.EINTR,
]);

interface FlockApi {
  flock(fd: number, op: number): number;
  errno(): number;
}

function lockDeadline(opts: AcquireOptions): number | undefined {
  if (!opts.wait || opts.timeoutMs === undefined) return undefined;
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs < 0) {
    throw new RangeError('LifecycleLock: timeoutMs must be a non-negative finite number');
  }
  return performance.now() + opts.timeoutMs;
}

function waitForLockRetry(deadline: number): boolean {
  const remaining = deadline - performance.now();
  if (remaining <= 0) return false;
  Atomics.wait(lockWaiter, 0, 0, Math.min(remaining, LOCK_WAIT_POLL_MS));
  return true;
}

function flockAcquire(
  flockApi: FlockApi, fd: number, lockPath: string, mode: number, wait: boolean, deadline: number | undefined,
): boolean {
  const operation = mode | (wait && deadline === undefined ? 0 : LOCK_NB);
  try {
    do {
      if (flockApi.flock(fd, operation) === 0) return true;
      if (deadline === undefined) return false;
      const errno = flockApi.errno();
      if (!retryableFlockErrnos.has(errno)) {
        const code = Object.entries(osConstants.errno).find(([, value]) => value === errno)?.[0] ?? `ERRNO_${errno}`;
        throw Object.assign(new Error(`LifecycleLock: flock failed on ${lockPath} (${code}, errno ${errno})`), { code });
      }
    } while (waitForLockRetry(deadline));
    return false;
  } catch (error) {
    try { fs.closeSync(fd); } catch { /* fd may already be closed */ }
    throw error;
  }
}

/**
 * Candidate library names per platform. The plain `libc.${suffix}`
 * form works on macOS (where `libc.dylib` resolves to libSystem) but
 * NOT on Linux: `libc.so` is a GNU ld linker script, not a runtime-
 * loadable shared object. The actual runtime library is `libc.so.6`.
 * Try the versioned name first, fall back to the suffix-only name
 * for unusual distros that expose a generic libc.
 */
function libcCandidates(): readonly string[] {
  if (process.platform === 'linux') return ['libc.so.6', `libc.${suffix}`];
  if (process.platform === 'darwin') return [`libc.${suffix}`, 'libSystem.dylib'];
  return [`libc.${suffix}`];
}

let flockBinding: FlockApi | null = null;
let flockBindingError: Error | null = null;

function loadFlock(): FlockApi {
  if (flockBinding) return flockBinding;
  if (flockBindingError) throw flockBindingError;
  if (process.platform === 'win32') {
    // Unreachable in practice: acquire()/withFileLockSync() route win32 to the
    // LockFileEx path before calling loadFlock(). Kept as a fast-fail so a
    // future caller that forgets the win32 guard surfaces here clearly instead
    // of failing obscurely inside dlopen('libc').
    flockBindingError = new Error('LifecycleLock: loadFlock() must not be reached on win32 (use the LockFileEx path)');
    throw flockBindingError;
  }
  const errors: string[] = [];
  const errnoSymbol = process.platform === 'darwin' ? '__error' : '__errno_location';
  for (const name of libcCandidates()) {
    try {
      const lib = dlopen(name, {
        flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
        [errnoSymbol]: { args: [], returns: FFIType.ptr },
      });
      const symbols = lib.symbols as unknown as Record<string, (...args: number[]) => number | null>;
      flockBinding = {
        flock: symbols.flock as FlockApi['flock'],
        errno: () => {
          const address = symbols[errnoSymbol]!();
          if (address === null) throw new Error(`LifecycleLock: ${errnoSymbol} returned no errno address`);
          return read.i32(address);
        },
      };
      return flockBinding!;
    } catch (err) {
      errors.push(`${name}: ${(err as Error).message}`);
    }
  }
  flockBindingError = new Error(
    `LifecycleLock: failed to bind libc.flock — refusing to start. Tried: ${errors.join('; ')}`,
  );
  throw flockBindingError;
}

// ---------------------------------------------------------------------------
// Windows: LockFileEx via kernel32 — the equivalent of flock on POSIX.
// ---------------------------------------------------------------------------

// FILE_GENERIC_READ | FILE_GENERIC_WRITE. We deliberately use the SPECIFIC
// rights (bit 31 clear) rather than GENERIC_READ|GENERIC_WRITE (0xC0000000):
// bun:ffi marshals a u32 argument with the high bit set incorrectly, so
// 0xC0000000 reaches CreateFileW as the wrong access mask and the file opens
// without real read/write access (every later op returns ACCESS_DENIED).
const WIN_FILE_ACCESS = 0x0012_019f;
const WIN_FILE_SHARE_RW = 0x3; // FILE_SHARE_READ | FILE_SHARE_WRITE
const WIN_OPEN_ALWAYS = 0x4;
const WIN_OPEN_EXISTING = 0x3;
const WIN_ERROR_FILE_NOT_FOUND = 2;
const WIN_ERROR_PATH_NOT_FOUND = 3;
const WIN_FILE_ATTRIBUTE_NORMAL = 0x80;
const WIN_INVALID_HANDLE = 0xffff_ffff_ffff_ffffn;
const WIN_LOCKFILE_FAIL_IMMEDIATELY = 0x1;
const WIN_LOCKFILE_EXCLUSIVE_LOCK = 0x2;
const WIN_ERROR_LOCK_VIOLATION = 33;
// Lock a single sentinel byte far past EOF. flock on POSIX is advisory and
// locks the whole file; LockFileEx is MANDATORY (blocks reads/writes to the
// locked range), so locking the metadata bytes would stop `readLockHolder`
// from reading the holder record. A high-offset sentinel keeps the metadata
// at offset 0 free for node:fs read/write.
const WIN_SENTINEL_OFFSET = 0x1000_0000; // 256 MiB

interface Kernel32 {
  CreateFileW: (
    lpFileName: number, dwAccess: number, dwShare: number, lpSecurity: bigint,
    dwCreation: number, dwFlags: number, hTemplate: bigint,
  ) => number | bigint;
  LockFileEx: (
    hFile: bigint, dwFlags: number, dwReserved: number,
    nLow: number, nHigh: number, lpOverlapped: number,
  ) => number;
  UnlockFileEx: (
    hFile: bigint, dwReserved: number, nLow: number, nHigh: number, lpOverlapped: number,
  ) => number;
  CloseHandle: (hFile: bigint) => number;
  GetLastError: () => number;
}

let kernel32Binding: Kernel32 | null = null;
let kernel32BindingError: Error | null = null;

function loadKernel32(): Kernel32 {
  if (kernel32Binding) return kernel32Binding;
  if (kernel32BindingError) throw kernel32BindingError;
  try {
    const lib = dlopen('kernel32.dll', {
      CreateFileW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.u64, FFIType.u32, FFIType.u32, FFIType.u64], returns: FFIType.u64 },
      LockFileEx: { args: [FFIType.u64, FFIType.u32, FFIType.u32, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
      UnlockFileEx: { args: [FFIType.u64, FFIType.u32, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
      CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
      GetLastError: { args: [], returns: FFIType.u32 },
    });
    kernel32Binding = lib.symbols as unknown as Kernel32;
    return kernel32Binding;
  } catch (err) {
    kernel32BindingError = new Error(
      `LifecycleLock: failed to bind kernel32 (LockFileEx) — refusing to start: ${(err as Error).message}`,
    );
    throw kernel32BindingError;
  }
}

// Build a 32-byte OVERLAPPED with Offset at the high sentinel. Callers MUST hold
// the returned buffer in a local across the FFI call: `ptr()` returns a plain
// integer, so an inline `ptr(winOverlapped())` would let the backing buffer be
// GC'd before the synchronous LockFileEx/UnlockFileEx dereferences it (Bun FFI).
function winOverlapped(): Uint8Array {
  const buf = new Uint8Array(32);
  new DataView(buf.buffer).setUint32(16, WIN_SENTINEL_OFFSET, true); // OVERLAPPED.Offset
  return buf;
}

function winOpenLockHandle(k: Kernel32, lockPath: string, create = true): bigint {
  const pathBuf = Buffer.from(lockPath + '\0', 'utf16le');
  const handle = BigInt(
    k.CreateFileW(ptr(pathBuf), WIN_FILE_ACCESS, WIN_FILE_SHARE_RW, 0n, create ? WIN_OPEN_ALWAYS : WIN_OPEN_EXISTING, WIN_FILE_ATTRIBUTE_NORMAL, 0n),
  );
  if (handle === WIN_INVALID_HANDLE) {
    const error = k.GetLastError();
    throw Object.assign(new Error(`LifecycleLock: CreateFileW failed on ${lockPath} (GetLastError ${error})`), {
      ...(error === WIN_ERROR_FILE_NOT_FOUND || error === WIN_ERROR_PATH_NOT_FOUND ? { code: 'ENOENT' } : {}),
    });
  }
  return handle;
}

function writeHolderFile(lockPath: string, info: LockHolder): void {
  fs.writeFileSync(lockPath, JSON.stringify(info, null, 2) + '\n');
}

function winAcquire(lockPath: string, opts: AcquireOptions, deadline: number | undefined): AcquireResult {
  const k = loadKernel32();
  if (opts.create !== false) fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const handle = winOpenLockHandle(k, lockPath, opts.create !== false);
  const ov = winOverlapped();
  const shared = opts.mode === 'shared';
  const flags = (shared ? 0 : WIN_LOCKFILE_EXCLUSIVE_LOCK)
    | (opts.wait && deadline === undefined ? 0 : WIN_LOCKFILE_FAIL_IMMEDIATELY);
  let rc: number;
  do {
    rc = k.LockFileEx(handle, flags, 0, 1, 0, ptr(ov));
    if (rc !== 0) break;
    if (deadline === undefined || k.GetLastError() !== WIN_ERROR_LOCK_VIOLATION) break;
  } while (waitForLockRetry(deadline));
  if (rc === 0) {
    const holder = readLockHolder(lockPath);
    k.CloseHandle(handle);
    return { acquired: false, holder, holderPid: holder?.pid ?? null };
  }
  if (shared) {
    const lease = winRelease(k, handle, () => {});
    return { acquired: true, lock: { release: lease.release, update: refuseSharedUpdate, path: lockPath, pid: process.pid } };
  }

  const command = opts.command ?? process.argv.join(' ');
  const current: LockHolder = {
    pid: process.pid,
    startedAt: Math.floor(Date.now() / 1000),
    command,
  };
  // Metadata is written via node:fs (a separate handle): the lock is held on a
  // high-offset sentinel byte, so the metadata region at offset 0 is free. Only
  // the lock holder writes after acquiring — the same convention the advisory
  // flock path relies on.
  writeHolderFile(lockPath, current);

  // Truncate so a fresh hook process doesn't read a dead holder's record.
  const lease = winRelease(k, handle, () => { try { fs.writeFileSync(lockPath, ''); } catch { /* best-effort */ } });
  const release = lease.release;

  const update = (metadata: Partial<LockHolder>): void => {
    if (!lease.held()) return;
    Object.assign(current, metadata);
    writeHolderFile(lockPath, current);
  };

  return {
    acquired: true,
    lock: { release, update, path: lockPath, pid: process.pid },
  };
}

/** A `LockFileEx` lease's release, run once, on `release()` and on process exit. `held()` answers whether it still holds. */
function winRelease(k: Kernel32, handle: bigint, before: () => void): { release: () => void; held: () => boolean } {
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    process.off('exit', release);
    before();
    try { const ov = winOverlapped(); k.UnlockFileEx(handle, 0, 1, 0, ptr(ov)); } catch { /* idem */ }
    try { k.CloseHandle(handle); } catch { /* idem */ }
  };
  process.on('exit', release);
  return { release, held: () => !released };
}

/** A shared lease owns nothing in the lock file, so it has no record to update. */
function refuseSharedUpdate(): never {
  throw new Error('LifecycleLock: a shared lease writes no holder record');
}

/**
 * A `flock` shared lease: it coexists with other shared leases, excludes every exclusive one, writes and truncates
 * nothing, and is released by the kernel when this process ends.
 */
function sharedLease(flockApi: FlockApi, fd: number, lockPath: string, wait = false, deadline?: number): AcquireResult {
  if (!flockAcquire(flockApi, fd, lockPath, LOCK_SH, wait, deadline)) {
    const holder = readHolderMetadata(fd);
    fs.closeSync(fd);
    return { acquired: false, holder, holderPid: holder?.pid ?? null };
  }
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    process.off('exit', release);
    try { flockApi.flock(fd, LOCK_UN); } catch { /* fd may already be closed */ }
    try { fs.closeSync(fd); } catch { /* idem */ }
  };
  process.on('exit', release);
  return { acquired: true, lock: { release, update: refuseSharedUpdate, path: lockPath, pid: process.pid } };
}

function winWithFileLockSync<T>(lockPath: string, fn: () => T, options: FileLockOptions): T {
  const create = options.create !== false;
  const readIfMissing = options.readIfMissing === true;
  const k = loadKernel32();
  if (create) fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let handle: bigint;
  try { handle = winOpenLockHandle(k, lockPath, create); }
  catch (error) {
    if (!create && readIfMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return fn();
    throw error;
  }
  try {
    const ov = winOverlapped();
    if (k.LockFileEx(handle, WIN_LOCKFILE_EXCLUSIVE_LOCK | (options.wait === false ? WIN_LOCKFILE_FAIL_IMMEDIATELY : 0), 0, 1, 0, ptr(ov)) === 0) {
      throw new Error(`winWithFileLockSync: LockFileEx failed on ${lockPath} (GetLastError ${k.GetLastError()})`);
    }
    return fn();
  } finally {
    try { const ov = winOverlapped(); k.UnlockFileEx(handle, 0, 1, 0, ptr(ov)); } catch { /* idem */ }
    try { k.CloseHandle(handle); } catch { /* idem */ }
  }
}

export interface LockHolder {
  pid: number;
  startedAt: number;
  command?: string;
  /** Port the lock holder is serving on. Written after `acquire()`
   *  once the HTTP listener has bound, via `LockHandle.update()`. The
   *  daemon-client discovery path reads this when `daemon.json` is
   *  absent — making the canonical `~/.myco/service/daemon.json` a
   *  cache rather than a hard requirement for capture to reach the
   *  daemon. */
  port?: number;
  /** Daemon-issued bearer token (G4). Recorded so out-of-band
   *  callers that discover via the lock can attach `x-myco-auth` to
   *  context-switching requests without needing `daemon.json`. */
  authToken?: string;
  /** Windows: the holder runs inside a Job Object that ends it with the process that started it. */
  contained?: boolean;
  /** The Myco home the holder works for, where one lock serves several. */
  home?: string;
  /** What the lock is held for, in its owner's words, where others act on it. `command` is only for people to read. */
  work?: string;
}

export interface LockHandle {
  release(): void;
  /** Merge `metadata` into the on-disk holder record. Used by the
   *  daemon to publish its port and auth-token after `start()` binds.
   *  Writes through the same fd that holds the flock, so updates are
   *  atomic with respect to ownership: only the lock holder can
   *  rewrite the file. */
  update(metadata: Partial<LockHolder>): void;
  readonly path: string;
  readonly pid: number;
  /** The descriptor an exclusive lock is held on (macOS and Linux). A process started with it open keeps the lock held until it ends or this handle is released. */
  readonly fd?: number;
}

export interface AcquireSuccess {
  acquired: true;
  lock: LockHandle;
}

export interface AcquireRefused {
  acquired: false;
  holder: LockHolder | null;
  holderPid: number | null;
}

export type AcquireResult = AcquireSuccess | AcquireRefused;

export interface AcquireOptions {
  /** Wait for the lease rather than returning a contention result. */
  wait?: boolean;
  /** Bound `wait: true` in milliseconds. A timed out wait returns holder metadata. */
  timeoutMs?: number;
  /** Override the command string written to the lock file. Defaults to
   *  `process.argv.join(' ')`. Informational only. */
  command?: string;
  /** `shared` coexists with other shared leases and excludes every exclusive
   *  one; it writes, truncates and updates nothing. Defaults to `exclusive`. */
  mode?: 'exclusive' | 'shared';
  /** False opens an existing lock only, without creating its parent or file. */
  create?: boolean;
}

export const LifecycleLock = {
  acquire(lockPath: string, opts: AcquireOptions = {}): AcquireResult {
    const deadline = lockDeadline(opts);
    if (process.platform === 'win32') return winAcquire(lockPath, opts, deadline);
    const flockApi = loadFlock();
    if (opts.create !== false) fs.mkdirSync(path.dirname(lockPath), { recursive: true });

    let fd = fs.openSync(lockPath, fs.constants.O_RDWR | (opts.create !== false ? fs.constants.O_CREAT : 0), 0o644);
    if (opts.mode === 'shared') return sharedLease(flockApi, fd, lockPath, opts.wait, deadline);
    for (let attempt = 0; ; attempt++) {
      if (!flockAcquire(flockApi, fd, lockPath, LOCK_EX, opts.wait === true, deadline)) {
        const holder = readHolderMetadata(fd);
        fs.closeSync(fd);
        return {
          acquired: false,
          holder,
          holderPid: holder?.pid ?? null,
        };
      }
      if (namesSameFile(fd, lockPath)) break;
      // Locked a file that was unlinked under it: take the lock again on the file the path names now.
      try { flockApi.flock(fd, LOCK_UN); } catch { /* fd may already be closed */ }
      try { fs.closeSync(fd); } catch { /* idem */ }
      if (attempt >= LOCK_IDENTITY_RETRIES) throw new Error(`LifecycleLock: ${lockPath} kept changing under its lock`);
      fd = fs.openSync(lockPath, fs.constants.O_RDWR | (opts.create !== false ? fs.constants.O_CREAT : 0), 0o644);
    }

    const command = opts.command ?? process.argv.join(' ');
    const current: LockHolder = {
      pid: process.pid,
      startedAt: Math.floor(Date.now() / 1000),
      command,
    };
    writeHolderMetadata(fd, current);

    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      process.off('exit', release);
      // Truncate the lockfile in-place before releasing the flock so the
      // hook-discovery lock-tier fallback (readLockHolder) doesn't return
      // a dead holder's PID + port to a fresh hook process. The next
      // acquirer's writeHolderMetadata starts from an empty file. The
      // truncate happens while we still hold the lock — readers using
      // readLockHolder are racing with us regardless, and they handle a
      // zero-length file as "no holder" (returns null and falls through
      // to /health discovery).
      try { fs.ftruncateSync(fd, 0); } catch { /* fd may already be closed */ }
      try { flockApi.flock(fd, LOCK_UN); } catch { /* fd may already be closed */ }
      try { fs.closeSync(fd); } catch { /* idem */ }
    };
    process.on('exit', release);

    const update = (metadata: Partial<LockHolder>): void => {
      if (released) return;
      Object.assign(current, metadata);
      writeHolderMetadata(fd, current);
    };

    return {
      acquired: true,
      lock: { release, update, path: lockPath, pid: process.pid, fd },
    };
  },
};

/**
 * Run `fn` while holding an exclusive flock on `lockPath`.
 *
 * Distinct primitive from `LifecycleLock.acquire`: this one BLOCKS
 * waiting for the lock unless `wait: false`, and releases as soon as `fn`
 * returns. With `create: false` and `readIfMissing: true`, an absent companion
 * permits an unlocked read; callback errors still propagate. Used for short-lived critical sections — typically
 * sub-millisecond — where contention is rare and the caller wants
 * to serialize without writing its own retry loop.
 *
 * The libc flock call returns in microseconds when uncontended; for
 * the daemon's buffer-append usage this is acceptable on the hot
 * path.
 */
interface FileLockOptions { create?: boolean; readIfMissing?: boolean; wait?: boolean }

export function withFileLockSync<T>(lockPath: string, fn: () => T, options: FileLockOptions = {}): T {
  const create = options.create !== false;
  if (process.platform === 'win32') return winWithFileLockSync(lockPath, fn, options);
  const flockApi = loadFlock();
  if (create) fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; ; attempt++) {
    let fd: number;
    try { fd = fs.openSync(lockPath, fs.constants.O_RDWR | (create ? fs.constants.O_CREAT : 0), 0o644); }
    catch (error) {
      if (!create && options.readIfMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return fn();
      throw error;
    }
    let held = false;
    try {
      if (flockApi.flock(fd, LOCK_EX | (options.wait === false ? LOCK_NB : 0)) !== 0) {
        throw new Error(`withFileLockSync: flock(LOCK_EX) failed on ${lockPath}`);
      }
      held = true;
      // The file this lock is on must still be the one the path names: a lock on a file unlinked while this process
      // waited for it excludes no one who opens the path now.
      if (!namesSameFile(fd, lockPath)) {
        if (attempt >= LOCK_IDENTITY_RETRIES) throw new Error(`withFileLockSync: ${lockPath} kept changing under its lock`);
        continue;
      }
      return fn();
    } finally {
      if (held) { try { flockApi.flock(fd, LOCK_UN); } catch { /* fd may already be closed */ } }
      try { fs.closeSync(fd); } catch { /* idem */ }
    }
  }
}

/** How many times a lock is taken again when the path it was taken on was unlinked under it. */
const LOCK_IDENTITY_RETRIES = 100;

/**
 * Whether the file `fd` is open on is the file `lockPath` names now (POSIX). A lock file another process unlinked
 * while this one waited for its lock is still open here, and a lock on it no longer excludes a process that opens the
 * path: that process creates a new file and locks it at once.
 */
function namesSameFile(fd: number, lockPath: string): boolean {
  let held: fs.Stats;
  try {
    held = fs.fstatSync(fd);
  } catch {
    // Nothing to compare with is no evidence the path moved.
    return true;
  }
  // A store that reports no file identity (an in-memory filesystem) gives nothing to compare, and is taken at its word.
  if (!(held.ino > 0)) return true;
  let named: fs.Stats;
  try {
    named = fs.statSync(lockPath);
  } catch (err) {
    // Gone from its path: unlinked under this lock.
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  return held.ino === named.ino && held.dev === named.dev;
}

function writeHolderMetadata(fd: number, info: LockHolder): void {
  const json = JSON.stringify(info, null, 2) + '\n';
  fs.ftruncateSync(fd, 0);
  fs.writeSync(fd, json, 0);
}

function readHolderMetadata(fd: number): LockHolder | null {
  try {
    const stat = fs.fstatSync(fd);
    if (stat.size === 0) return null;
    const buf = Buffer.allocUnsafe(stat.size);
    fs.readSync(fd, buf, 0, stat.size, 0);
    const parsed = JSON.parse(buf.toString('utf-8')) as Partial<LockHolder>;
    if (typeof parsed.pid !== 'number' || typeof parsed.startedAt !== 'number') return null;
    return {
      pid: parsed.pid,
      startedAt: parsed.startedAt,
      command: typeof parsed.command === 'string' ? parsed.command : undefined,
      port: typeof parsed.port === 'number' ? parsed.port : undefined,
      authToken: typeof parsed.authToken === 'string' ? parsed.authToken : undefined,
      ...(parsed.contained === true ? { contained: true } : {}),
      ...(typeof parsed.home === 'string' ? { home: parsed.home } : {}),
    ...(typeof parsed.work === 'string' ? { work: parsed.work } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Read the lock-holder record from a lockfile path without holding the
 * lock — the fallback source of truth for daemon-client discovery when
 * `daemon.json` is absent. The owner's flock is unaffected: this is a
 * pure read, no flock call.
 */
export function readLockHolder(lockPath: string): LockHolder | null {
  let raw: string;
  try {
    raw = fs.readFileSync(lockPath, 'utf-8');
  } catch {
    return null;
  }
  if (raw.length === 0) return null;
  let parsed: Partial<LockHolder>;
  try {
    parsed = JSON.parse(raw) as Partial<LockHolder>;
  } catch {
    return null;
  }
  if (typeof parsed.pid !== 'number' || typeof parsed.startedAt !== 'number') return null;
  return {
    pid: parsed.pid,
    startedAt: parsed.startedAt,
    command: typeof parsed.command === 'string' ? parsed.command : undefined,
    port: typeof parsed.port === 'number' ? parsed.port : undefined,
    authToken: typeof parsed.authToken === 'string' ? parsed.authToken : undefined,
    ...(parsed.contained === true ? { contained: true } : {}),
    ...(typeof parsed.home === 'string' ? { home: parsed.home } : {}),
    ...(typeof parsed.work === 'string' ? { work: parsed.work } : {}),
  };
}
