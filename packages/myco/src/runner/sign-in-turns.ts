/**
 * One user at a time for a login file its agent renews in place.
 *
 * Two processes that renew one login at once can end it for both, so every start of an agent on such a login (a job, a
 * test, a listing of models, a sign-in) runs on that file's turn, held from before the start until the agent is gone.
 * The turns live in one folder for the whole machine, so a second runner service takes turns with this one. The person's
 * own use of the agent takes no turn.
 *
 * A turn is a kernel lock, which ends with the runner, and a record beside it of the agents started on it, which does
 * not. An agent leads a process group of its own and outlives a runner that is killed, so whoever takes the turn next
 * settles the record first. The runner that would have reported an agent named there is gone, and nothing it still does
 * can be used, so it is ended rather than waited for. It is ended only where its number and its birth, in this boot of the
 * machine, are the ones recorded: a number alone may name another process by now. What can't be told apart is never
 * signalled: it is waited for, and the work that wanted the turn fails if it is still there after `LEFTOVER_WAIT_MS`.
 *
 * The record delays a login and never stops one for good. No job runs longer than `MAX_WORKER_RUN_SECONDS`, so what is
 * still in the way that long after the last start is set aside: the runner's log names it, and the login is used again. A
 * record that can't be read is set aside at once, and the agents it named are not known.
 *
 * An agent has no recorded number in the moment between its start and the record of it. On macOS and Linux it is started
 * holding a second lock, so the kernel says whether one started in that moment is still alive. On Windows an agent whose
 * runner was killed in that moment is not known to the next, a helper of a recorded agent that has ended is not looked
 * for, and a process whose birth this user may not read can't be told from the agent.
 */
import crypto from 'node:crypto';
import nodeFs from 'node:fs';
import os from 'node:os';
import { basename, dirname, join } from 'node:path';
import { MAX_WORKER_RUN_SECONDS } from '@goondocks/myco-shared/harness-health';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { LifecycleLock } from '../utils/lifecycle-lock.js';
import { bootIdentity, groupExited, processBirth } from '../utils/process-birth.js';
import { presenceOf } from '../utils/process-presence.js';
import { sleep } from '../utils/sleep.js';
import { endGroup, groupAlive, witnessingStarts, type StartWitness } from './process-group.js';

/** The folder of these turns inside the machine's worker locks, apart from the locks that name a serving worker. */
export const SIGN_IN_TURNS_DIRNAME = 'sign-ins';
/** How often a waiting start looks again. */
const TURN_POLL_MS = 100;
/** How long a start waits for a leftover agent to be gone. */
const LEFTOVER_WAIT_MS = 30_000;

/** Runs work on a turn, and ends the turn after it: every agent the work starts is recorded on it. */
export type OnTurn = <T>(work: () => Promise<T>) => Promise<T>;
/** Runs work that needs no turn. */
export const offTurn: OnTurn = (work) => work();
/** Wait for the turn on `loginFile`; null where `signal` aborts first. Fails with `LoginInUseError` where a leftover agent does not go. */
export type TakeTurn = (loginFile: string, signal: AbortSignal, onWait?: () => void) => Promise<OnTurn | null>;

