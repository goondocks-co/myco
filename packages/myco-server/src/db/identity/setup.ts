import { MemberWriteRefused } from '../../auth/member-write-refusal.js';
import { FINISHED_SQL, IN_FLIGHT_RUN_STATUSES } from '../run-statuses.js';
import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { RUN_ID_PREFIX } from '../../constants.js';
import { SETUP_OUTPUT_EVENT_INDEX, SETUP_OUTPUT_EVENT_WHERE } from '../schema-v712.js';
import { producedSql } from '../runs/run-output.js';
import { first, read, readSet, write } from '../index.js';
import { connectedProjects } from '../github-app/project-repositories.js';
import { CAPTURE_RULE_BUNDLES } from '@goondocks/myco-shared/capture-rules-data';
import { linkedHumanAdminSql } from './ownership-policy.js';
import type { RelationalStore, ServerEnv } from '../../core/adapters.js';
import { credentialLive } from '../liveness.js';
import { applyFleetSignInAvailability } from '../runs/fleet.js';
import { readWorkerFleet } from '../../core/worker-contacts.js';
import { statedStoragePlan } from '../../core/storage-report.js';
import { harnessKeyState } from '../../core/secrets.js';
import type { AdmittedProjects, MachineScope } from '../../read/scope.js';
import { admittedStatement, bindNamed, namedStatement } from '../auth/admitted-page.js';
import { admittedProjectsBinds } from '../auth/visibility.js';
import { visibleProjectSql } from '../storage/visible-projects.js';

const SETUP_CAPTURE_CANDIDATES_PER_HARNESS = 8;
const RUN_ID_PREFIX_END = RUN_ID_PREFIX.slice(0, -1) + String.fromCharCode(RUN_ID_PREFIX.charCodeAt(RUN_ID_PREFIX.length - 1) + 1);
const SETUP_CAPTURE_HARNESS_IDS = JSON.stringify(CAPTURE_RULE_BUNDLES.map(bundle => bundle.name));

/** Steps done once for a new Deployment; a Project's repository need is raised under Needs you, not here. */
export interface SetupObservations {
  machines: { signedIn: number };
  /** Live Projects connected to a repository; null for a member, who does not set repository access up. */
  repositoriesConnected: number | null;
  /** Admins count live projects; a member's own first project is evidenced by live capture (zero or one). */
  projects: number;
  liveCapture: boolean;
  runnersReady: number | null;
  workProduced: boolean;
  /** Whether the hosted plan is stated; null where no plan limits the database, and for a member. */
  storagePlanStated: boolean | null;

  queuedWithoutRunner: boolean;
}

/** Current claims and authority gate capture; retained history alone establishes no machine's progress. */
export async function readSetupProgress(env: ServerEnv, scope: MachineScope, admitted: AdmittedProjects, now: number): Promise<SetupObservations> {
  const statements = bindNamed(scope.all ? adminSetup : memberSetup, { ...admittedProjectsBinds(admitted), now, harnesses: SETUP_CAPTURE_HARNESS_IDS,
    ...(scope.all ? {} : { member: scope.memberId }) });
  const [observations, [held], outputs] = await readSet(env.db, statements, bindNamed(queuedWork, admittedProjectsBinds(admitted)), ...(scope.all ? [producedRead.bind(now, RUN_ID_PREFIX, RUN_ID_PREFIX_END)] : []));
  const row = observations[0];
  if (row === undefined) throw new Error('Setup observations unavailable');
  // Members receive only the queue boolean, with no runner inventory or outcome history.
  const fleet = scope.all ? (await readWorkerFleet(env.db, admitted, now, true)).filter(row => row.recent && row.eligible) : [];
  if (scope.all) await applyFleetSignInAvailability(fleet, now, harnessKeyState(env.db, env.wrappingKey));
  const runnersReady = scope.all ? fleet.filter(row => row.runner !== null && row.runnerDetails?.readiness.state === 'ready').length : null;
  const produced = outputs?.[0] as { produced: number } | undefined;
  if (scope.all && produced === undefined) throw new Error('Setup work observation unavailable');
  const repositoriesConnected = scope.all ? (await connectedProjects(env.db, 0)).total : null;
  return {
    repositoriesConnected,
    machines: { signedIn: row.signed_in }, projects: scope.all ? row.projects : Number(row.live_capture === 1), liveCapture: row.live_capture === 1,
    runnersReady, workProduced: produced?.produced === 1,
    storagePlanStated: scope.all && env.storeMaintenance?.limitedBy === 'plan' ? await statedStoragePlan(env) !== null : null,

    queuedWithoutRunner: held?.queued === 1 && row.enabled_runner === 0,
  };
}

