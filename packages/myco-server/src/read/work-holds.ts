import { capabilityOffWords, HELD_BY_WORDS, queuedRunSentence, visibleRunHolder } from '@goondocks/myco-shared/run-holds';
import type { QueueReason } from '@goondocks/myco-shared/runner-fleet';
import type { QuickJobsHold } from '@goondocks/myco-shared/settings-contract';
import { CARD_TASK } from '@goondocks/myco-shared/turn-card';
import { budgetNeeded, type BudgetHeld } from '@goondocks/myco-shared/budget-status';
import { taskWords } from '@goondocks/myco-shared/task-words';
import { once } from '../core/once.js';
import type { ServerEnv } from '../core/adapters.js';
import type { WorkerFleetRow } from '../core/worker-contacts.js';
import { isHeld } from '../core/completion/provider.js';
import { pulledStages } from '../core/pulled-stages.js';
import { estimateKey } from '../core/budget-estimates.js';
import { EXTRACTION_TASK, TITLING_TASK } from '../core/task-catalogue.js';
import { scheduleLeaves, titlesImported } from '../core/schedule-rules.js';
import { learnsByItself, unsummarizedTurns } from '../db/learning/state.js';
import { fleetReader, fleetSelectionContext, type FleetSelection } from '../db/runs/fleet.js';
import { budgetFacts, readBudgetHolds, type BudgetFacts } from '../db/runs/queue.js';
import { queuedTitleHolder, untitledReason, type UntitledReason } from '../db/sessions/title-work.js';

/**
 * What holds back Myco's own work that is due, in the words every reader of it says: the machines, the budget until it
 * has room, or a budget no amount of waiting makes large enough.
 */
export interface WorkHold { by: 'machines' | 'budget' | 'budget_too_small'; words: string }

/** The learning work that comes next: a session ready to learn from is due already, so it comes before turns to summarize. */
export const nextLearningTask = ({ dueSessions }: { dueSessions: number }): string => dueSessions > 0 ? EXTRACTION_TASK : CARD_TASK;

/** Fleet answers that hold nothing back: a machine can take the work, will once it is free, or can't be told. */
const NO_HOLD: ReadonlySet<QueueReason> = new Set(['ready', 'unavailable', 'capacity', 'settling']);
const ASKED_ONLY = 'Myco isn’t set to learn by itself. Start Learn from sessions under Myco’s work, or an admin can turn it on under Settings → Agents.';

/** What anyone but an administrator is told of a budget too small: no amount, and no other work's part in it. */
const BUDGET_HELD = 'Waiting on the work budget. An admin can see why under Settings → Agents.';
const TITLES_HELD = 'Myco can’t write titles right now. An admin can see why in Settings.';

/** What one answer reads its holds by: the machines and the budget are each read once, and only where work waits. */
export interface HoldReader extends ReturnType<typeof fleetReader> { now: number; includeSignIn: boolean; selection: FleetSelection; facts: BudgetFacts; budget: () => ReturnType<typeof readBudgetHolds> }

/** `fleet` and `selection` are passed where this answer has them. */
export const holdReader = (env: ServerEnv, { now, includeSignIn, fleet, selection = fleetSelectionContext(env, includeSignIn, now) }:
  { now: number; includeSignIn: boolean; fleet?: readonly WorkerFleetRow[]; selection?: FleetSelection }): HoldReader => {
  const facts = budgetFacts(env.db, now);
  return { now, includeSignIn, selection, facts, ...fleetReader(env, now, selection, fleet), budget: once(() => readBudgetHolds(env.db, now, facts)) };
};

/** What keeps the machines from `task` now, or null where one can take it or it can't be told. */
async function machinesHold(task: string, { waits }: HoldReader): Promise<string | null> {
  const reason = (await waits([task])).get(task)?.reason;
  return reason === undefined || NO_HOLD.has(reason) ? null : queuedRunSentence('worker', reason);
}

/** What the budget holds of the work in `held`, as this reader may be told it; the words name the run that needs more than the budget. */
async function budgetHold(held: readonly BudgetHeld[], { includeSignIn, budget }: HoldReader): Promise<WorkHold | null> {
  if (held.length === 0) return null;
  const tooSmall = held.find(work => work.reason === 'budget_too_small');
  if (tooSmall === undefined) return { by: 'budget', words: HELD_BY_WORDS.budget };
  return { by: 'budget_too_small', words: !includeSignIn ? BUDGET_HELD
    : `The next ${taskWords(tooSmall.task).run[0]} needs a daily budget of at least ${budgetNeeded(tooSmall.requiredUsd!)}, and the budget is $${(await budget()).dailyUsd.toFixed(2)}. An admin can raise it under Settings → Agents.` };
}

