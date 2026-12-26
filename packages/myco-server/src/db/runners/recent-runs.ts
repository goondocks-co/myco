/**
 * One runner's recent runs, newest claim first, read from its attempts in each admitted Project, and the runner's own
 * facts: its name, state and last check-in.
 */
import type { RelationalStore } from '../../core/adapters.js';
import { runEndingSql, type RunEnding } from '../runs/run-output.js';
import { first, read, readSet } from '../index.js';
import type { AdmittedProjects } from '../../read/scope.js';
import { admittedPageSql, bindAdmitted } from '../auth/admitted-page.js';
import { slottedRead } from '../slotted-read.js';
import { runNotRetiring } from '../runs/evidence-schema.js';
import { requestedProfileValue } from '../run-profile.js';
import { attemptHarnessSql } from '../runs/attempt-harness.js';

/** One attempt this runner claimed, with the run it belongs to and how that run stands. */
export interface RunnerAttemptRow {
  /** The entry of the list this attempt was claimed under; null for one before there was a list. */
  entry_id: string | null;
  runner_payer: string | null; runner_fallback_reason: string | null; login_name: string | null; login_pays: string | null;
  attempt_id: string;
  claimed_at: number;
  project_id: string;
  project_name: string | null;
  run_id: string;
  task: string | null;
  status: string;
  completed_at: number | null;
  error_code: string | null;
  result: RunEnding | null;
  /** 1 where this attempt is the run's latest claim, so the run's status is this attempt's; 0 where a later claim took it on. */
  latest: number;
  /** The versions the attempt ran with: the runner's, as it last reported it at the claim, and the coding agent's the claim reported. */
  runner_version: string | null;
  agent_version: string | null;
  /** The harness this attempt was claimed for (from its recorded profile), the profile the run's dispatch asked for, and its recorded accounting (where its identity lives). */
  harness: string | null;
  requested_profile: string | null;
  usage_data: string | null;
}

const columns = `a.entry_id,a.runner_payer,a.runner_fallback_reason,a.login_name,a.login_pays,a.attempt_id,a.claimed_at,a.project_id,(SELECT p.name FROM projects p WHERE p.project_id=a.project_id) AS project_name,
  a.run_id,r.task,r.status,r.completed_at,r.error_code,${runEndingSql('r')} AS result,
  a.runner_version,a.agent_version,${attemptHarnessSql('a')} AS harness,${requestedProfileValue('r.')} AS requested_profile,r.usage_data,
  NOT EXISTS(SELECT 1 FROM agent_run_attempts l WHERE l.project_id=a.project_id AND l.run_id=a.run_id
    AND (l.claimed_at>a.claimed_at OR (l.claimed_at=a.claimed_at AND l.attempt_id>a.attempt_id))) AS latest`;
/**
 * Each admitted Project's next attempts of the runner, along the runner's attempts in that Project, merged newest claim
 * first by the claim, the attempt, the Project and the run. Archived Projects count: a runner's history keeps them.
 */
const attempts = (keyed: boolean) => slottedRead<RunnerAttemptRow>(`runners.recentRuns${keyed ? 'After' : ''}`, admittedPageSql({
  archived: true,
  keys: [['a.claimed_at', 'k_at'], ['a.attempt_id', 'k_attempt'], ['a.run_id', 'k_id']],
  source: `agent_run_attempts a INDEXED BY idx_runner_attempt_project WHERE a.runner_id={runner} AND a.project_id=v.project_id
    AND EXISTS(SELECT 1 FROM agent_runs r WHERE r.project_id=a.project_id AND r.id=a.run_id) AND ${runNotRetiring('a.project_id', 'a.run_id')}`,
  initial: keyed ? [`a.claimed_at<={at} AND (a.claimed_at<{at} OR (a.claimed_at={at} AND (a.attempt_id<{attempt}
      OR (a.attempt_id={attempt} AND (v.project_id<{afterProject} OR (v.project_id={afterProject} AND a.run_id<{afterId}))))))`] : [],
  range: 'descending',
  order: 'k_at DESC,k_attempt DESC,k_project DESC,k_id DESC',
  take: '{limit}',
  select: `SELECT ${columns} FROM top CROSS JOIN agent_run_attempts a ON a.project_id=top.k_project AND a.run_id=top.k_id AND a.attempt_id=top.k_attempt
    CROSS JOIN agent_runs r ON r.project_id=a.project_id AND r.id=a.run_id`,
}));
const pages = [attempts(false), attempts(true)];

/**
 * One claim's place in a runner's history. An attempt id is the claiming credential's, shared by every run that
 * credential claimed, so the run's own key settles claims made at one instant.
 */
export interface RunnerAttemptKey { claimedAt: number; attemptId: string; projectId: string; runId: string }

/** Up to `limit` of a runner's attempts in the admitted Projects, newest claim first, after `cursor` where one is given. */
export async function runnerAttempts(db: RelationalStore, admitted: AdmittedProjects, runnerId: string, limit: number, cursor?: RunnerAttemptKey): Promise<RunnerAttemptRow[]> {
  const [rows] = await readSet(db, bindAdmitted(pages[Number(cursor !== undefined)]!, admitted, { runner: runnerId, limit,
    at: cursor?.claimedAt ?? null, attempt: cursor?.attemptId ?? null, afterProject: cursor?.projectId ?? null, afterId: cursor?.runId ?? null }));
  return rows;
}

/** A runner by its id, with its latest check-in; null for a runner the Deployment never registered. */
export interface RunnerFactsRow { id: string; name: string; state: string; last_seen_at: number | null; version: string | null; offers: string | null }
const facts = read<[runner: string], RunnerFactsRow>({ name: 'runners.facts', sql: `SELECT r.id,r.name,r.state,c.last_seen_at,c.version,c.offers
  FROM runners r LEFT JOIN runner_contacts c ON c.runner_id=r.id WHERE r.id=?1` });
export const runnerFacts = (db: RelationalStore, runnerId: string): Promise<RunnerFactsRow | null> => first(db, facts.bind(runnerId));
