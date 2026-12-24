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
 * An agent has no recorded number in the moment between its start and the record of it. On macOS and Linux it is started
 * holding a second lock, so the kernel says whether one started in that moment is still alive. On Windows an agent whose
 * runner was killed in that moment is not known to the next, a helper of a recorded agent that has ended is not looked
 * for, and a process whose birth this user may not read can't be told from the agent.
 */
import crypto from 'node:crypto';
import nodeFs from 'node:fs';
import { basename, dirname, join } from 'node:path';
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
/** Wait for the turn on `loginFile`; null where `signal` aborts first. Fails where a leftover agent does not go. */
export type TakeTurn = (loginFile: string, signal: AbortSignal, onWait?: () => void) => Promise<OnTurn | null>;

/** The file as the filesystem holds it, by its folder: the login itself may not exist yet, and is replaced when renewed. */
function physical(loginFile: string): string {
  try { return join(nodeFs.realpathSync(dirname(loginFile)), basename(loginFile)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return loginFile;
    throw error;
  }
}

/** An agent started on a turn: the number of the process leading its group, and that process's birth where it could be read. */
interface StartedAgent { pid: number; born: string | null }
interface TurnState { boot: string; /** One was being started, and is not among `agents` yet. */ starting: boolean; agents: StartedAgent[] }

/** Whether a recorded agent is gone, is proven to be the process its number names, or can't be told from another. */
function standing({ pid, born }: StartedAgent): 'gone' | 'proven' | 'unproven' {
  if (groupExited(pid)) return 'gone';
  const now = presenceOf(pid) === 'absent' ? null : processBirth(pid);
  // A group keeps its number from being given out again, so another process under it says the whole group is gone.
  if (now !== null && born !== null) return now === born ? 'proven' : 'gone';
  return presenceOf(pid) === 'absent' && !groupAlive(pid) ? 'gone' : 'unproven';
}

/** The agents started on one turn, kept on disk by whoever holds it. */
class TurnRecord implements StartWitness {
  private readonly startLock: string;
  private state: TurnState;
  private over = false;

  constructor(private readonly path: string) {
    this.startLock = `${path}.start`;
    const none: TurnState = { boot: bootIdentity(), starting: false, agents: [] };
    try { this.state = JSON.parse(nodeFs.readFileSync(path, 'utf8')) as TurnState; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`the record of agents on this login can't be read: ${path}`, { cause: error });
      this.state = none;
    }
    // No process outlives the boot it was started in.
    if (this.state.boot !== none.boot) this.state = none;
  }

  starting(): ReturnType<StartWitness['starting']> {
    // The record belongs to the next holder once this turn has ended.
    if (this.over) return { holds: undefined, settled: () => {} };
    const attempt = LifecycleLock.acquire(this.startLock, { command: 'myco runner agent start' });
    if (!attempt.acquired) throw new Error('an agent on this login is still being started');
    this.write({ ...this.state, starting: true });
    return {
      holds: attempt.lock.fd,
      settled: (pid) => {
        try { this.write({ ...this.state, starting: false, agents: pid === undefined ? this.state.agents : [...this.state.agents, { pid, born: processBirth(pid) }] }); } finally { attempt.lock.release(); }
      },
    };
  }

  /** Forget the agents that are gone, and answer those that are not, with whether one that has no number yet is among them. */
  left(): { agents: { agent: StartedAgent; proven: boolean }[]; unnamed: boolean } {
    const agents = this.state.agents.map((agent) => ({ agent, now: standing(agent) })).filter(({ now }) => now !== 'gone');
    const unnamed = this.state.starting && this.startHeld();
    this.write({ ...this.state, starting: unnamed, agents: agents.map(({ agent }) => agent) });
    return { agents: agents.map(({ agent, now }) => ({ agent, proven: now === 'proven' })), unnamed };
  }

  /** Leave the record to the next holder, naming only agents that are still here. */
  end(): void {
    this.over = true;
    this.left();
  }

  private startHeld(): boolean {
    const attempt = LifecycleLock.acquire(this.startLock);
    if (attempt.acquired) attempt.lock.release();
    return !attempt.acquired;
  }

  private write(state: TurnState): void {
    this.state = state;
    if (state.starting || state.agents.length > 0) atomicWriteFileSync(this.path, JSON.stringify(state), { mode: 0o600 });
    else nodeFs.rmSync(this.path, { force: true });
  }
}

/** See every agent an earlier holder left gone, ending those proven to be Myco's. False where `signal` aborts first. */
async function settle(record: TurnRecord, signal: AbortSignal, onWait: () => void): Promise<boolean> {
  for (const deadline = performance.now() + LEFTOVER_WAIT_MS; ;) {
    const { agents, unnamed } = record.left();
    if (agents.length === 0 && !unnamed) return true;
    onWait();
    if (signal.aborted) return false;
    if (performance.now() > deadline) throw new Error(`an agent an earlier runner started may still be using this login (${unnamed ? 'its number is not known' : `process group ${agents.map(({ agent }) => agent.pid).join(', ')}`}); end it, then try again`);
    await Promise.all(agents.filter(({ proven }) => proven).map(({ agent }) => endGroup(agent.pid, () => standing(agent) !== 'gone')));
    await sleep(TURN_POLL_MS);
  }
}

export function signInTurns(lockDir: string): TakeTurn {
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
        const record = new TurnRecord(`${turn}.agents`);
        settled = await settle(record, signal, waiting);
        if (!settled) return null;
        return async (work) => {
          try { return await witnessingStarts(record, work); } finally { try { record.end(); } finally { lock.release(); } }
        };
      } finally { if (!settled) lock.release(); }
    }
    return null;
  };
}