/** Whether a person who administers the Deployment has linked an account, by the canonical human-admin predicate. */
export async function readOwnerLinked(db: RelationalStore): Promise<boolean> {
  const [[row]] = await readSet(db, ownerLinkedRead.bind());
  if (row === undefined) throw new Error('Setup identity observation unavailable');
  return row.owner_linked === 1;
}

type SetupRow = { signed_in: number; projects: number; live_capture: number; enabled_runner: number };
const queuedWork = admittedStatement<{ queued: number }>('identity.setupQueued', `SELECT EXISTS (SELECT 1 FROM v CROSS JOIN agent_runs a INDEXED BY idx_agent_runs_project_live
    ON a.project_id = v.project_id AND a.status = '${runStatus.key.queued}' AND a.${IN_FLIGHT_RUN_STATUSES}) AS queued`);
function setupStatement(all: boolean) {
  const liveClaim = `EXISTS (SELECT 1 FROM member_credentials c INDEXED BY idx_member_credentials_machine
    WHERE c.machine_id = mc.machine_id AND c.member_id = mc.member_id AND ${credentialLive('c', '{now}')})`;
  const claims = `machine_claims mc INDEXED BY ${all ? 'idx_machine_claims_claimed' : 'idx_machine_claims_member'}`;
  const claimScope = all ? 'mc.claimed_at >= 0' : 'mc.member_id = {member}';
  // A member's newest captures are chosen among the Projects they may see; an administrator's are every one.
  const admitted = all ? '' : ' AND s.project_id IN (SELECT project_id FROM v)';
  // Sessions whose agent isn't a known harness don't count.
  const capture = `EXISTS (SELECT 1 FROM ${claims} WHERE ${claimScope} AND ${liveClaim}
    AND EXISTS (SELECT 1 FROM json_each({harnesses}) h WHERE EXISTS (SELECT 1 FROM (
        SELECT s.project_id, s.session_id, s.created_by_token_id FROM sessions s INDEXED BY idx_sessions_harness_live
        WHERE s.machine_id = mc.machine_id AND s.agent = h.value
          AND s.last_live_received_at IS NOT NULL AND s.last_live_received_at >= mc.claimed_at${admitted}
        ORDER BY s.last_live_received_at DESC LIMIT ${SETUP_CAPTURE_CANDIDATES_PER_HARNESS}
      ) s WHERE EXISTS (SELECT 1 FROM member_credentials source WHERE source.id = s.created_by_token_id
          AND source.member_id = mc.member_id AND source.machine_id = mc.machine_id)
        AND ${visibleProjectSql('s')}
        AND NOT EXISTS (SELECT 1 FROM session_tombstones t WHERE t.project_id = s.project_id AND t.session_id = s.session_id))))`;

  const select = `SELECT
    (SELECT COUNT(*) FROM ${claims} WHERE ${claimScope} AND ${liveClaim}) AS signed_in,
    ${all ? `(SELECT COUNT(*) FROM projects p INDEXED BY sqlite_autoindex_projects_1 WHERE p.project_id > '' AND p.archived_at IS NULL)` : '0'} AS projects,
    ${capture} AS live_capture,
    EXISTS (SELECT 1 FROM runners WHERE id > '' AND state = 'enabled') AS enabled_runner`;
  return all ? namedStatement<SetupRow>('identity.setupAdmin', select) : admittedStatement<SetupRow>('identity.setupMember', select, { archived: true });
}
const adminSetup = setupStatement(true);
const memberSetup = setupStatement(false);
const outputRun = (source: string, key: string, predicate: string) => `EXISTS (
  SELECT 1 FROM ${source} CROSS JOIN agent_runs a ON a.project_id=p.project_id AND a.id=${key}
  WHERE ${predicate} AND a.status IN (${FINISHED_SQL})
    AND COALESCE(a.completed_at,a.started_at)<=?1 AND ${producedSql('a')})`;
