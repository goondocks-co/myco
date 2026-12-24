/** Tests of an agent with a login: asked for on one runner, claimed by it alone, and reported step by step. They name no Project. */
import type { TestStep } from '@goondocks/myco-shared/agents-list';
import { DRAFT_LOGIN_MS } from '@goondocks/myco-shared/agents-list';
import type { RelationalStore } from '../../core/adapters.js';
import { BUDGET_WINDOW_MS } from '../../core/budget-policy.js';
import { WORKER_LEASE_MS } from '../../constants.js';
import { assertion, commit, first, read, refusalCode, refused, write, type Bound } from '../index.js';
import { RUNNER_TAKES_WORK } from '../runners/registration.js';
import { CLAIM_SELECTION_REFUSED } from '../runs/claim-refusals.js';
import { loginUsable, reserveRecheck, USABLE, type LoginVersion } from './health.js';

/** What one test may cost where nothing says what it did: a short question on an agent's own instructions. */
export const TEST_ESTIMATE_USD = 0.05;

export interface TestRow {
  id: string; runnerId: string; runnerName: string; agent: string; loginId: string; version: string; model: string; effort: string | null; signIn: number;
  agentVersion: string | null; state: 'waiting' | 'running' | 'worked' | 'failed'; done: string; approve: string | null; problem: string | null; endsAt: number; finishedAt: number | null;
  /** 1 where nobody took it and its runner was at work and in contact when its time ran out. */
  notReached: number;
}
/** Whether a test nobody took waited on a runner that was in contact to the end: that runner was busy. */
const NOT_REACHED = (test: string) => `(${test}.state='waiting' AND EXISTS (SELECT 1 FROM runner_contacts c JOIN runners r ON r.id=c.runner_id AND r.state='enabled'
  WHERE c.runner_id=${test}.runner_id AND c.last_seen_at>=${test}.ends_at-${WORKER_LEASE_MS}))`;
const COLUMNS = `t.id,t.runner_id AS runnerId,COALESCE((SELECT name FROM runners r WHERE r.id=t.runner_id),'') AS runnerName,t.agent,t.login_id AS loginId,t.version,t.model,t.effort,
  t.sign_in AS signIn,t.agent_version AS agentVersion,t.state,t.done,t.approve,t.problem,t.ends_at AS endsAt,t.finished_at AS finishedAt,${NOT_REACHED('t')} AS notReached`;
const one = read<[id: string], TestRow>({ name: 'agents.test', sql: `SELECT ${COLUMNS} FROM agent_tests t WHERE t.id=?1` });
export const readTest = (db: RelationalStore, id: string): Promise<TestRow | null> => first(db, one.bind(id));

export interface NewTest { id: string; runner: string; agent: string; login: string; version: string; model: string; effort: string | null; signIn: boolean; by: string }
const add = write<[id: string, runner: string, agent: string, login: string, version: string, model: string, effort: string | null, signIn: number, now: number, by: string, ends: number]>({
  name: 'agents.askTest', sql: `INSERT INTO agent_tests(id,runner_id,agent,login_id,version,model,effort,sign_in,state,created_at,created_by,ends_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,'waiting',?9,?10,?11)` });
/** A test waits for its runner as long as a draft lives. */
export const askTest = (test: NewTest, now: number): Bound =>
  add.bind(test.id, test.runner, test.agent, test.login, test.version, test.model, test.effort, Number(test.signIn), now, test.by, now + DRAFT_LOGIN_MS);

const next = read<[runner: string, now: number], TestRow & { sealedName: string | null }>({ name: 'agents.nextTest', sql:
  `SELECT ${COLUMNS},(SELECT l.sealed_name FROM logins l WHERE l.id=t.login_id) AS sealedName FROM agent_tests t INDEXED BY idx_agent_tests_open
    WHERE t.runner_id=?1 AND t.state IN ('waiting','running') AND t.state='waiting' AND t.ends_at>?2 ORDER BY t.created_at LIMIT 1` });
export const nextTest = (db: RelationalStore, runner: string, now: number): Promise<(TestRow & { sealedName: string | null }) | null> => first(db, next.bind(runner, now));

const waiting = assertion<[id: string, runner: string, now: number]>({ name: 'agents.testWaits', refusal: CLAIM_SELECTION_REFUSED,
  when: `EXISTS (SELECT 1 FROM agent_tests WHERE id=?1 AND runner_id=?2 AND state='waiting' AND ends_at>?3) AND ${RUNNER_TAKES_WORK('?2')}` });
const take = write<[id: string, now: number, ends: number, agentVersion: string | null]>({ name: 'agents.takeTest', sql:
  `UPDATE agent_tests SET state='running',claimed_at=?2,ends_at=?3,agent_version=?4,cost_usd=${TEST_ESTIMATE_USD} WHERE id=?1 AND state='waiting'` });