/** What the budget holds of any work at all. */
export async function anyBudgetHold(reader: HoldReader): Promise<WorkHold | null> {
  const { refused, heldHeads } = await reader.budget();
  return budgetHold([...(refused === null ? [] : [refused]), ...(heldHeads ?? [])], reader);
}

/** What the budget holds of one Project's next queued run of `task`. */
export async function queuedBudgetHold(projectId: string, task: string | null, reader: HoldReader): Promise<WorkHold | null> {
  return budgetHold(((await reader.budget()).heldHeads ?? []).filter(head => head.projectId === projectId && head.task === task), reader);
}

/**
 * Whether the work the budget last refused keeps `task` waiting too. A claim is offered the earliest stage its machine
 * can run and takes nothing where that does not fit, so an earlier stage's refusal reaches `task` only where every
 * machine that could take `task` is offered that stage first, and at the one price that was refused.
 */
export async function refusalReaches(task: string, { facts, waits, takers }: HoldReader): Promise<boolean> {
  const refused = await facts.refused();
  const level = pulledStages().find(stage => stage.task === task)?.level;
  if (refused === null || level === undefined || level < refused.level) return false;
  if (refused.task === task) return true;
  if ((await waits([refused.task])).get(refused.task)?.reason === 'dispatch_ceiling') return false;
  const [able, offered] = await Promise.all([takers(task), takers(refused.task)]);
  const prices = new Set([...offered.values()].map(({ harness, profile }) => estimateKey(refused.task, harness, profile)));
  return able.size > 0 && prices.size === 1 && [...able.keys()].every(runner => offered.has(runner));
}

/** What holds back a pulled stage's work now, or null where a machine may take it on its next check. */
export async function pulledWorkHold(task: string, reader: HoldReader): Promise<WorkHold | null> {
  const machines = await machinesHold(task, reader);
  if (machines !== null) return { by: 'machines', words: machines };
  const { refused, heldHeads } = await reader.budget();
  return budgetHold([...(refused !== null && await refusalReaches(task, reader) ? [refused] : []), ...(heldHeads ?? []).filter(head => head.task === task)], reader);
}

/** Why a session has no title and why its turns have no summaries, each with what holds that work back. */
export interface SessionWaits {
  untitled: UntitledReason | null;
  /** What the title waits for, where something holds it. */
  titleWait: string | null;
  /** Why who answers titles cannot, where that is what holds it; told to an administrator alone, who can change it. */
  titleHold: QuickJobsHold | null;
  /** What the turns with no summary wait for, where something holds them. */
  summariesWait: string | null;
}

async function titleWaits(env: ServerEnv, projectId: string, sessionId: string, reader: HoldReader): Promise<Omit<SessionWaits, 'summariesWait'>> {
  const stored = await untitledReason(env.db, projectId, sessionId);
  const untitled = stored === 'imported' && titlesImported(await scheduleLeaves(env)) ? 'waiting' : stored;
  const free = { untitled, titleWait: null, titleHold: null };
  if (untitled === 'queued') {
    const holder = visibleRunHolder(await queuedTitleHolder(env.db, projectId, sessionId), reader.includeSignIn);
    const reason = (await reader.waits([TITLING_TASK])).get(TITLING_TASK)?.reason;
    return { ...free, titleWait: queuedRunSentence(holder, reason) };
  }
  if (untitled !== 'waiting') return free;
  const answers = await env.completionProvider?.() ?? null;
  if (isHeld(answers)) return reader.includeSignIn ? { ...free, titleHold: answers.held } : { ...free, titleWait: TITLES_HELD };
  return answers === null ? { ...free, titleWait: await machinesHold(TITLING_TASK, reader) } : free;
}

async function summariesWait(env: ServerEnv, projectId: string, sessionId: string, reader: HoldReader): Promise<string | null> {
  const turns = await unsummarizedTurns(env.db, projectId, sessionId);
  if (turns === null) return null;
  if (!turns.learns) return capabilityOffWords('vault_evolution');
  if (!turns.asked && !(await learnsByItself(env.db))) return ASKED_ONLY;
  return (await pulledWorkHold(CARD_TASK, reader))?.words ?? null;
}

/** What a session's page says of work still to come for it; nothing is read of the machines unless something waits. */
export async function readSessionWaits(env: ServerEnv, { projectId, sessionId, now, includeSignIn }: { projectId: string; sessionId: string; now: number; includeSignIn: boolean }): Promise<SessionWaits> {
  const reader = holdReader(env, { now, includeSignIn });
  const [title, summaries] = await Promise.all([titleWaits(env, projectId, sessionId, reader), summariesWait(env, projectId, sessionId, reader)]);
  return { ...title, summariesWait: summaries };
}
