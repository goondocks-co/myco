import type { WorkHold } from '../read/work-holds.js';
import { count } from '@goondocks/myco-shared/count-words';
import { servedRecords } from '../db/runs/served.js';
import { learningCompleted } from '../db/runs/attributed-writes.js';
import type { Bound } from '../db/index.js';
import { learningRetryWrite, learningBackoffWrite } from '../db/runs/claim-companions.js';
/**
 * Stage two of learning, and the progress both stages share: one `learning_sessions` row per session.
 *
 * A session is learned from its cards, never from its raw records. Its due cards are the carded turns not yet
 * covered; a `none` card is covered when it is written. A session falls eligible once it has due cards and no turn
 * waits for its card, and a session whose new cards are all `none` records a completion with reason `no_signal`
 * without a run. A learning run is assigned the session's due cards oldest first, up to one slice; its guarded
 * completion covers exactly those cards whose input is unchanged, acknowledges the prompts they cover, and carries a
 * short handoff to the next slice.
 *
 * Card counts are moved by triggers on the cards themselves (`db/learning/`), so progress here reads the session row.
 * Session learning progress and receipt-time claim admission share this per-session row.
 */
import type { RelationalStore } from './adapters.js';
import { LEARNING_SLICE_CHARS } from './read-window.js';
import { answerRoom, materialPages, type PagedEntry } from './material-pages.js';
import { commitAttributedWrite } from '../db/runs/attribution.js';
import { LEARNING_TOOL } from './tool-catalogue.js';
import { ackRecordStatement, assignableCards, assignedCardRows, completionProgressStatement, coverCardsStatement } from '../db/learning/progress.js';
import { advanceLearningDeadlines, learningDeadlinesPending } from '../db/learning/ready.js';
import { latestLearningCompletion, learningCountsReady, readLearningRollup, readNextCards } from '../db/learning/counts.js';
import { readQuietPolicy } from '../db/learning/quiet-policy.js';
import { TITLING_IDLE_CLOSE_MINUTES_DEFAULT } from '../constants.js';

/** Due cards one slice reads at most. */
const LEARNING_SLICE_CARDS = 200;
/** How long a claimed learning slice keeps its session out of the eligible set before the claim is presumed lost. */
const LEARNING_CLAIM_MS = 900_000;
/** Backoff after repeated claims that never completed: 1 h, 6 h, then each 24 h. */
export const LEARNING_BACKOFF_MS = [3_600_000, 21_600_000, 86_400_000] as const;
export const HANDOFF_MAX_BYTES = 4096;
/** The skip a hand start of learning ends with when no session has a due card. */
export const NOTHING_DUE = 'nothing_due';

/** One learning slice: the session, the cards it reads, and the progress revision its completion is guarded by. */
export interface LearningAssignment {
  kind: 'learning';
  expectedRevision: number;
  turns: { turnKey: string; inputHash: string }[];
  more: boolean;
  handoff: string | null;
}

/** The next slice of a session's due cards, oldest first, or null when none is due. */
export async function buildLearningAssignment(db: RelationalStore, projectId: string, sessionId: string): Promise<LearningAssignment | null> {
  const { progress, cards } = await assignableCards(db, projectId, sessionId, LEARNING_SLICE_CARDS + 1);
  if (progress === null) return null;
  const turns: LearningAssignment['turns'] = [];
  let room = LEARNING_SLICE_CHARS;
  for (const row of cards) {
    if (row.chars > room && turns.length > 0) break;
    room -= row.chars;
    turns.push({ turnKey: row.turnKey, inputHash: row.inputHash });
  }
  if (turns.length === 0) return null;
  return { kind: 'learning', expectedRevision: progress.revision, turns, more: turns.length < cards.length, handoff: progress.handoff };
}

/** Reserve the session and turn retry state under the claim's canonical attempt. */
export function claimLearningRetryWrite(projectId: string, sessionId: string,
  run: { runId: string; dispatchedBy: string }): Bound {
  return learningRetryWrite.bind(run.dispatchedBy, projectId, sessionId, projectId, run.runId, run.dispatchedBy);
}

/** A slice claim holds its session out of the eligible set until completion or lease loss. */
export function claimLearningWrites(projectId: string, sessionId: string, now: number,
  run: { runId: string; dispatchedBy: string }): Bound[] {
  return [claimLearningRetryWrite(projectId, sessionId, run), learningBackoffWrite.bind(now + LEARNING_CLAIM_MS, ...LEARNING_BACKOFF_MS, projectId, sessionId, run.runId, run.dispatchedBy)];
}

