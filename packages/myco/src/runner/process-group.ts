/**
 * A harness started as a process group of its own, and stopped as one.
 *
 * A harness starts helpers of its own — a background `git fetch`, a server, a shell — and a signal sent to the
 * harness alone leaves them running after it exits. So every harness a worker starts, for a run or for a listing,
 * leads a group of its own, and stopping it signals helpers that remain in that group: SIGTERM first, SIGKILL to
 * whatever is still in the group once `STOP_GRACE_MS` has passed, then the leader's `close` is waited for, bounded
 * by the same grace.
 * Windows signals only the harness leader; descendant termination is not guaranteed.
 *
 * A harness that starts helpers in groups of their own is out of reach of its group's signals. Where its driver says it
 * does, each group led by a child of the harness is recorded while the harness is alive to be named as its parent, with
 * the moment it started, and killed once the harness is stopped. A process is never known by its name.
 */
import { execFile, spawn, type ChildProcess, type SpawnOptions } from '@goondocks/myco-shared/child-process';
import { fileURLToPath } from 'node:url';
import { beginRunProcess } from './run-directory.js';

/** How long a group is given to end on SIGTERM before what remains of it is killed. */
export const STOP_GRACE_MS = 2_000;
/** How often a stopping group is looked at. */
const STOP_POLL_MS = 50;

const GROUPS = process.platform !== 'win32';

/**
 * The codes a signal to a group answers where some process of it could not be signalled: ESRCH where none is left,
 * and EPERM, which macOS answers for a group holding an exited process not yet reaped, beside any it did signal.
 */
const NONE_LEFT: ReadonlySet<string | undefined> = new Set(['ESRCH', 'EPERM']);

/** Whether any process of the group `pid` leads is left; one exited and not yet reaped counts until it is. */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw error;
  }
}

/** A process as the system lists it. */
interface ListedProcess { pid: number; parent: number; group: number; startedAt: number }
/** How far apart two readings of one process's start may lie. */
const START_PRECISION_MS = 2_000;
/** How long the system may take to list its processes. */
const LISTING_TIMEOUT_MS = 2_000;

/** Every process on the machine. */
function listProcesses(): Promise<ListedProcess[]> {
  return new Promise((resolve, reject) => {
    execFile('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'lstart='], { encoding: 'utf8', timeout: LISTING_TIMEOUT_MS, env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' } }, (error, stdout) => {
      if (error !== null) { reject(error); return; }
      resolve([...stdout.matchAll(/^ *(\d+) +(\d+) +(\d+) +(.+?) *$/gm)].map(([, pid, parent, group, started]) =>
        ({ pid: Number(pid), parent: Number(parent), group: Number(group), startedAt: Date.parse(`${started} UTC`) })));
    });
  });
}

/** The groups a harness's children lead, kept from the moment they are seen until they are stopped. */
class DetachedGroups {
  private readonly known = new Map<number, ListedProcess>();
  constructor(private readonly leader: ChildProcess, private readonly runDirectory: string | undefined) {}

  /** Add each group a living child of the harness leads, to the run directory's owners too. */
  async record(): Promise<void> {
    for (const found of await listProcesses()) {
      if (found.parent !== this.leader.pid || found.group !== found.pid || this.known.has(found.pid)) continue;
      this.known.set(found.pid, found);
      if (this.runDirectory !== undefined) beginRunProcess(this.runDirectory)?.started(found.pid);
    }
  }

  /** Stop each group whose recorded leader is still the process that was recorded. */
  async stop(): Promise<void> {
    if (this.known.size === 0) return;
    const now = new Map((await listProcesses()).map((listed) => [listed.pid, listed]));
    await Promise.all([...this.known.values()].map(async ({ pid, startedAt }) => {
      const found = now.get(pid);
      if (found?.group === pid && Math.abs(found.startedAt - startedAt) <= START_PRECISION_MS) await killGroup(pid);
    }));
  }
}

/** End a group that serves a harness already stopped, at once since nothing is left for it to finish, and wait for it to go. */
async function killGroup(pid: number): Promise<void> {
  try { process.kill(-pid, 'SIGKILL'); } catch (error) {
    if (!NONE_LEFT.has((error as NodeJS.ErrnoException).code)) throw error;
  }
  const deadline = Date.now() + STOP_GRACE_MS;
  while (groupAlive(pid) && Date.now() < deadline) await pause(STOP_POLL_MS);
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (GROUPS) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch (error) {
    if (!NONE_LEFT.has((error as NodeJS.ErrnoException).code)) throw error;
  }
}