/** False where the test no longer waits for this runner, the runner takes no work, or its login may not be handed out as it was opened. */
export async function takeTest(db: RelationalStore, id: string, claim: { runner: string; login: LoginVersion; now: number; endsAt: number; agentVersion: string | null }): Promise<boolean> {
  const { runner, login, now } = claim;
  try { await commit(db, waiting.bind(id, runner, now), loginUsable(login, now), take.bind(id, now, claim.endsAt, claim.agentVersion), reserveRecheck(id, login, now)); return true; } catch (error) {
    if (refused(error, CLAIM_SELECTION_REFUSED)) return false;
    throw error;
  }
}

const refuse = write<[id: string, problem: string, now: number, unopened: number]>({ name: 'agents.refuseTest', sql: `UPDATE agent_tests SET state='failed',problem=?2,finished_at=?3
  WHERE id=?1 AND state='waiting' AND (?4 OR NOT (${USABLE('login_id', '(SELECT l.sealed_name FROM logins l WHERE l.id=login_id)', 'version', '?3')}))` });
/** Ends a waiting test whose login did not open, or may no longer be handed out. */
export const refuseTest = (id: string, problem: string, unopened: boolean, now: number): Bound => refuse.bind(id, problem, now, Number(unopened));

const cancel = write<[id: string, problem: string, now: number]>({ name: 'agents.cancelTest', sql:
  `UPDATE agent_tests SET state='failed',approve=NULL,problem=?2,finished_at=?3,
    cost_usd=CASE WHEN done='[]' OR (sign_in=1 AND instr(done,'"login"')=0) THEN 0 ELSE cost_usd END WHERE id=?1 AND state IN ('waiting','running')` });
/** Ends a test nobody wants any more. A runner on it is told so at its next report, and goes back to work.
 * One that had not asked a model anything, as while a sign-in waits for approval, costs nothing. */
export const cancelTest = (id: string, problem: string, now: number): Bound => cancel.bind(id, problem, now);

const NOT_HELD = refusalCode('agent_test_not_held');
const holds = assertion<[id: string, runner: string, now: number]>({ name: 'agents.testHeld', refusal: NOT_HELD, when: `EXISTS (SELECT 1 FROM agent_tests WHERE id=?1 AND runner_id=?2 AND state='running' AND ends_at>?3)` });
const tell = write<[id: string, done: string, state: string, approve: string | null, problem: string | null, ends: number, finished: number | null, cost: number | null]>({ name: 'agents.reportTest', sql:
  `UPDATE agent_tests SET done=?2,state=?3,approve=?4,problem=?5,ends_at=?6,finished_at=?7,cost_usd=COALESCE(?8,cost_usd) WHERE id=?1` });
export interface TestProgress { done: readonly TestStep[]; state: 'running' | 'worked' | 'failed'; approve: string | null; problem: string | null; endsAt: number; costUsd: number | null }
/** False where this runner no longer holds the test, which then changes nothing. */
export async function reportTest(db: RelationalStore, id: string, runner: string, progress: TestProgress, now: number, settled: readonly Bound[]): Promise<boolean> {
  try {
    await commit(db, holds.bind(id, runner, now), tell.bind(id, JSON.stringify(progress.done), progress.state, progress.approve, progress.problem, progress.endsAt,
      progress.state === 'running' ? null : now, progress.costUsd), ...settled);
    return true;
  } catch (error) {
    if (refused(error, NOT_HELD)) return false;
    throw error;
  }
}

const extend = write<[login: string, until: number]>({ name: 'agents.keepDraft', sql:
  'UPDATE logins SET draft_until=MAX(?2,COALESCE(draft_until,0)),removed_at=NULL WHERE id=?1 AND (draft_until IS NOT NULL OR removed_at IS NOT NULL)' });
/** A login no list has yet, or has any more, can be saved for the full time from when a test found it working. */
export const keepDraft = (login: string, now: number): Bound => extend.bind(login, now + DRAFT_LOGIN_MS);

const overdue = write<[now: number, unanswered: string, notReached: string]>({ name: 'agents.endOverdueTests', sql:
  `UPDATE agent_tests SET state='failed',approve=NULL,problem=CASE WHEN ${NOT_REACHED('agent_tests')} THEN ?3 ELSE ?2 END||agent,finished_at=ends_at WHERE state IN ('waiting','running') AND ends_at<=?1` });
const old = write<[cut: number]>({ name: 'agents.sweepTests', sql: `DELETE FROM agent_tests WHERE created_at<=?1 AND state IN ('worked','failed')` });
/** Ends tests nobody answered, each with the reason its agent's name completes, and forgets those older than the budget looks back. */
export const sweepTests = (now: number, reasons: { unanswered: string; notReached: string }): Bound[] => [overdue.bind(now, reasons.unanswered, reasons.notReached), old.bind(now - BUDGET_WINDOW_MS)];
