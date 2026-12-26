import { capabilityOffWords, HELD_BY_WORDS, queuedRunSentence, visibleRunHolder } from '@goondocks/myco-shared/run-holds';
import type { QueueReason } from '@goondocks/myco-shared/runner-fleet';
import type { QuickJobsHold } from '@goondocks/myco-shared/settings-contract';
import { CARD_TASK } from '@goondocks/myco-shared/turn-card';
import type { ServerEnv } from '../core/adapters.js';
import type { WorkerFleetRow } from '../core/worker-contacts.js';
import { isHeld } from '../core/completion/provider.js';
import { pulledStages } from '../core/pulled-stages.js';
import { EXTRACTION_TASK, TITLING_TASK } from '../core/task-catalogue.js';
import { scheduleLeaves, titlesImported } from '../core/schedule-rules.js';
import { learnsByItself, unsummarizedTurns } from '../db/learning/state.js';
import { fleetWaits } from '../db/runs/fleet.js';
import { currentPulledBudgetHold } from '../db/runs/pulled-budget-hold.js';
import { readTaskBudgetHolds } from '../db/runs/queue.js';
import { queuedTitleHolder, untitledReason, type UntitledReason } from '../db/sessions/title-work.js';

/**
 * What holds back learning work that is due, in the words every reader of it says: the machines, the budget until it has
 * room, or a budget no amount of waiting makes large enough.
 */
export interface WorkHold { by: 'machines' | 'budget' | 'budget_too_small'; words: string }

/** The learning work that comes next: a session ready to learn from is due already, so it comes before turns to summarize. */
export const nextLearningTask = ({ dueSessions }: { dueSessions: number }): string => dueSessions > 0 ? EXTRACTION_TASK : CARD_TASK;

/** Fleet answers that hold nothing back: a machine can take the work, will once it is free, or can't be told. */
const NO_HOLD: ReadonlySet<QueueReason> = new Set(['ready', 'unavailable', 'capacity', 'settling']);
const ASKED_ONLY = 'Myco isn’t set to learn by itself. Start Learn from sessions under Myco’s work, or an admin can turn it on under Settings → Agents.';

const TITLES_HELD = 'Myco can’t write titles right now. An admin can see why in Settings.';

interface HoldReader { now: number; includeSignIn: boolean; fleet?: readonly WorkerFleetRow[] }

/** What keeps the machines from `task` now, or null where one can take it or it can't be told. */
async function machinesHold(env: ServerEnv, task: string, { now, includeSignIn, fleet }: HoldReader): Promise<string | null> {
  const reason = (await fleetWaits(env, [task], now, includeSignIn, fleet)).get(task)?.reason;
  return reason === undefined || NO_HOLD.has(reason) ? null : queuedRunSentence('worker', reason);
}

/** What holds back a learning stage's work now, or null where a machine may take it on its next check. */
export async function pulledWorkHold(env: ServerEnv, task: string, reader: HoldReader): Promise<WorkHold | null> {
  const machines = await machinesHold(env, task, reader);
  if (machines !== null) return { by: 'machines', words: machines };
  const stages = pulledStages();
  const refused = await currentPulledBudgetHold(env.db, { levels: stages.map(stage => stage.level), now: reader.now });
  const level = stages.find(stage => stage.task === task)?.level;
  const { dailyUsd, heldHeads } = await readTaskBudgetHolds(env.db);
  const requiredUsd = refused !== null && level !== undefined && level >= refused.level ? refused.requiredUsd
    : heldHeads?.find(head => head.task === task)?.requiredUsd;
  if (requiredUsd === undefined) return null;
  return requiredUsd !== null && requiredUsd > dailyUsd
    ? { by: 'budget_too_small', words: `One run of this needs a daily budget of at least $${(Math.ceil(requiredUsd * 100) / 100).toFixed(2)}, and it is $${dailyUsd.toFixed(2)}. An admin can raise it in Settings.` }
    : { by: 'budget', words: HELD_BY_WORDS.budget };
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
    const reason = (await fleetWaits(env, [TITLING_TASK], reader.now, reader.includeSignIn)).get(TITLING_TASK)?.reason;
    return { ...free, titleWait: queuedRunSentence(holder, reason) };
  }
  if (untitled !== 'waiting') return free;
  const answers = await env.completionProvider?.() ?? null;
  if (isHeld(answers)) return reader.includeSignIn ? { ...free, titleHold: answers.held } : { ...free, titleWait: TITLES_HELD };
  return answers === null ? { ...free, titleWait: await machinesHold(env, TITLING_TASK, reader) } : free;
}

async function summariesWait(env: ServerEnv, projectId: string, sessionId: string, reader: HoldReader): Promise<string | null> {
  const turns = await unsummarizedTurns(env.db, projectId, sessionId);
  if (turns === null) return null;
  if (!turns.learns) return capabilityOffWords('vault_evolution');
  if (!turns.asked && !(await learnsByItself(env.db))) return ASKED_ONLY;
  return (await pulledWorkHold(env, CARD_TASK, reader))?.words ?? null;
}

/** What a session's page says of work still to come for it; nothing is read of the machines unless something waits. */
export async function readSessionWaits(env: ServerEnv, { projectId, sessionId, ...reader }: HoldReader & { projectId: string; sessionId: string }): Promise<SessionWaits> {
  const [title, summaries] = await Promise.all([titleWaits(env, projectId, sessionId, reader), summariesWait(env, projectId, sessionId, reader)]);
  return { ...title, summariesWait: summaries };
}