const producedRead = read<[number, string, string], { produced: number }>({ name: 'identity.setupProduced', sql: `SELECT EXISTS(
  SELECT 1 FROM projects p WHERE p.archived_at IS NULL AND (
    ${outputRun('spores sp INDEXED BY idx_spores_author', 'sp.author', 'sp.project_id=p.project_id AND sp.author >= ?2 AND sp.author < ?3')}
    OR ${outputRun(`agent_run_events e INDEXED BY ${SETUP_OUTPUT_EVENT_INDEX}`, 'e.run_id',
      `e.project_id=p.project_id AND ${SETUP_OUTPUT_EVENT_WHERE}`)})) AS produced` });

const ownerLinkedRead = read<[], { owner_linked: number }>({ name: 'identity.setupOwnerLinked', sql: `SELECT
    EXISTS (SELECT 1 FROM members m INDEXED BY idx_members_github_id
      WHERE m.github_id > '' AND ${linkedHumanAdminSql('m')}) AS owner_linked` });

/** Get started is complete once: an administrator's steps belong to the Deployment's own row, a member's to the member's row. */
const deploymentCompleted = read<[], { at: number | null }>({ name: 'identity.setupDeploymentCompleted',
  sql: 'SELECT setup_completed_at AS at FROM deployment_ownership WHERE id = 1' });
const memberCompleted = read<[string], { at: number | null }>({ name: 'identity.setupMemberCompleted',
  sql: 'SELECT setup_completed_at AS at FROM members WHERE id = ?1' });
// Recorded only while the viewer still holds the role the steps were observed under.
const completeDeployment = write<[viewer: string, now: number], { at: number }>({ name: 'identity.setupDeploymentComplete',
  sql: `UPDATE deployment_ownership SET setup_completed_at = COALESCE(setup_completed_at, ?2) WHERE id = 1
    AND EXISTS (SELECT 1 FROM members WHERE id = ?1 AND role = 'admin' AND revoked_at IS NULL) RETURNING setup_completed_at AS at` });
const completeMember = write<[viewer: string, now: number], { at: number }>({ name: 'identity.setupMemberComplete',
  sql: `UPDATE members SET setup_completed_at = COALESCE(setup_completed_at, ?2) WHERE id = ?1 AND role = 'member' AND revoked_at IS NULL RETURNING setup_completed_at AS at` });

/** When the viewer's Get started was first complete, or null while it never has been. */
export async function readSetupCompletion(db: RelationalStore, scope: MachineScope): Promise<number | null> {
  const row = await first(db, scope.all ? deploymentCompleted.bind() : memberCompleted.bind(scope.memberId));
  return row?.at ?? null;
}

/**
 * Records the first completion for the scope the steps were observed in; a completion already stored stands, and its time
 * is the answer. Null when the viewer no longer holds that scope's role: nothing is recorded.
 */
export async function recordSetupCompletion(db: RelationalStore, viewer: string, scope: MachineScope, now: number): Promise<number | null> {
  try {
    const row = await first(db, (scope.all ? completeDeployment : completeMember).bind(viewer, now));
    return row?.at ?? null;
  } catch (error) {
    if (error instanceof MemberWriteRefused && error.stillMember) return null;
    throw error;
  }
}