interface LearningCard { turnKey: string; card: string; signal: string; partial: boolean; records: string; promptIds: string[] }

/** The assigned cards as they stand, verbatim, with the prompts each covers. */
export async function assignedCards(db: RelationalStore, projectId: string, sessionId: string, assignment: LearningAssignment): Promise<LearningCard[]> {
  const rows = await assignedCardRows(db, projectId, sessionId, JSON.stringify(assignment.turns));
  return rows.map((row) => ({
    ...row,
    partial: row.partial_reason !== null,
    records: row.records ?? '[]',
    promptIds: (JSON.parse(row.records ?? '[]') as [string, string][]).filter(([kind]) => kind === 'prompt').map(([, id]) => id),
  }));
}

/** One card as a learning run reads it. `continues` marks a card that goes on under the same key on the next page. */
export interface LearningMaterial { turn_key: string; signal: string; card: string; partial?: true; continues?: true }

const LEARNING_ENTRY: PagedEntry<LearningMaterial> = {
  textOf: (entry) => entry.card,
  withText: (entry, card, continues) => ({ ...entry, card, ...(continues ? { continues: true as const } : {}) }),
};

/** A slice's cards as pages, each an answer the harness holds whole; `opening` is what page 1 carries beside its cards. */
export function learningMaterialPages(sessionId: string, opening: Record<string, unknown>, cards: readonly LearningMaterial[]): LearningMaterial[][] {
  const around = { session_id: sessionId, cards: [] };
  return materialPages(cards, LEARNING_ENTRY, { first: answerRoom({ ...around, ...opening }), rest: answerRoom(around) });
}

/**
 * Complete a slice in one guarded batch: the progress revision must be the one assigned, and every prompt the slice
 * covers must have been served to this run. The cards whose input is unchanged are covered, their prompts are
 * acknowledged, and the handoff is kept. A completion that covers nothing keeps the prior handoff and failure count: it
 * learned nothing a next slice could use, and a session that keeps ending this way must still back off.
 */
export async function completeLearning(
  db: RelationalStore, projectId: string, sessionId: string, runId: string, assignment: LearningAssignment, handoff: string, now: number,
): Promise<{ completed: boolean; covered: number }> {
  const cards = await assignedCards(db, projectId, sessionId, assignment);
  const prompts = cards.flatMap((card) => card.promptIds);
  const servedIds = await servedRecords(db, { projectId }, runId, sessionId, prompts);
  if (prompts.some((id) => !servedIds.has(id))) return { completed: false, covered: 0 };
  const hashes = new Map(assignment.turns.map(turn => [turn.turnKey, turn.inputHash]));
  const assigned = JSON.stringify(cards.map(card => ({ turnKey: card.turnKey, inputHash: hashes.get(card.turnKey) })));
  const landedRevision = assignment.expectedRevision + 1;
  const result = await commitAttributedWrite(db, { projectId },
    learningCompleted.bind(assigned,projectId,sessionId,handoff,now,runId,assignment.expectedRevision),
    { runId, toolName: LEARNING_TOOL, op: 'complete', recordedAt: now, detail: { session_id: sessionId, cards: cards.length } },
    [
      coverCardsStatement(projectId, sessionId, assigned, landedRevision, runId),
      ...cards.flatMap(card => card.promptIds.map(promptId => ackRecordStatement({ ackId: crypto.randomUUID(), run: runId, now, project: projectId,
        served: servedIds.get(promptId)!, session: sessionId, landedRevision, turn: card.turnKey, inputHash: hashes.get(card.turnKey)! }))),
      completionProgressStatement(projectId, sessionId, now, landedRevision, runId, assigned, assignment.more),
    ]);
  const completed = result.results[0] as { covered: number } | undefined;
  return { completed: completed !== undefined, covered: completed?.covered ?? 0 };
}

interface LearningStatus {
  /** `ready`: every count is exact as of `asOf`. `building`: counts are lower bounds while existing sessions are counted. */
  state: 'ready' | 'building';
  asOf: number;
  dueSessions: number;
  dueCards: number;
  signalCards: number;
  turnsAwaitingCards: number;
  /** When the next session's turns are due to be summarized, at `asOf` or before while one is due now; null while none has a time. */
  nextCardsAt: number | null;
  /** How long a session with no end is quiet before its turns are summarized. */
  quietMinutes: number;
  partialTurns: number;
  agedOutSessions: number;
  awaitingPublication: number;
  readyProjects: number;
  /** The latest completion; null when none happened, undefined for a Project's status, which reads no completion. */
  lastCompleted: { at: number; reason: string; sessionId: string } | null | undefined;
}

