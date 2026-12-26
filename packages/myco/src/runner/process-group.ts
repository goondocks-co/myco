/**
 * A harness started as a process group of its own, and stopped as one.
 *
 * A harness starts helpers of its own — a background `git fetch`, a server, a shell — and a signal sent to the
 * harness alone leaves them running after it exits. So every harness a worker starts, for a run or for a listing,
 * leads a group of its own, and stopping it signals helpers that remain in that group: SIGTERM first, SIGKILL to
 * whatever is still in the group once `STOP_GRACE_MS` has passed, then the leader's `close` is waited for, bounded
 * by the same grace.
 * Windows has no group to signal, so a running leader is ended with everything it started; helpers that outlive a
 * leader that ended by itself are not reached.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, type ChildProcess, type SpawnOptions } from '@goondocks/myco-shared/child-process';
import { fileURLToPath } from 'node:url';
import { presenceOf } from '../utils/process-presence.js';
import { startable } from '../utils/startable.js';
import { endWindowsTree } from '../utils/windows-process-tree.js';
import { beginRunProcess, recordedAgents } from './run-directory.js';
import { groupExited, processBirth } from '../utils/process-birth.js';

/** How long a group is given to end on SIGTERM before what remains of it is killed. */
export const STOP_GRACE_MS = 2_000;
/** How long a runner that is stopping is given to end its agents itself: each has its grace, the kill, and the wait for its close. */
const RUNNER_STOP_MS = STOP_GRACE_MS * 3;
/** How often a stopping group is looked at. */
const STOP_POLL_MS = 50;

const GROUPS = process.platform !== 'win32';

/**
 * The codes a signal to a group answers where some process of it could not be signalled: ESRCH where none is left,
 * and EPERM, which macOS answers for a group holding an exited process not yet reaped, beside any it did signal.
 */
const NONE_LEFT: ReadonlySet<string | undefined> = new Set(['ESRCH', 'EPERM']);

