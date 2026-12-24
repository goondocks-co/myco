/** Work a runner takes on a later entry of its list because the first can't, told from the runs really taken. */
import { holdSentence } from '@goondocks/myco-shared/run-holds';
import { parseRunFallback } from '@goondocks/myco-shared/runner-fleet';
import { runnerAttempts } from '../db/runners/recent-runs.js';
import type { RelationalStore } from './adapters.js';
import type { ListEntry } from './agent-list.js';
import { runnerPlace } from './agent-standing.js';
import type { WorkerFleetRow } from './worker-contacts.js';

/** How many of a runner's newest attempts are read to find a move. */
const MOVE_ATTEMPTS = 20;
/** A move that needs nobody: the first agent is not on that runner at all. */
const NOT_INSTALLED = 'agent_missing:';

export interface RunnerMove {
  task: string; from: ListEntry; to: ListEntry; reason: string; words: string;
  /** When the later entry began taking this work there; null where its runs go back further than the attempts read. */
  since: number | null;
  runs: number;
}

/** Each kind of work that goes to a later entry on this runner now and has been run there, newest attempts first. */
export async function runnerMoves(db: RelationalStore, row: WorkerFleetRow): Promise<RunnerMove[]> {
  const moves = (row.work ?? []).flatMap(({ task, selected, passed }) => {
    const first = passed.find(candidate => candidate.entry !== null);
    return selected === null || first?.entry == null || first.reason.startsWith(NOT_INSTALLED) ? [] : [{ task, from: first.entry, to: selected.entry, reason: first.reason }];
  });
  if (moves.length === 0) return [];
  const attempts = await runnerAttempts(db, { kind: 'unrestricted' }, row.runner!.id, MOVE_ATTEMPTS);
  const took = (attempt: typeof attempts[number], to: ListEntry) => attempt.entry_id === to.id && parseRunFallback(attempt.runner_fallback_reason).movedFrom !== undefined;
  return moves.flatMap(move => {
    const ofTask = attempts.filter(attempt => attempt.task === move.task);
    const end = ofTask.findIndex(attempt => !took(attempt, move.to));
    const runs = end < 0 ? ofTask.length : end;
    if (runs === 0) return [];
    // A page read that holds nothing but moved work says the move is older than it.
    const older = end < 0 && attempts.length === MOVE_ATTEMPTS && attempts.every(attempt => took(attempt, move.to));
    return [{ ...move, words: holdSentence(move.reason, runnerPlace(row)) ?? '', runs, since: older ? null : ofTask[runs - 1]!.claimed_at }];
  });
}