/**
 * What learning has due and waiting, Deployment-wide or in one Project, from the maintained per-Project rollup: a read
 * of at most one row per Project whatever the sessions and cards behind it. A deadline pass runs first, so the ready
 * counts include what fell due just now. A Project's status leaves out the latest completion: no Project-led index
 * orders completions.
 */
export async function readLearningStatus(db: RelationalStore, now = Date.now(), scope?: { projectId: string }): Promise<LearningStatus> {
  await advanceLearningDeadlines(db, now);
  const [pending, rollup, counted, last, nextCardsAt, policy] = await Promise.all([
    learningDeadlinesPending(db, now),
    readLearningRollup(db, scope),
    learningCountsReady(db),
    scope === undefined ? latestLearningCompletion(db) : Promise.resolve(undefined),
    readNextCards(db, now, scope),
    readQuietPolicy(db),
  ]);
  return {
    state: pending || !counted ? 'building' : 'ready', asOf: now,
    dueSessions: rollup.ready_sessions,
    dueCards: rollup.due_cards,
    signalCards: rollup.signal_cards,
    turnsAwaitingCards: rollup.pending_cards,
    nextCardsAt: rollup.pending_cards > 0 ? nextCardsAt : null,
    quietMinutes: policy?.effectiveMinutes ?? policy?.pendingMinutes ?? TITLING_IDLE_CLOSE_MINUTES_DEFAULT,
    partialTurns: rollup.partial_turns,
    agedOutSessions: rollup.aged_out_sessions,
    awaitingPublication: rollup.awaiting_publication,
    readyProjects: rollup.readyProjects,
    lastCompleted: last,
  };
}

const quietWords = (minutes: number): string => minutes % 60 === 0 ? count(minutes / 60, 'hour') : count(minutes, 'minute');

/**
 * The status line: what is due, what waits and why, and spend against the day's budget. It says learning resumes by
 * itself only where the budget's room is all that is missing. The last completion and the
 * next session's time are instants the reader's own screen words. Sessions closed unlearned (`agedOutSessions`) are history, not waiting work:
 * Health says them once, as a number it formats.
 */
export function learningStatusLine(status: LearningStatus, budget: { dailyUsd: number; automaticUsd: number | null; manualUsd: number | null } | null, hold: WorkHold | null = null): string {
  const n = (count: number, singular: string, plural = `${singular}s`) => `${status.state === 'building' ? `at least ${count}` : count} ${count === 1 && status.state !== 'building' ? singular : plural}`;
  const spent = budget?.automaticUsd == null ? null : budget.automaticUsd + (budget.manualUsd ?? 0);
  const ready = status.dueSessions > 0 || status.turnsAwaitingCards > 0 || status.state === 'building';
  const parts = [
    ...(ready ? [] : ['Nothing is waiting to be learned']),
    ...(status.dueSessions > 0 || status.state === 'building' ? [`${n(status.dueSessions, 'session')} ready to learn (${n(status.dueCards, 'summary', 'summaries')} to learn from)`] : []),
    ...(status.turnsAwaitingCards > 0 || status.state === 'building' ? [`${n(status.turnsAwaitingCards, 'turn')} waiting to be summarized, a whole session together, once it ends or has been quiet for ${quietWords(status.quietMinutes)}`] : []),
    ...(status.partialTurns > 0 ? [`${n(status.partialTurns, 'turn')} summarized from only part of the turn`] : []),
    ...(status.awaitingPublication > 0 ? [`${n(status.awaitingPublication, 'session')} waiting to become readable`] : []),
    ...(ready && (hold === null ? spent !== null && budget !== null && spent >= budget.dailyUsd : hold.by === 'budget')
      ? ['learning resumes when the rolling 24 hour budget has room as earlier spending leaves the window'] : []),
    ...(budget === null || spent === null ? [] : [`spent $${spent.toFixed(2)} of $${budget.dailyUsd.toFixed(2)} in the last 24 hours`]),
  ];
  return `${parts.join('; ')}.${ready && hold !== null && hold.by !== 'budget' ? ` ${hold.words}` : ''}`;
}


