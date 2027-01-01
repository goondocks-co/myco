import { REMOVAL_COUNT_MAX, type ProjectRemovalStanding } from '@goondocks/myco-shared/project-removal';
import type { RelationalStore } from '../../core/adapters.js';
import { assertion, commit, first, read, refusalCode, refused, write } from '../index.js';
import { removalEndings } from '../identity/binding-endings.js';
import { revokeEveryGrant } from '../identity/grants.js';
import { endEveryMembership } from '../identity/project-memberships.js';
import { IN_FLIGHT_RUN_STATUSES } from '../run-statuses.js';
import { notTombstonedSql } from '../session-read-model.js';

/** What removed Projects are called where a record of theirs is still told, such as the cost of a run. */
const REMOVED_NAME = 'Removed project';

/** Each thing a Project must no longer hold, as the rows that would show it. A plan goes with its session; a session that never held anything is in no list and stops nothing. */
const HOLDS = {
  sessions: `SELECT 1 FROM sessions s WHERE s.project_id=?1 AND s.holds_content=1 AND ${notTombstonedSql('s')}`,
  deletions: "SELECT 1 FROM session_deletion_jobs WHERE project_id=?1 AND state='running'",
  spores: "SELECT 1 FROM spores WHERE project_id=?1 AND status='active'",
  runs: `SELECT 1 FROM agent_runs WHERE project_id=?1 AND ${IN_FLIGHT_RUN_STATUSES}`,
} as const satisfies Record<Exclude<keyof ProjectRemovalStanding, 'retiredSpores'>, string>;
const RETIRED = "SELECT 1 FROM spores WHERE project_id=?1 AND status<>'active' AND erased_at IS NULL";
const counted = (rows: string) => `(SELECT COUNT(*) FROM (${rows} LIMIT ${REMOVAL_COUNT_MAX + 1}))`;

const standing = read<[project: string], ProjectRemovalStanding & { archived: number }>({
  name: 'projectRemoval.standing',
  sql: `SELECT p.archived_at IS NOT NULL AS archived,${Object.entries(HOLDS).map(([kind, rows]) => `${counted(rows)} AS ${kind}`).join(',')},${counted(RETIRED)} AS retiredSpores
    FROM projects p WHERE p.project_id=?1 AND p.removed_at IS NULL`,
});
const NOT_REMOVABLE = refusalCode('project_not_removable');
const removable = assertion<[project: string]>({
  name: 'projectRemoval.removable', refusal: NOT_REMOVABLE,
  when: `EXISTS (SELECT 1 FROM projects WHERE project_id=?1 AND archived_at IS NOT NULL AND removed_at IS NULL)
    ${Object.values(HOLDS).map(rows => `AND NOT EXISTS (${rows})`).join(' ')}`,
});
const remove = write<[project: string, now: number, actor: string]>({
  name: 'projectRemoval.remove', sql: `UPDATE projects SET removed_at=?2,removed_by=?3,name='${REMOVED_NAME}' WHERE project_id=?1`,
});
const forget = (name: string, table: string) => write<[project: string]>({ name: `projectRemoval.${name}`, sql: `DELETE FROM ${table} WHERE project_id=?1` });
const remotes = forget('remotes', 'project_remotes');
const repository = forget('repository', 'project_repositories');
const disconnect = forget('disconnect', 'project_repository_disconnects');
const heldPeople = forget('heldPeople', 'project_held_people');
const codeMap = forget('codeMap', 'canopy_maps');
const searchQuestions = forget('searchQuestions', 'search_questions');
const searchChecks = forget('searchChecks', 'search_checks');
const searchCheckDays = forget('searchCheckDays', 'search_check_days');
const decisions = forget('decisions', 'decision_records');
const signalDecisions = forget('signalDecisions', 'signal_decisions');
const releaseTracking = forget('releaseTracking', 'project_release_provenance');
const releaseCheck = forget('releaseCheck', 'release_check_due');
const releaseUnresolved = forget('releaseUnresolved', 'release_state_unresolved');

/** What a Project still holds that would keep it, archived or not, and what would stay stored; null where there is none. */
export async function removalStanding(db: RelationalStore, projectId: string): Promise<ProjectRemovalStanding | null> {
  const row = await first(db, standing.bind(projectId));
  if (row === null) return null;
  const { archived: _, ...held } = row;
  return held;
}

/** `removed`, or why not: the Project is gone, still in use, or holds what is told. */
export type RemovalOutcome = 'removed' | 'absent' | 'not_archived' | ProjectRemovalStanding;
async function refusal(db: RelationalStore, projectId: string): Promise<RemovalOutcome> {
  const row = await first(db, standing.bind(projectId));
  if (row === null) return 'absent';
  const { archived, ...held } = row;
  return archived === 1 ? held : 'not_archived';
}

/**
 * Removes an archived Project that holds nothing any more, in one commit with the check. Everything that still names it
 * ends with it: who is in it, its access keys, the sign-ins and machine connections bound to it, its repository's address,
 * its code map, the questions its search is checked with, its release tracking, and what was decided in it and of its signals. Its id stays used, so nothing reaches another Project by it. Answers what keeps it where it is not empty.
 */
export async function removeProject(db: RelationalStore, projectId: string, actor: string, now: number): Promise<RemovalOutcome> {
  try {
    await commit(db, removable.bind(projectId),
      ...[remotes, repository, disconnect, heldPeople, codeMap, searchQuestions, searchChecks, searchCheckDays, decisions, signalDecisions, releaseTracking, releaseCheck, releaseUnresolved].map(statement => statement.bind(projectId)),
      ...endEveryMembership(projectId, actor, now), ...removalEndings(projectId, actor, now), revokeEveryGrant(projectId, actor, now),
      remove.bind(projectId, now, actor));
    return 'removed';
  } catch (error) {
    if (refused(error, NOT_REMOVABLE)) return refusal(db, projectId);
    throw error;
  }
}
