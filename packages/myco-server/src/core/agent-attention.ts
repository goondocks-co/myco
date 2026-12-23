/**
 * Needs you, for work that needs an agent, from each runner's standing (`agent-standing.ts`):
 *
 * - automatic work of a kind has waited `AGENT_WAIT_MS` while at least one enabled runner is in contact and none of
 *   those runners can run it: which runners, each agent tried there and why;
 * - on a runner, a kind of work has gone to a later agent for `AGENT_WAIT_MS` because the first could not run, and the
 *   first still cannot: what took over, from what, why, since when and who pays now.
 *
 * Kinds of work are judged one by one, so one that waits never hides one that moved, and one recovering clears only
 * its own item. A runner that is out of contact, paused, updating or settling is not counted.
 */
import { AGENT_WORK_TASKS, type AgentWorkStanding, type PassedAgent } from '@goondocks/myco-shared/agent-work';
import { holdAgent } from '@goondocks/myco-shared/run-holds';
import { parseRunFallback, type RunnerSignInSource } from '@goondocks/myco-shared/runner-fleet';
import { isStoredKeyFailure } from '@goondocks/myco-shared/run-diagnostic';
import type { ServerEnv } from './adapters.js';
import { readWorkerFleet, type WorkerFleetRow } from './worker-contacts.js';
import { applyFleetStanding, fleetSelectionContext } from '../db/runs/fleet.js';
import { queuedTaskWaits } from '../db/runs/unclaimed.js';
import { todayProjects } from '../db/runs/now.js';
import { readPulledWaiting } from '../read/pulled-waiting.js';
import { runnerAttempts } from '../db/runners/recent-runs.js';

/** How long work may wait, or stay moved to a later agent, before it needs someone. */
export const AGENT_WAIT_MS = 30 * 60_000;
/** How many of a runner's newest attempts are read to find a move between agents. */
const MOVE_ATTEMPTS = 20;
/** A reason that a move between agents does not need anyone for: the first agent is not on that runner at all. */
const NOT_INSTALLED = 'agent_missing:';

export interface AgentWorkStoppedItem {
  kind: 'agent_work_stopped'; tone: 'bad';
  tasks: string[]; runs: number; since: number;
  runners: Array<{ id: string; name: string; passed: PassedAgent[] }>;
}
export interface AgentTookOverItem {
  kind: 'agent_took_over'; tone: 'warn';
  runnerId: string; runnerName: string; from: string; to: string; reason: string; words: string;
  /** When the later agent began taking this work there; null where its runs go back further than the attempts read. */
  since: number | null; runs: number; tasks: string[]; payer: RunnerSignInSource | null;
}

/** Runners that count: enabled, able to take work by their registration, in contact, and not held by a pause, an update or a wake. */
function counted(row: WorkerFleetRow): boolean {
  const code = row.runnerDetails?.readiness.code;
  return row.runner?.state === 'enabled' && row.eligible && row.recent && row.runnerDetails?.agentWork !== undefined
    && (row.runnerDetails.readiness.state === 'ready' || code === 'agent_unavailable' || code === 'not_signed_in' || code === 'credential_unavailable' || isStoredKeyFailure(code));
}

/** The oldest automatic work of each kind that has waited since before `cutoff`: queued runs and work waiting for its first run. */
async function waitingWork(env: ServerEnv, now: number, cutoff: number): Promise<Map<string, { runs: number; since: number }>> {
  const waits = new Map<string, { runs: number; since: number }>();
  for (const wait of await queuedTaskWaits(env.db, AGENT_WORK_TASKS, cutoff)) waits.set(wait.task, { runs: wait.runs, since: wait.since });
  const projects = (await todayProjects(env.db, { kind: 'unrestricted' })).read;
  for (const pulled of await readPulledWaiting(env, { projects, now, cutoff })) {
    if (!AGENT_WORK_TASKS.includes(pulled.task)) continue;
    const known = waits.get(pulled.task);
    waits.set(pulled.task, { runs: known?.runs ?? 0, since: Math.min(known?.since ?? pulled.since, pulled.since) });
  }
  return waits;
}