/** Whether any process of the group `pid` leads is left; one exited and not yet reaped counts until it is. On Windows, whether `pid` is. */
export function groupAlive(pid: number): boolean {
  if (!GROUPS) return presenceOf(pid) !== 'absent';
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

function signalGroup(pid: number, signal: NodeJS.Signals, leader: (signal: NodeJS.Signals) => void = (sent) => { process.kill(pid, sent); }): void {
  try {
    if (GROUPS) process.kill(-pid, signal);
    else leader(signal);
  } catch (error) {
    if (!NONE_LEFT.has((error as NodeJS.ErrnoException).code)) throw error;
  }
}

/** When the leader closed its standard streams and exited, recorded from the moment it was spawned. */
const CLOSED = new WeakMap<ChildProcess, Promise<void>>();

/** Told of every group the work it watches starts, at the moment around the start when its number is not known yet. */
export interface StartWitness {
  /** `holds` is a descriptor the new process keeps open; `settled` is given its number, or none where nothing started. */
  starting(): { holds: number | undefined; settled(pid: number | undefined): void };
}
const witness = new AsyncLocalStorage<StartWitness>();
/** Do `work` with `by` told of every group it starts. */
export const witnessingStarts = <T>(by: StartWitness, work: () => Promise<T>): Promise<T> => witness.run(by, work);

/** These options with `held` open in the new process, past its standard streams. */
const holding = (options: SpawnOptions, held: number | undefined): SpawnOptions => held === undefined ? options
  : { ...options, stdio: [...(Array.isArray(options.stdio) ? options.stdio : Array.from({ length: 3 }, () => options.stdio as 'pipe' | undefined)), held] };

/** Start `command` as the leader of a process group of its own. */
export function spawnGroup(command: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  const program = startable(command, args, options.env);
  const child = spawn(program.command, program.args, { ...options, detached: GROUPS });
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
  /** Surface a failed ownership registration inside the consumer's disposal scope. */
  assertStarted(): void;
  /** Whether disposal interrupted an open stdout pipe. */
  pipesClosed(): boolean;
}

/** Own a harness's group until disposal, including helpers holding pipes after the leader exits. */
export function spawnOwnedGroup(command: string, args: readonly string[], options: SpawnOptions, signal: AbortSignal, runDirectory?: string): OwnedProcess {
  const cwd = options.cwd === undefined || typeof options.cwd === 'string' ? options.cwd : fileURLToPath(options.cwd);
  const allocation = runDirectory ?? cwd;
  const registration = allocation === undefined ? null : beginRunProcess(allocation);
  let child: ChildProcess;
  let start: ReturnType<StartWitness['starting']> | undefined;
  try {
    start = witness.getStore()?.starting();
    child = spawnGroup(command, args, holding(options, start?.holds));
  } catch (error) { start?.settled(undefined); registration?.cancelled(); throw error; }
  let disposal: Promise<void> | undefined;
  let pipesClosed = false;
  const dispose = (): Promise<void> => {
    disposal ??= stopGroup(child).finally(() => {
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
    start?.settled(child.pid);
    if (child.pid === undefined) registration?.cancelled();
    else registration?.started(child.pid);
  } catch (error) { failure = { error }; abort(); }
  return { child, exit, dispose, assertStarted: () => { if (failure !== undefined) throw failure.error; }, pipesClosed: () => pipesClosed };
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
  // An agent npm installed is a script that starts the real program: the script ended alone leaves the program at work.
  if (!GROUPS) await endTree(pid, gone);
  await signalUntil(gone, (signal) => { signalGroup(pid, signal, (sent) => { child.kill(sent); }); }, graceMs);
  await Promise.race([closed, pause(graceMs)]);
}

/** End the whole tree on Windows, asked twice: once its first process is gone, nothing names the rest. */
async function endTree(pid: number, gone: () => boolean): Promise<void> {
  if (!gone() && await endWindowsTree(pid) !== 'ended' && !gone()) await endWindowsTree(pid);
}

/** SIGTERM, then SIGKILL to what is left once `graceMs` has passed. */
async function signalUntil(gone: () => boolean, send: (signal: NodeJS.Signals) => void, graceMs: number): Promise<void> {
  if (gone()) return;
  send('SIGTERM');
  const deadline = performance.now() + graceMs;
  while (!gone() && performance.now() < deadline) await pause(STOP_POLL_MS);
  if (!gone()) send('SIGKILL');
}

/**
 * End the group `pid` leads where another process started it. `ours` is asked just before each signal, which is sent
 * only where it says the number still names the caller's own group.
 */
export async function endGroup(pid: number, ours: () => boolean): Promise<void> {
  if (!GROUPS) await endTree(pid, () => !groupAlive(pid) || !ours());
  await signalUntil(() => !groupAlive(pid), (signal) => { if (ours()) signalGroup(pid, signal); }, STOP_GRACE_MS);
}

/** An agent a runner started: the number of the process leading its group, and that process's birth where it could be read. */
export interface StartedAgent { pid: number; born: string | null }

/** Whether a recorded agent is gone, is proven to be the process its number names, or can't be told from another. */
export function standing({ pid, born }: StartedAgent): 'gone' | 'proven' | 'unproven' {
  if (groupExited(pid)) return 'gone';
  const now = presenceOf(pid) === 'absent' ? null : processBirth(pid);
  // A group keeps its number from being given out again, so another process under it says the whole group is gone.
  if (now !== null && born !== null) return now === born ? 'proven' : 'gone';
  return presenceOf(pid) === 'absent' && !groupAlive(pid) ? 'gone' : 'unproven';
}

/** Whether the group of an agent that was proven is still its own: its leader is that process, or has gone and left members that keep the number, which Windows, having no groups, never does. */
export const stillOurs = (agent: StartedAgent): boolean => standing(agent) === 'proven' || (process.platform !== 'win32' && presenceOf(agent.pid) === 'absent' && groupAlive(agent.pid));

/**
 * See the agents recorded under `root` gone once the runner process `runner` was stopped, or null where none ran. That
 * runner ends its own as it stops. One left behind is ended here, where it is proven to be that agent. Answers the
 * numbers of its own that stay. What an earlier runner recorded and can't be proven may be a number since given to
 * another process, and is left alone.
 */
export async function endLeftAgents(root: string, runner: number | null): Promise<number[]> {
  const left = () => recordedAgents(root).map((agent) => ({ agent, own: agent.runner === runner, now: standing(agent) })).filter(({ own, now }) => now === 'proven' || (own && now === 'unproven'));
  const until = async (gone: () => boolean, ms: number): Promise<void> => { for (const deadline = performance.now() + ms; !gone() && performance.now() < deadline;) await pause(STOP_POLL_MS); };
  await until(() => !left().some(({ own }) => own) || runner === null || presenceOf(runner) === 'absent', RUNNER_STOP_MS);
  await Promise.all(left().filter(({ now }) => now === 'proven').map(({ agent }) => endGroup(agent.pid, () => stillOurs(agent))));
  await until(() => left().length === 0, STOP_GRACE_MS);
  return left().map(({ agent }) => agent.pid);
}
