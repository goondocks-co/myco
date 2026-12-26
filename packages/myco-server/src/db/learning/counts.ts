import type { RelationalStore } from '../../core/adapters.js';
import { first, read, readSet, write } from '../index.js';
import { jsonKeys } from '../ddl.js';
import type { CatchupFamily } from '../projections/family.js';
import { readyLearningProject } from './project-ready.js';
import { capabilityOnSql } from '../settings/admission.js';

const PAGE_KEYS = jsonKeys(['project_id', 'session_id']);
const COUNT_PAGE = 25;

const count = (predicate: string, hint = '') => `(SELECT COUNT(*) FROM turn_cards c ${hint} WHERE c.project_id=learning_sessions.project_id AND c.session_id=learning_sessions.session_id AND ${predicate})`;
/**
 * One page of the catch-up: each session's contribution re-derived from its cards in one statement, then its progress
 * settled, so a session reaches `counted = 1` holding its exact counts. Replaying a key is harmless: the values are
 * absolute, and from here on the triggers move them.
 */
export const LEARNING_COUNTS_RECONCILE_SQL = `UPDATE learning_sessions SET
    pending_cards=${count("c.state='pending'", 'INDEXED BY idx_turn_cards_session_pending')},
    due_cards=${count("c.state='carded' AND c.covered=0", 'INDEXED BY idx_turn_cards_uncovered')},
    signal_cards=${count("c.state='carded' AND IFNULL(c.signal,'none')<>'none'")},
    last_carded_at=(SELECT MAX(c.carded_at) FROM turn_cards c WHERE c.project_id=learning_sessions.project_id AND c.session_id=learning_sessions.session_id AND c.state='carded'),
    next_model_due_at=(SELECT MIN(c.due_at) FROM turn_cards c WHERE c.project_id=learning_sessions.project_id AND c.session_id=learning_sessions.session_id AND c.state='pending' AND c.due_at IS NOT NULL),
    counted=1`;
const reconcile = write<[keys: string]>({ name: 'learningCounts.page', sql: `WITH keys AS (${PAGE_KEYS}) ${LEARNING_COUNTS_RECONCILE_SQL}
  WHERE (project_id,session_id) IN (SELECT project_id,session_id FROM keys)` });

const settleProgress = write<[keys: string, now: number]>({ name: 'learningCounts.progress', sql: `WITH keys AS (${PAGE_KEYS}) UPDATE learning_sessions SET
    eligible_at=CASE WHEN aged_out_at IS NULL AND init_state='ready' AND skipped_by_owner=0 AND pending_cards=0 AND due_cards>0 THEN COALESCE(eligible_at,?2) ELSE NULL END
  WHERE (project_id,session_id) IN (SELECT project_id,session_id FROM keys)` });

export const LEARNING_COUNT_CATCHUP = {
  projection: 'learning_counts',
  phases: { learningCounts: {
    source: { table: 'learning_sessions', columns: ['project_id', 'session_id'], unique: true, pageSize: COUNT_PAGE },
    reconcile: [{ bind: (keys: string) => reconcile.bind(keys) }, { bindAt: (keys: string, now: number) => settleProgress.bind(keys, now) }],
  } },
} as const satisfies CatchupFamily;

