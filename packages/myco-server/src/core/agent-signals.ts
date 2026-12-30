/**
 * Signals of work that needs an agent, from each runner's standing (`agent-standing.ts`):
 *
 * - automatic work of a kind has waited `AGENT_WAIT_MS` while at least one enabled runner is in contact and none of
 *   those runners can run it: which runners, each agent tried there and why;
 * - on a runner, a kind of work has gone to a later entry of the list for `AGENT_WAIT_MS` because the first could not run, and
 *   the first still cannot: what took over, from what, why, since when and who pays now.
 *
 * Kinds of work are judged one by one, so one that waits never hides one that moved, and one recovering clears only
 * its own item. A runner that is out of contact, paused, updating or settling is not counted.
 */
import { AGENT_WORK_TASKS } from '@goondocks/myco-shared/agent-work';
import { AGENTS_PLACE } from '@goondocks/myco-shared/run-holds';
import type { SignalFacts } from '@goondocks/myco-shared/signals';
import { OUTCOME_LOOKBACK_MS } from '../constants.js';
import type { ServerEnv } from './adapters.js';
import { readWorkerFleet, type WorkerFleetRow } from './worker-contacts.js';
import { applyFleetStanding, fleetSelectionContext } from '../db/runs/fleet.js';
import { queuedTaskWaits } from '../db/runs/unclaimed.js';
import { todayProjects } from '../db/runs/now.js';
import { readPulledWaiting } from '../read/pulled-waiting.js';
import { signInSource } from './agent-list.js';
import { runnerMoves } from './agent-moves.js';
import { automaticWork, countedRunner } from './agent-standing.js';

/** How long work may wait, or stay moved to a later agent, before it needs someone. */
export const AGENT_WAIT_MS = 30 * 60_000;

type AgentWorkStopped = SignalFacts['agent_work_stopped'];
type AgentTookOver = SignalFacts['agent_took_over'];
export interface AgentSignals { stopped: AgentWorkStopped[]; tookOver: AgentTookOver[] }

/** The oldest automatic work of each kind that has waited since before `cutoff`: queued runs and work waiting for its first run. */
async function waitingWork(env: ServerEnv, now: number, cutoff: number): Promise<Map<string, { runs: number; since: number }>> {
  const waits = new Map<string, { runs: number; since: number }>();
  for (const wait of await queuedTaskWaits(env.db, automaticWork(true), cutoff)) waits.set(wait.task, { runs: wait.runs, since: wait.since });
  const projects = (await todayProjects(env.db, { kind: 'unrestricted' }, now - OUTCOME_LOOKBACK_MS)).read;
  for (const pulled of await readPulledWaiting(env, { projects, now, cutoff })) {
    if (!AGENT_WORK_TASKS.includes(pulled.task)) continue;
    const known = waits.get(pulled.task);
    waits.set(pulled.task, { runs: known?.runs ?? 0, since: Math.min(known?.since ?? pulled.since, pulled.since) });
  }
  return waits;
}

/** Kinds of waiting work the runners are judged for and none can run, joined where every runner gives the same reasons. */
function stoppedItems(runners: readonly WorkerFleetRow[], waits: ReadonlyMap<string, { runs: number; since: number }>): AgentWorkStopped[] {
  if (runners.length === 0) return [];
  const items = new Map<string, AgentWorkStopped>();
  for (const [task, wait] of waits) {
    const standings = runners.map(row => ({ row, standing: row.runnerDetails!.agentWork!.find(entry => entry.task === task) }));
    if (standings.some(({ standing }) => standing === undefined || standing.next !== null)) continue;
    const explained = standings.map(({ row, standing }) => ({ id: row.runner!.id, name: row.runner!.name, passed: standing?.passed ?? [] }));
    const key = JSON.stringify(explained.map(runner => [runner.id, runner.passed.map(candidate => candidate.reason)]));
    const known = items.get(key);
    if (known === undefined) items.set(key, { tasks: [task], runs: wait.runs, since: wait.since, runners: explained });
    else { known.tasks.push(task); known.runs += wait.runs; known.since = Math.min(known.since, wait.since); }
  }
  return [...items.values()];
}

/** Work a runner has given to a later entry for `AGENT_WAIT_MS`, joined where the move is the same. */
async function tookOverItems(env: ServerEnv, runners: readonly WorkerFleetRow[], now: number): Promise<AgentTookOver[]> {
  const items: AgentTookOver[] = [];
  for (const row of runners) {
    const joined = new Map<string, AgentTookOver>();
    for (const move of await runnerMoves(env.db, row)) {
      if (move.since !== null && now - move.since < AGENT_WAIT_MS) continue;
      const key = JSON.stringify([move.from.id, move.to.id, move.reason]);
      const known = joined.get(key);
      if (known === undefined) joined.set(key, { runnerId: row.runner!.id, runnerName: row.runner!.name,
        from: move.from.agent, to: move.to.agent, reason: move.reason, words: move.words, since: move.since, runs: move.runs, tasks: [move.task], payer: signInSource(move.to.login), fromLogin: move.from.login.name, toLogin: move.to.login.name });
      else { known.tasks.push(move.task); known.runs += move.runs; known.since = known.since === null || move.since === null ? null : Math.min(known.since, move.since); }
    }
    items.push(...joined.values());
  }
  return items;
}

/** Every runner that counts now, each with its standing for every kind of work. */
async function judgedRunners(env: ServerEnv, now: number): Promise<WorkerFleetRow[]> {
  const fleet = await readWorkerFleet(env.db, { kind: 'unrestricted' }, now);
  await applyFleetStanding(env, fleet, now, fleetSelectionContext(env, true, now));
  return fleet.filter(countedRunner);
}

/** One line for an administrator's session where agent work has stopped, or null. What waits is read only where some kind of work has no runner. */
export async function stoppedWorkLine(env: ServerEnv, now: number): Promise<string | null> {
  const runners = await judgedRunners(env, now);
  if (runners.flatMap(row => row.work ?? []).every(({ task }) => runners.some(row => row.work?.some(work => work.task === task && work.selected !== null)))) return null;
  const [item] = stoppedItems(runners, await waitingWork(env, now, now - AGENT_WAIT_MS));
  if (item === undefined) return null;
  const why = item.runners.flatMap(runner => runner.passed.slice(0, 1).map(passed => passed.words))[0];
  return `Myco’s own work has stopped: no agent on the list can run it${why === undefined ? '' : `. ${why.replace(/\.$/, '')}`}. Tell the person: fix it under ${AGENTS_PLACE} on the Myco dashboard.`;
}

/** Both, from one fleet read with every runner's standing. */
export async function readAgentSignals(env: ServerEnv, now: number): Promise<AgentSignals> {
  const runners = await judgedRunners(env, now);
  const [waits, tookOver] = await Promise.all([waitingWork(env, now, now - AGENT_WAIT_MS), tookOverItems(env, runners, now)]);
  return { stopped: stoppedItems(runners, waits), tookOver };
}