/** When the leader closed its standard streams and exited, recorded from the moment it was spawned. */
const CLOSED = new WeakMap<ChildProcess, Promise<void>>();

/** Start `command` as the leader of a process group of its own. */
export function spawnGroup(command: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  const child = spawn(command, [...args], { ...options, detached: GROUPS });
  CLOSED.set(child, new Promise((resolve) => {
    child.once('close', () => resolve());
    child.once('error', () => resolve());
  }));
  return child;
}

export interface OwnedProcess {
  child: ChildProcess;
  /** The leader's status after its group and streams have been disposed. */
  exit: Promise<number>;
  /** Stop the group once and await its bounded disposal. */
  dispose(): Promise<void>;
  /** Record the groups the harness's children lead by now, where it detaches any. */
  recordDetached(): Promise<void>;
  /** Surface a failed ownership registration inside the consumer's disposal scope. */
  assertStarted(): void;
  /** Whether disposal interrupted an open stdout pipe. */
  pipesClosed(): boolean;
}

/** Own a harness's group until disposal, including helpers holding pipes after the leader exits. */
export function spawnOwnedGroup(command: string, args: readonly string[], options: SpawnOptions, signal: AbortSignal, runDirectory?: string, detaches = false): OwnedProcess {
  const cwd = options.cwd === undefined || typeof options.cwd === 'string' ? options.cwd : fileURLToPath(options.cwd);
  const allocation = runDirectory ?? cwd;
  const registration = allocation === undefined ? null : beginRunProcess(allocation);
  let child: ChildProcess;
  try { child = spawnGroup(command, args, options); } catch (error) { registration?.cancelled(); throw error; }
  const detached = detaches && GROUPS ? new DetachedGroups(child, runDirectory) : null;
  /** One step on the detached groups; a failed one is told and never keeps the harness's own group from being stopped. */
  const onDetached = async (step: 'record' | 'stop'): Promise<void> => {
    try { await detached?.[step](); } catch (error) {
      process.stderr.write(`[myco] runner: could not ${step} the processes ${command} detached: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  };
  let disposal: Promise<void> | undefined;
  let pipesClosed = false;
  const stop = async (): Promise<void> => {
    if (detached !== null && child.exitCode === null && child.signalCode === null) await onDetached('record');
    try { await stopGroup(child); } finally { await onDetached('stop'); }
  };
  const dispose = (): Promise<void> => {
    disposal ??= stop().finally(() => {
      pipesClosed = child.stdout !== null && !child.stdout.destroyed;
      for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe?.destroy();
      signal.removeEventListener('abort', abort);
    });
    return disposal;
  };
  let resolveExit: (code: number) => void;
  let rejectExit: (error: unknown) => void;
  const exit = new Promise<number>((resolve, reject) => { resolveExit = resolve; rejectExit = reject; });
  const finish = (code: number): void => { void dispose().then(() => { resolveExit(code); }, rejectExit); };
  const abort = (): void => { void dispose().catch(rejectExit); };
  child.once('exit', (code) => { finish(code ?? -1); });
  child.once('error', () => { finish(-1); });
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  let failure: { error: unknown } | undefined;
  try {
    if (child.pid === undefined) registration?.cancelled();
    else registration?.started(child.pid);
  } catch (error) { failure = { error }; abort(); }
  return { child, exit, dispose, recordDetached: () => onDetached('record'), assertStarted: () => { if (failure !== undefined) throw failure.error; }, pipesClosed: () => pipesClosed };
}

/** A wait of `ms`, the one timer a stop holds. */
const pause = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Stop every process of the group `child` leads, its own helpers included, whether or not the leader has already
 * exited, and answer once the group is gone and the leader has closed, or the grace after SIGKILL has passed.
 */
export async function stopGroup(child: ChildProcess, graceMs: number = STOP_GRACE_MS): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  const closed = CLOSED.get(child) ?? Promise.resolve();
  const gone = (): boolean => (GROUPS ? !groupAlive(pid) : child.exitCode !== null || child.signalCode !== null);
  if (!gone()) {
    signalGroup(child, 'SIGTERM');
    const deadline = Date.now() + graceMs;
    while (!gone() && Date.now() < deadline) await pause(STOP_POLL_MS);
    if (!gone()) signalGroup(child, 'SIGKILL');
  }
  await Promise.race([closed, pause(graceMs)]);
}
