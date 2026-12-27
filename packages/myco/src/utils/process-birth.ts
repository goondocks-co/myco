/**
 * Which process a number names. The system gives a number out again once its process has ended, so a process met before
 * is known by its number and its birth together, within one boot of the machine.
 */
import nodeFs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import { spawnSync } from '@goondocks/myco-shared/child-process';

const PROBE_TIMEOUT_MS = 5_000;
/** Where the state, the process group and `starttime` stand in `/proc/<pid>/stat`, counted from the field after the program's name. */
const LINUX_STATE_FIELD = 0;
const LINUX_GROUP_FIELD = 2;
const LINUX_START_FIELD = 19;
/** The states of a process that has exited: not yet reaped, and dead. */
const LINUX_EXITED: ReadonlySet<string | undefined> = new Set(['Z', 'X']);
/** `CTL_KERN`, `KERN_PROC`, `KERN_PROC_PID`: the kernel's own entry for one process, whichever user it runs as. */
const KERN_PROC_PID = [1, 14, 1] as const;
/** Room for that entry, `struct kinfo_proc`. It opens with the start: eight bytes of seconds, then four of microseconds. */
const KINFO_PROC_BYTES = 1_024;
const KINFO_MICROSECONDS_AT = 8;
/** Room for `kern.bootsessionuuid` and the byte that ends it. */
const BOOT_ID_BYTES = 64;

/** When the process `pid` names now started, to the second at least; null where none is running or it can't be told. */
export function processStartedAt(pid: number): number | null {
  if (pid === process.pid) return Date.now() - process.uptime() * 1_000;
  const probe = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('o')`], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS })
    : spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, env: { ...process.env, LC_ALL: 'C' } });
  const value = Date.parse(probe.stdout?.trim() ?? '');
  return probe.status === 0 && Number.isFinite(value) ? value : null;
}

/** The two answers macOS gives about a process and a boot, read from the kernel without starting a program. Loaded when first asked: the agents' drivers import this module, and also run where there is no Bun. */
function loadDarwin() {
  const { dlopen, FFIType, ptr } = createRequire(import.meta.url)('bun:ffi') as typeof import('bun:ffi');
  const { symbols } = dlopen('libSystem.dylib', {
    sysctl: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
    sysctlbyname: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
  });
  return { ...symbols, ptr };
}
let darwin: ReturnType<typeof loadDarwin> | undefined;
/** The kernel's answer to `ask`, or null where it can't be asked. */
const fromDarwin = (ask: (kernel: ReturnType<typeof loadDarwin>) => number): number | null => {
  try { return ask(darwin ??= loadDarwin()); } catch { return null; }
};

// Each buffer is held in a local across its call: `ptr` answers a plain address.
function darwinBirth(pid: number): string | null {
  const name = new Int32Array([...KERN_PROC_PID, pid]), entry = new Uint8Array(KINFO_PROC_BYTES), length = new BigUint64Array([BigInt(KINFO_PROC_BYTES)]);
  // No process is an empty entry.
  if (fromDarwin(({ sysctl, ptr }) => sysctl(ptr(name), name.length, ptr(entry), ptr(length), 0n, 0n)) !== 0 || length[0] === 0n) return null;
  const view = new DataView(entry.buffer);
  return `${view.getBigInt64(0, true)}.${view.getInt32(KINFO_MICROSECONDS_AT, true)}`;
}

function darwinBoot(): string {
  const name = Buffer.from('kern.bootsessionuuid\0'), value = Buffer.alloc(BOOT_ID_BYTES), length = new BigUint64Array([BigInt(BOOT_ID_BYTES)]);
  return fromDarwin(({ sysctlbyname, ptr }) => sysctlbyname(ptr(name), ptr(value), ptr(length), 0n, 0n)) !== 0 ? '' : value.toString('utf8', 0, value.indexOf(0));
}

/** The codes Linux answers for a process that is not there, or that is another user's and may not be looked at: this user's own always may. */
const NOT_OURS: ReadonlySet<string | undefined> = new Set(['ENOENT', 'ESRCH', 'EACCES', 'EPERM']);

/** What Linux says of a process, from the field after its program's name; null where none of this user's is running. */
function linuxStat(pid: number | string): string[] | null {
  try {
    const stat = nodeFs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  } catch (error) {
    if (NOT_OURS.has((error as NodeJS.ErrnoException).code)) return null;
    throw error;
  }
}

/** The birth of the process `pid` names now, the same each time it is asked within one boot; null where none is running or it can't be told. */
export function processBirth(pid: number): string | null {
  if (process.platform === 'linux') return linuxStat(pid)?.[LINUX_START_FIELD] ?? null;
  if (process.platform === 'darwin') return darwinBirth(pid);
  return processStartedAt(pid)?.toString() ?? null;
}

/**
 * Whether Linux lists processes of the group `pid` led and every one has exited. One stays listed until its parent reaps
 * it, which the first process of a container may never do. False where none is seen, and on other systems, whose own first
 * process reaps.
 */
export function groupExited(pid: number): boolean {
  if (process.platform !== 'linux') return false;
  const members = nodeFs.readdirSync('/proc').filter((name) => /^\d+$/.test(name)).map(linuxStat).filter((stat) => stat?.[LINUX_GROUP_FIELD] === String(pid));
  return members.length > 0 && members.every((stat) => LINUX_EXITED.has(stat![LINUX_STATE_FIELD]));
}

function linuxBoot(): string {
  try { return nodeFs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { return ''; }
}

let boot: string | undefined;
/** This boot of the machine; empty where it can't be told, and on Windows, where a birth is an instant and needs none. */
export function bootIdentity(): string {
  return boot ??= process.platform === 'linux' ? linuxBoot() : process.platform === 'darwin' ? darwinBoot() : '';
}

/** A moment of one boot of the machine. */
export interface BootMoment { boot: string; at: number }
export const bootMoment = (): BootMoment => ({ boot: bootIdentity(), at: os.uptime() });

/** Whether a record made in the boot `boot`, `at` seconds into it, is of this one. No process outlives its boot. Where a boot has no name, an uptime that went back tells of another. */
export const ofThisBoot = ({ boot, at }: BootMoment): boolean => boot === bootIdentity() && (boot !== '' || at <= os.uptime());