export interface LearningRollup {
  partial_turns: number; pending_cards: number; due_cards: number; signal_cards: number; ready_sessions: number;
  aged_out_sessions: number; awaiting_publication: number;
}
/** Whether anything takes a Project's work: it is not archived and learns. */
const takes = (project: string) => capabilityOnSql(project, "'vault_evolution'");
/** What waits is counted only where it will be taken; the rest is a record, whatever its Project does now. */
const ROLLUP = [
  ...['pending_cards', 'due_cards', 'ready_sessions', 'awaiting_publication'].map(column => `COALESCE(SUM(CASE WHEN takes THEN ${column} END),0) AS ${column}`),
  ...['partial_turns', 'signal_cards', 'aged_out_sessions'].map(column => `COALESCE(SUM(${column}),0) AS ${column}`),
].join(',');
const COUNTED = `SELECT c.*,${takes('c.project_id')} AS takes FROM learning_project_counts c`;
const deploymentRollup = read<[], LearningRollup>({ name: 'learningCounts.deployment', sql: `SELECT ${ROLLUP} FROM (${COUNTED})` });
const projectRollup = read<[project: string], LearningRollup>({ name: 'learningCounts.project', sql: `SELECT ${ROLLUP} FROM (${COUNTED} WHERE c.project_id=?1)` });
/**
 * When the next session's turns are summarized: `?1` while one is ready now, else the nearest deadline ahead. The index
 * holds only sessions whose deadline no pass has promoted yet, the nearest last, so its walk is over sessions active
 * within one quiet spell, not over history.
 */
const nextCardsSql = (scope: { ready: string; ahead: string }) => `SELECT CASE
    WHEN EXISTS(SELECT 1 FROM learning_ready_projects r WHERE r.stage='cards'${scope.ready} AND r.ready>0 AND ${takes('r.project_id')}) THEN ?1
    ELSE (SELECT l.card_deadline FROM learning_sessions l INDEXED BY idx_learning_card_deadline
      WHERE l.aged_out_at IS NULL AND l.card_deadline IS NOT NULL AND l.card_promoted_at IS NOT l.card_deadline${scope.ahead}
        AND ${takes('l.project_id')} ORDER BY l.card_deadline LIMIT 1) END AS at`;
const deploymentNextCards = read<[now: number], { at: number | null }>({ name: 'learningCounts.nextCards', sql: nextCardsSql({ ready: '', ahead: '' }) });
const projectNextCards = read<[now: number, project: string], { at: number | null }>({ name: 'learningCounts.projectNextCards',
  sql: nextCardsSql({ ready: ' AND r.project_id=?2', ahead: ' AND l.project_id=?2' }) });
export const readNextCards = async (db: RelationalStore, now: number, scope: { projectId: string } | undefined): Promise<number | null> =>
  (await first(db, scope === undefined ? deploymentNextCards.bind(now) : projectNextCards.bind(now, scope.projectId)))?.at ?? null;
const readyProjects = read<[], { n: number }>({ name: 'learningCounts.readyProjects', sql: 'SELECT COUNT(*) AS n FROM (SELECT DISTINCT project_id FROM learning_ready_projects WHERE ready>0)' });

/** One read of the maintained rollup, Deployment-wide or for one Project, and how many Projects have ready work. */
export async function readLearningRollup(db: RelationalStore, scope: { projectId: string } | undefined): Promise<LearningRollup & { readyProjects: number }> {
  const [rollup, ready] = scope === undefined
    ? await readSet(db, deploymentRollup.bind(), readyProjects.bind())
    : await readSet(db, projectRollup.bind(scope.projectId), readyLearningProject(scope.projectId));
  return { ...rollup[0]!, readyProjects: ready[0]?.n ?? 0 };
}

const completed = read<[], { at: number; reason: string; sessionId: string }>({
  name: 'learningCounts.lastCompleted', sql: 'SELECT last_completed_at AS at,last_completed_reason AS reason,session_id AS sessionId FROM learning_sessions INDEXED BY idx_learning_completed WHERE last_completed_at IS NOT NULL ORDER BY last_completed_at DESC LIMIT 1' });

/** The Deployment's latest completion, or null when none has happened. */
export async function latestLearningCompletion(db: RelationalStore) {
  const [rows] = await readSet(db, completed.bind());
  return rows[0] ?? null;
}

const phase = read<[], { done: number }>({ name: 'learningCounts.ready', sql: "SELECT done FROM projection_catchup WHERE projection='learning_counts' AND phase='learningCounts'" });

/** Whether every existing session has been counted; a phase not yet seeded is not ready. */
export async function learningCountsReady(db: RelationalStore): Promise<boolean> {
  const [rows] = await readSet(db, phase.bind());
  return rows[0]?.done === 1;
}