/** The file as the filesystem holds it, by its folder: the login itself may not exist yet, and is replaced when renewed. */
function physical(loginFile: string): string {
  try { return join(nodeFs.realpathSync(dirname(loginFile)), basename(loginFile)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return loginFile;
    throw error;
  }
}

/** An agent an earlier runner started may still be using the login. */
export class LoginInUseError extends Error {}

/** An agent started on a turn: the number of the process leading its group, and that process's birth where it could be read. */
interface StartedAgent { pid: number; born: string | null }
interface TurnState {
  boot: string;
  /** The machine's uptime in seconds at the latest start. */
  at: number;
  /** One was being started, and is not among `agents` yet. */
  starting: boolean;
  agents: StartedAgent[];
}
/** What an earlier holder left: its agents that are still here, and whether one that has no number is among them. */
interface Leftovers { agents: { agent: StartedAgent; proven: boolean }[]; unnamed: boolean }

/** The first number a process this runner starts can have: a signal to a lower one reaches others. */
const LOWEST_AGENT_PID = 2;

function isTurnState(value: unknown): value is TurnState {
  const { boot, at, starting, agents } = Object(value) as Partial<TurnState>;
  return typeof boot === 'string' && Number.isFinite(at) && typeof starting === 'boolean' && Array.isArray(agents) && agents.every((agent: unknown) => {
    const { pid, born } = Object(agent) as Partial<StartedAgent>;
    return Number.isSafeInteger(pid) && pid! >= LOWEST_AGENT_PID && (born === null || typeof born === 'string');
  });
}

/** Whether a recorded agent is gone, is proven to be the process its number names, or can't be told from another. */
function standing({ pid, born }: StartedAgent): 'gone' | 'proven' | 'unproven' {
  if (groupExited(pid)) return 'gone';
  const now = presenceOf(pid) === 'absent' ? null : processBirth(pid);
  // A group keeps its number from being given out again, so another process under it says the whole group is gone.
  if (now !== null && born !== null) return now === born ? 'proven' : 'gone';
  return presenceOf(pid) === 'absent' && !groupAlive(pid) ? 'gone' : 'unproven';
}

/** Whether the group of an agent that was proven is still its own: its leader is that process, or has gone and left members that keep the number, which Windows, having no groups, never does. */
const stillOurs = (agent: StartedAgent): boolean => standing(agent) === 'proven' || (process.platform !== 'win32' && presenceOf(agent.pid) === 'absent' && groupAlive(agent.pid));

/** The agents started on one turn, kept on disk by whoever holds it. */
class TurnRecord implements StartWitness {
  private readonly startLock: string;
  private state: TurnState = { boot: bootIdentity(), at: 0, starting: false, agents: [] };
  private over = false;

  constructor(private readonly path: string, private readonly log: (line: string) => void) {
    this.startLock = `${path}.start`;
    let found: unknown;
    try { found = JSON.parse(nodeFs.readFileSync(path, 'utf8')); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    }
    if (!isTurnState(found)) this.setAside('the record of the agents started on it is damaged');
    // No process outlives the boot it was started in. Where a boot has no name, an uptime that went back tells of another.
    else if (found.boot === this.state.boot && (found.boot !== '' || found.at <= os.uptime())) this.state = found;
  }

  starting(): ReturnType<StartWitness['starting']> {
    // The record belongs to the next holder once this turn has ended.
    if (this.over) return { holds: undefined, settled: () => {} };
    const attempt = LifecycleLock.acquire(this.startLock, { command: 'myco runner agent start' });
    if (!attempt.acquired) throw new Error('an agent on this login is still being started');
    try { this.write({ ...this.state, at: os.uptime(), starting: true }); } catch (error) { attempt.lock.release(); throw error; }
    return {
      holds: attempt.lock.fd,
      settled: (pid) => {
        try { this.write({ ...this.state, starting: false, agents: pid === undefined ? this.state.agents : [...this.state.agents, { pid, born: processBirth(pid) }] }); } finally { attempt.lock.release(); }
      },
    };
  }

  /** Forget the agents that are gone, and answer what is left, or null where nothing is. */
  left(): Leftovers | null {
    const agents = this.state.agents.map((agent) => ({ agent, now: standing(agent) })).filter(({ now }) => now !== 'gone');
    const unnamed = this.state.starting && this.startHeld();
    if (unnamed !== this.state.starting || agents.length !== this.state.agents.length) this.write({ ...this.state, starting: unnamed, agents: agents.map(({ agent }) => agent) });
    return agents.length === 0 && !unnamed ? null : { agents: agents.map(({ agent, now }) => ({ agent, proven: now === 'proven' })), unnamed };
  }

  /** Whether the last start here is longer ago than any job may run. */
  outlasted(): boolean { return os.uptime() - this.state.at > MAX_WORKER_RUN_SECONDS; }

  /** Let the login be used whatever is left of an earlier holder, saying why. An agent left holding the start lock keeps only the file it was started with. */
  setAside(why: string): void {
    this.log(`a sign-in is used again though ${why}`);
    this.state = { ...this.state, starting: false, agents: [] };
    for (const file of [this.path, this.startLock]) try { nodeFs.rmSync(file, { force: true, recursive: true }); } catch (error) { this.log(`${file} could not be removed: ${String(error)}`); }
  }

  /** Leave the record to the next holder, naming only agents that are still here. The work is over, so nothing here fails it. */
  end(): void {
    this.over = true;
    try { this.left(); } catch (error) { this.log(`the record of a sign-in's agents could not be written: ${String(error)}`); }
  }

  private startHeld(): boolean {
    const attempt = LifecycleLock.acquire(this.startLock);
    if (attempt.acquired) attempt.lock.release();
    return !attempt.acquired;
  }

  /** Memory follows the disk: a write that fails leaves both as they were. */
  private write(state: TurnState): void {
    if (state.starting || state.agents.length > 0) atomicWriteFileSync(this.path, JSON.stringify(state), { mode: 0o600 });
    else nodeFs.rmSync(this.path, { force: true });
    this.state = state;
  }
}

/** See every agent an earlier holder left gone, ending those proven to be Myco's, or set aside. False where `signal` aborts first. */
async function settle(record: TurnRecord, signal: AbortSignal, onWait: () => void, log: (line: string) => void): Promise<boolean> {
  for (const deadline = performance.now() + LEFTOVER_WAIT_MS; ;) {
    const found = record.left();
    if (found === null) return true;
    onWait();
    if (signal.aborted) return false;
    await Promise.all(found.agents.filter(({ proven }) => proven).map(({ agent }) => endGroup(agent.pid, () => stillOurs(agent))));
    const left = record.left();
    if (left === null) return true;
    const why = `an agent an earlier runner started may still be using it (${left.unnamed ? 'its number is not known' : `process group ${left.agents.map(({ agent }) => agent.pid).join(', ')}`})`;
    if (record.outlasted()) { record.setAside(why); return true; }
    if (performance.now() > deadline) {
      log(`a sign-in can't be used yet: ${why}; end it to use the sign-in sooner`);
      throw new LoginInUseError(why);
    }
    await sleep(TURN_POLL_MS);
  }
}

/** `log` is the runner's own: it is told of each agent that delays a login, and of each set aside. */
export function signInTurns(lockDir: string, log: (line: string) => void): TakeTurn {
  return async (loginFile, signal, onWait) => {
    nodeFs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    const turn = join(lockDir, crypto.createHash('sha256').update(physical(loginFile)).digest('hex'));
    let waited = false;
    const waiting = (): void => { if (!waited) onWait?.(); waited = true; };
    while (!signal.aborted) {
      const attempt = LifecycleLock.acquire(`${turn}.lock`, { command: 'myco runner sign-in' });
      if (!attempt.acquired) {
        waiting();
        await sleep(TURN_POLL_MS);
        continue;
      }
      const { lock } = attempt;
      let settled = false;
      try {
        const record = new TurnRecord(`${turn}.agents`, log);
        settled = await settle(record, signal, waiting, log);
        if (!settled) return null;
        return async (work) => {
          try { return await witnessingStarts(record, work); } finally { try { record.end(); } finally { lock.release(); } }
        };
      } finally { if (!settled) lock.release(); }
    }
    return null;
  };
}