/** Kinds of waiting work no counted runner can run, joined where every runner gives the same reasons. */
function stoppedItems(runners: readonly WorkerFleetRow[], waits: ReadonlyMap<string, { runs: number; since: number }>): AgentWorkStoppedItem[] {
  if (runners.length === 0) return [];
  const items = new Map<string, AgentWorkStoppedItem>();
  for (const [task, wait] of waits) {
    const standings = runners.map(row => ({ row, standing: row.runnerDetails!.agentWork!.find(entry => entry.task === task) }));
    if (standings.some(({ standing }) => standing?.next != null)) continue;
    const explained = standings.map(({ row, standing }) => ({ id: row.runner!.id, name: row.runner!.name, passed: standing?.passed ?? [] }));
    const key = JSON.stringify(explained.map(runner => [runner.id, runner.passed.map(candidate => candidate.reason)]));
    const known = items.get(key);
    if (known === undefined) items.set(key, { kind: 'agent_work_stopped', tone: 'bad', tasks: [task], runs: wait.runs, since: wait.since, runners: explained });
    else { known.tasks.push(task); known.runs += wait.runs; known.since = Math.min(known.since, wait.since); }
  }
  return [...items.values()];
}

/** The kinds of work a runner's standing moves now from the agent chosen first, with that agent; none where the first is not installed there. */
function movedNow(row: WorkerFleetRow): Array<{ task: string; to: string; from: string; reason: string; standing: AgentWorkStanding }> {
  return (row.runnerDetails?.agentWork ?? []).flatMap(standing => {
    const from = standing.moved === undefined ? null : holdAgent(standing.moved);
    return standing.next === null || standing.moved === undefined || from === null || standing.moved.startsWith(NOT_INSTALLED) ? []
      : [{ task: standing.task, to: standing.next, from, reason: standing.moved, standing }];
  });
}

/**
 * Kinds of work a runner moves now from the agent chosen first, and has run on the later agent for `AGENT_WAIT_MS`,
 * joined where the move is the same. The current standing names who does the work and who pays; the runner's newest
 * attempts say since when. A page read that holds nothing but attempts moved from that agent is a take-over whose start
 * is not known; one that also holds other work says nothing about how long.
 */
async function tookOverItems(env: ServerEnv, runners: readonly WorkerFleetRow[], now: number): Promise<AgentTookOverItem[]> {
  const items: AgentTookOverItem[] = [];
  for (const row of runners) {
    const moves = movedNow(row);
    if (moves.length === 0) continue;
    const attempts = await runnerAttempts(env.db, { kind: 'unrestricted' }, row.runner!.id, MOVE_ATTEMPTS);
    const full = attempts.length === MOVE_ATTEMPTS;
    const from = attempts.map(attempt => holdAgent(parseRunFallback(attempt.runner_fallback_reason).movedFrom ?? ''));
    const joined = new Map<string, AgentTookOverItem>();
    for (const move of moves) {
      const ofTask = attempts.filter(attempt => attempt.task === move.task);
      const streak = ofTask.findIndex(attempt => attempt.harness !== move.to || holdAgent(parseRunFallback(attempt.runner_fallback_reason).movedFrom ?? '') !== move.from);
      const length = streak < 0 ? ofTask.length : streak;
      if (length === 0) continue;
      const oldest = ofTask[length - 1]!.claimed_at;
      if (now - oldest < AGENT_WAIT_MS && !(streak < 0 && full && from.every(agent => agent === move.from))) continue;
      const since = streak < 0 && full ? null : oldest;
      const words = move.standing.passed.find(candidate => candidate.agent === move.from)?.words ?? '';
      const key = JSON.stringify([move.from, move.to, move.reason, move.standing.payer]);
      const known = joined.get(key);
      if (known === undefined) joined.set(key, { kind: 'agent_took_over', tone: 'warn', runnerId: row.runner!.id, runnerName: row.runner!.name,
        from: move.from, to: move.to, reason: move.reason, words, since, runs: length, tasks: [move.task], payer: move.standing.payer ?? null });
      else { known.tasks.push(move.task); known.runs += length; known.since = known.since === null || since === null ? null : Math.min(known.since, since); }
    }
    items.push(...joined.values());
  }
  return items;
}

/** Both kinds of item, from one fleet read with every runner's standing. */
export async function readAgentAttention(env: ServerEnv, now: number): Promise<Array<AgentWorkStoppedItem | AgentTookOverItem>> {
  const fleet = await readWorkerFleet(env.db, { kind: 'unrestricted' }, now, true);
  await applyFleetStanding(env, fleet, now, fleetSelectionContext(env, true, now));
  const runners = fleet.filter(counted);
  const [waits, moves] = await Promise.all([waitingWork(env, now, now - AGENT_WAIT_MS), tookOverItems(env, runners, now)]);
  return [...stoppedItems(runners, waits), ...moves];
}
