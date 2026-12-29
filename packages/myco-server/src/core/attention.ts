import { unreadableSecrets } from './capture-mask.js';
import { scheduleLeaves, scheduledTasks } from './schedule-rules.js';
/**
 * Needs you: what on this Deployment an administrator should act on, now.
 *
 * Each item is a kind, a tone and the numbers its words need, never prose: the dashboard words it. Rules read current
 * state or a bounded record of observed refusals:
 *
 * - the last backup is older than twice its interval, or there is none while automatic backups are configured;
 * - a task's runs failed, no later run of that task completed in that Project, and the Project still has
 *   that work turned on;
 * - runs a worker claimed ended without the agent's account of its steps (`report_without_audit`), with how many
 *   runs ended in all, so the rate is read where it is said;
 * - the search index is behind: text has waited for it longer than `SEARCH_BEHIND_MS`, or its updates have failed
 *   for that long with no success after them;
 * - transcripts the current parser stopped on a fault;
 * - sessions whose transcript was read within `SET_ASIDE_LOOKBACK_MS` and whose reads set conversation records aside, any number;
 * - runs held longer than `CAPABILITY_HOLD_MS` for a capability no worker reports;
 * - runs are queued for a worker and no worker has been heard from lately;
 * - automatic work that needs an agent has waited while runners are in contact and none can run it, or moved to a
 *   later agent on a runner because the first cannot run (`agent-attention.ts`);
 * - an access key expires within `ACCESS_KEY_NOTICE_MS`;
 * - the database would reach its limit within `STORAGE_NOTICE_DAYS` at the rate it grows, or has reached it;
 * - the schema the store holds is not the one this server expects.
 * - session reads were refused for inconsistent saved sources within the outcome window.
 * - quick jobs are held: the chosen bundled provider is not one Myco offers, or its key cannot answer;
 * - a decision model provider is held, whether or not Myco asks it again by itself, and for a removed key only within
 *   the outcome window;
 * - a background job of this server has failed `JOB_FAILURES_NOTICED` times in a row over at least `JOB_FAILING_MS`;
 * - the server placed people in projects, whatever it found, and no administrator has said that is reviewed;
 * - a person's machine holds work for a Project they are not in, and nobody has added them or dismissed it.
 *
 * A failure Myco tries again by itself says so in `retrying`, decided from recorded state by the admission the work
 * itself passes (`failuresRetrying`), or a repository failure that is not a settings one.
 * Needs you lists only items with no retry left; the rest belong with Myco's work as stuck or failing.
 *
 * A rule whose read fails is named in `unavailable` and the others still answer, so one unreadable fact never hides
 * the rest, and an empty list with nothing unavailable means nothing needs anyone.
 */
import { interruptedEndings } from '../db/runs/interruptions.js';
import { failureReasons } from '../db/runs/outcomes.js';
import { WORK_TASKS } from '../db/runs/run-output.js';
import { repositoryFailureStreaks, type RepositoryFailureStreak } from '../db/runs/repository-failures.js';
import { projectRepositoryNeeded, repositoriesNeeded } from '../read/repository-requirements.js';
import type { ProjectKey } from '../read/scope.js';
import type { ServerEnv } from './adapters.js';
import { CAPABILITY_HOLDS } from '@goondocks/myco-shared/run-holds';
import { MAP_TASK } from '@goondocks/myco-shared/canopy';
import { SERVER_SCHEMA_VERSION } from '../constants.js';
import { heldPeople, type HeldPerson } from '../db/identity/held-people.js';
import { membersInNoProject, placementSummary } from '../db/identity/placement-review.js';
import { statusMetadata, type StatusMetadata } from '../db/documents/failure-head.js';
import { memberNamingFailures, type MemberNamingFailure } from '../db/meta/member-naming-failure.js';
import { OUTCOME_LOOKBACK_MS } from './attention-state.js';
import { auditFailures, capabilityHolds, failingOutcomes, readUpkeep, runsAwaitingWorker, type OutcomeKind } from '../read/work.js';
import { RUN_CLOSE_RULES } from './run-postconditions.js';
import { stoppedTranscripts } from '../ingest/parse.js';
import { setAsideSessions } from '../db/documents/set-aside.js';
import { searchBacklog } from '../db/search/blob-index.js';
import { lastWorkerContactAt, CONTACT_RECENT_MS } from './worker-contacts.js';
import { readAgentAttention, type AgentTookOverItem, type AgentWorkStoppedItem } from './agent-attention.js';
import { grantsExpiringBy } from '../auth/grants.js';
import { scheduledIntervalHours } from './recovery-schedule.js';
import { within } from './recovery-inventory.js';
import { RUNTIME_SERVED_TASKS } from './worker-selection.js';
import { provisionedHarnessAttention, type HarnessAttentionFact } from './harness-health.js';
import { stuckRunBodies, type StuckRunBody } from '../db/runs/body-failures.js';
import { failuresRetrying, repositoryFailuresRetrying } from './outcome-retry.js';
import type { StorageAnswer, StorageNotice, StorageSummary } from '@goondocks/myco-shared/storage-contract';
import { readStorage, storageNotice, storageSummary } from './storage-report.js';
import { quickJobsHold } from './completion/configured-provider.js';
import type { DeploymentTarget, QuickJobsHold } from '@goondocks/myco-shared/settings-contract';
import { jobArea, keyDecisionHold, membershipUpgradePhase, type DecisionHold, type DecisionProvider, type JobArea } from '@goondocks/myco-shared/vocabulary';
import { heldDecisionProviders } from './decision/decisions.js';
import { jobFailures, type JobFailureRow } from '../db/maintenance/job-failures.js';
import { jobAreaOf } from './jobs.js';
import { STORED_FILES, STORED_FILES_NOTICED } from './stored-files.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** How long text may wait for the search index, or its updates keep failing, before the index counts as behind. */
export const SEARCH_BEHIND_MS = 30 * MINUTE_MS;
/** How far back a transcript read may lie and still name its session for records it set aside. */
export const SET_ASIDE_LOOKBACK_MS = 7 * DAY_MS;
/** How long a run may wait for a worker capability no worker reports before it needs someone. */
export const CAPABILITY_HOLD_MS = 30 * MINUTE_MS;
/** How far ahead an access key's expiry is announced. */
export const ACCESS_KEY_NOTICE_MS = 7 * DAY_MS;
/** A job's failures in a row, and the time they span, before it needs someone: one bad minute clears itself. */
export const JOB_FAILURES_NOTICED = 3;
export const JOB_FAILING_MS = 30 * MINUTE_MS;
/** How long the recovery producer is given to say what its last attempt did. */
const PRODUCER_STATUS_MS = 5_000;

/** The tasks whose runs owe an audit. */
const AUDITED_TASKS: readonly string[] = Object.entries(RUN_CLOSE_RULES).filter(([, rule]) => rule.audited === true).map(([task]) => task);

export type AttentionItem =
  | ({ kind: 'repository_preparation_failed'; tone: 'warn'; retrying: boolean } & RepositoryNotice)
  | { kind: 'repository_missing'; tone: 'warn'; projectId: string; codeMap?: boolean }
  | { kind: 'backup_overdue'; tone: 'warn'; lastBackupAt: number | null; intervalHours: number }
  | ({ kind: 'storage_filling'; tone: 'warn' | 'bad' } & StorageNotice)
  | { kind: 'outcome_failed'; tone: 'bad'; projectId: string; outcome: OutcomeKind; task: string; failures: number; since: number; latestAt: number; runId: string; reason: string; retrying: boolean; interruptionMachine?: string | null; interruptionCode?: string }
  | { kind: 'runs_without_audit'; tone: 'warn'; projectId: string; runs: number; closed: number; since: number; latestAt: number; runId: string }
  | { kind: 'search_index_behind'; tone: 'warn'; pendingBlobs: number; pendingSince: number | null; failedUpdates: number; failingSince: number | null; lastSuccessAt: number | null }
  | { kind: 'transcripts_stopped'; tone: 'warn'; projectId: string; transcripts: number; latestAt: number | null; reasons: Record<string, number>; latestDiagnostic?: import('../content/transcript-diagnostic.js').ParseDiagnostic }
  | ({ kind: 'records_set_aside'; tone: 'warn' } & import('../db/documents/set-aside.js').SetAsideSessions)
  | { kind: 'runs_held_for_capability'; tone: 'warn'; capability: string; runs: number; since: number }
  | { kind: 'no_worker'; tone: 'bad'; runs: number; since: number | null; lastContactAt: number | null }
  | AgentWorkStoppedItem
  | AgentTookOverItem
  | { kind: 'access_key_expiring'; tone: 'warn'; grantId: string; projectId: string; label: string | null; expiresAt: number }
  | { kind: 'member_naming_failed'; tone: 'warn'; members: MemberNamingFailure[]; hasMore: boolean }
  | { kind: 'people_placed'; tone: 'warn'; generation: number; people: number; projects: number; unresolved: number; endedSignIns: number; endedCodes: number }
  | { kind: 'people_in_no_project'; tone: 'warn'; people: number }
  | ({ kind: 'person_held'; tone: 'warn' } & HeldPerson)
  | { kind: 'run_body_stuck'; tone: 'warn'; bodies: StuckRunBody[]; hasMore: boolean }
  | { kind: 'job_failing'; tone: 'warn'; affects: JobArea; jobs: string[]; reason: string; failures: number; since: number; latestAt: number }
  | { kind: 'stored_files_failing'; tone: 'bad'; target: DeploymentTarget; reason: string; since: number; latestAt: number }
  | { kind: 'schema_mismatch'; tone: 'bad'; expected: number; found: number | null }
  | NonNullable<Awaited<ReturnType<typeof unreadableSecrets>>>
  | { kind: 'quick_jobs_held'; tone: 'warn'; hold: QuickJobsHold }
  | { kind: 'decision_provider_held'; tone: 'warn'; provider: DecisionProvider; reason: DecisionHold; answering: DecisionProvider | null; since: number | null; needsKey: boolean }
  | { kind: 'harness_needs_repair'; tone: 'bad'; machineId: string; machineName: string | null; harness: string; state: 'binary_missing' | 'unwritable' | 'trust_required' | 'repair_failed'; action: string; since: number }
  | { kind: 'harness_capture_silent'; tone: 'warn'; machineId: string; machineName: string | null; harness: string; lastCapturedAt: number; lastMachineActivityAt: number };

type AttentionKind = AttentionItem['kind'];

export interface AttentionAnswer {
  items: AttentionItem[];
  /** The rules whose facts could not be read, so their absence from `items` says nothing. */
  unavailable: AttentionKind[];
  /** The database against its limit, from the one read its rule weighs; null when it could not be read, or for one Project. */
  storage: StorageSummary | null;
}

type Rule = { kind: AttentionKind; read: (env: ServerEnv, now: number, harnessFacts: () => Promise<HarnessAttentionFact[]>, metadata: () => Promise<StatusMetadata>, repositoryFacts: () => Promise<RepositoryNotice[]>, storage: Promise<StorageAnswer>, failures: () => Promise<JobFailureRow[]>) => Promise<AttentionItem[]> };

/** When the recovery producer's last attempt began, where it is complete. */
async function lastBackup(recovery: NonNullable<ServerEnv['recovery']>): Promise<number | null> {
  const status = await within(() => recovery.status(), PRODUCER_STATUS_MS, Date.now);
  return status.stage === 'complete' ? status.startedAt : null;
}

const RULES: readonly Rule[] = [
  {
    kind: 'repository_preparation_failed',
    read: async (env, now, _harnessFacts, _metadata, repositoryFacts) => (await repositoryFailuresRetrying(env, await repositoryFacts(), now)).map(streak => ({ kind: 'repository_preparation_failed', tone: 'warn', ...streak })),
  },
  {
    kind: 'repository_missing',
    read: async (env) => {
      const result = await repositoriesNeeded(env, { kind: 'unrestricted' });
      if (result.overflow) throw new Error('Repository notices exceed the dashboard read limit');
      return result.projects.map(requirement => ({ kind: 'repository_missing' as const, tone: 'warn' as const, ...requirement }));
    },
  },
  {
    kind: 'unreadable_secrets',
    async read(env) {
      const finding = await unreadableSecrets(env);
      return finding === null ? [] : [finding];
    },
  },
  {
    kind: 'quick_jobs_held',
    read: async (env) => {
      const hold = await quickJobsHold(env.db, env.wrappingKey, env.platform.name);
      return hold === null ? [] : [{ kind: 'quick_jobs_held', tone: 'warn', hold }];
    },
  },
  {
    kind: 'decision_provider_held',
    read: async (env, now) => {
      return (await heldDecisionProviders(env))
        .filter(({ reason, since }) => reason !== 'removed' || since === null || now - since <= OUTCOME_LOOKBACK_MS)
        .map(({ provider, reason, answering, since }) => ({ kind: 'decision_provider_held', tone: 'warn', provider, reason, answering, since, needsKey: keyDecisionHold(reason) }));
    },
  },
  {
    kind: 'schema_mismatch',
    read: async (_env, _now, _harnessFacts, metadata) => {
      const found = (await metadata()).version;
      return found === SERVER_SCHEMA_VERSION ? [] : [{ kind: 'schema_mismatch', tone: 'bad', expected: SERVER_SCHEMA_VERSION, found }];
    },
  },
  {
    kind: 'backup_overdue',
    read: async (env, now) => {
      if (env.recovery === undefined) return [];
      const intervalHours = await scheduledIntervalHours(env);
      if (intervalHours === null) return [];
      const lastBackupAt = await lastBackup(env.recovery);
      const overdue = lastBackupAt === null || now - lastBackupAt > 2 * intervalHours * HOUR_MS;
      return overdue ? [{ kind: 'backup_overdue', tone: 'warn', lastBackupAt, intervalHours }] : [];
    },
  },
  {
    kind: 'storage_filling',
    read: async (_env, now, _harnessFacts, _metadata, _repositoryFacts, storage) => {
      const notice = storageNotice(await storage, now);
      return notice === null ? [] : [{ kind: 'storage_filling', tone: notice.reachesAt === null ? 'bad' : 'warn', ...notice }];
    },
  },
  {
    kind: 'outcome_failed',
    read: async (env, now, _harnessFacts, _metadata, repositoryFacts) => {
      const held = new Set((await repositoryFacts()).map(row => row.projectId));
      const failures = (await failingOutcomes(env.db, WORK_TASKS, now - OUTCOME_LOOKBACK_MS))
        .filter(f => !held.has(f.projectId) || f.task !== MAP_TASK);
      const keys = failures.map(f => ({ projectId: f.projectId, runId: f.latestRunId }));
      const interrupted = await interruptedEndings(env.db, keys);
      const reasons = await failureReasons(env.db, keys, true);
      const retried = await failuresRetrying(env, failures.map(f => ({ projectId: f.projectId, task: f.task, runId: f.latestRunId })), now);
      return failures.map(f => {
        const ending = interrupted.find(end => end.runId === f.latestRunId && end.projectId === f.projectId);
        return {
          ...(ending === undefined ? {} : { interruptionMachine: ending.machine, interruptionCode: ending.code }),
          kind: 'outcome_failed', tone: 'bad', projectId: f.projectId, outcome: f.kind, task: f.task,
          failures: f.failures, since: f.since, latestAt: f.latestAt, runId: f.latestRunId, reason: reasons.get(`${f.projectId}\0${f.latestRunId}`) ?? 'Myco didn’t record why.',
          retrying: retried.has(`${f.projectId}/${f.latestRunId}`),
        };
      });
    },
  },
  {
    kind: 'runs_without_audit',
    read: async (env, now) => (await auditFailures(env.db, AUDITED_TASKS, now - OUTCOME_LOOKBACK_MS)).map((f) => ({
      kind: 'runs_without_audit', tone: 'warn', projectId: f.projectId, runs: f.runs, closed: f.closed, since: f.since, latestAt: f.latestAt, runId: f.latestRunId,
    })),
  },
  {
    kind: 'search_index_behind',
    read: async (env, now) => {
      const backlog = await searchBacklog(env.db);
      const upkeep = await readUpkeep(env.db, { kind: 'unrestricted' }, now - OUTCOME_LOOKBACK_MS, now);
      const waiting = backlog.pending > 0 && backlog.oldestStoredAt !== null && now - backlog.oldestStoredAt > SEARCH_BEHIND_MS;
      const failing = upkeep.unrecovered !== null && now - upkeep.unrecovered.since > SEARCH_BEHIND_MS;
      if (!waiting && !failing) return [];
      return [{
        kind: 'search_index_behind', tone: 'warn',
        pendingBlobs: backlog.pending, pendingSince: backlog.oldestStoredAt,
        failedUpdates: upkeep.unrecovered?.runs ?? 0, failingSince: upkeep.unrecovered?.since ?? null, lastSuccessAt: upkeep.lastSuccessAt,
      }];
    },
  },
  {
    kind: 'transcripts_stopped',
    read: async (env) => (await stoppedTranscripts(env.db)).map((s) => ({
      kind: 'transcripts_stopped', tone: 'warn', projectId: s.projectId, transcripts: s.transcripts, latestAt: s.latestAt, reasons: s.reasons, ...(s.latestDiagnostic === undefined ? {} : { latestDiagnostic: s.latestDiagnostic }),
    })),
  },
  {
    kind: 'records_set_aside',
    read: async (env, now) => {
      const held = await setAsideSessions(env.db, now - SET_ASIDE_LOOKBACK_MS);
      return held.sessions === 0 ? [] : [{ kind: 'records_set_aside', tone: 'warn', ...held }];
    },
  },
  {
    kind: 'runs_held_for_capability',
    read: async (env, now) => (await capabilityHolds(env.db, CAPABILITY_HOLDS, now - CAPABILITY_HOLD_MS)).map((h) => ({
      kind: 'runs_held_for_capability', tone: 'warn', capability: h.capability, runs: h.runs, since: h.since,
    })),
  },
  {
    kind: 'no_worker',
    read: async (env, now) => {
      const waiting = await runsAwaitingWorker(env.db, RUNTIME_SERVED_TASKS);
      if (waiting.runs === 0) return [];
      const lastContactAt = await lastWorkerContactAt(env.db);
      const heard = lastContactAt !== null && now - lastContactAt <= CONTACT_RECENT_MS;
      return heard ? [] : [{ kind: 'no_worker', tone: 'bad', runs: waiting.runs, since: waiting.since, lastContactAt }];
    },
  },
  {
    kind: 'agent_work_stopped',
    read: (env, now) => readAgentAttention(env, now),
  },
  {
    kind: 'harness_needs_repair',
    read: async (_env, _now, harnessFacts) => (await harnessFacts())
      .filter((fact) => fact.kind === 'harness_needs_repair')
      .map((fact) => ({ ...fact, tone: 'bad' })),
  },
  {
    kind: 'harness_capture_silent',
    read: async (_env, _now, harnessFacts) => (await harnessFacts())
      .filter((fact) => fact.kind === 'harness_capture_silent')
      .map((fact) => ({ ...fact, tone: 'warn' })),
  },
  {
    kind: 'access_key_expiring',
    read: async (env, now) => (await grantsExpiringBy(env.db, now, now + ACCESS_KEY_NOTICE_MS)).map((g) => ({
      kind: 'access_key_expiring', tone: 'warn', grantId: g.id, projectId: g.projectId, label: g.label, expiresAt: g.expiresAt,
    })),
  },
  {
    kind: 'member_naming_failed',
    read: async (env) => {
      const page = await memberNamingFailures(env.db);
      return page.members.length === 0 ? [] : [{ kind: 'member_naming_failed', tone: 'warn', ...page }];
    },
  },
  {
    kind: 'people_placed',
    read: async (env) => {
      const { phase, dismissedAt, generation, people, projects, unresolved, endedSignIns, endedCodes } = await placementSummary(env.db);
      return phase !== membershipUpgradePhase.key.complete || dismissedAt !== null ? []
        : [{ kind: 'people_placed', tone: 'warn', generation, people, projects, unresolved, endedSignIns, endedCodes }];
    },
  },
  {
    kind: 'people_in_no_project',
    read: async (env, now) => {
      const people = await membersInNoProject(env.db, now);
      return people === 0 ? [] : [{ kind: 'people_in_no_project', tone: 'warn', people }];
    },
  },
  {
    kind: 'person_held',
    read: async (env, now) => (await heldPeople(env.db, now)).map(person => ({ kind: 'person_held', tone: 'warn', ...person })),
  },
  {
    kind: 'run_body_stuck',
    read: async (env, now) => {
      const page = await stuckRunBodies(env.db, now);
      return page.bodies.length === 0 ? [] : [{ kind: 'run_body_stuck', tone: 'warn', ...page }];
    },
  },
  {
    // One item for each thing a person notices, whatever number of jobs behind it fail.
    kind: 'job_failing',
    read: async (_env, _now, _harnessFacts, _metadata, _repositoryFacts, _storage, failures) => {
      const failing = (await failures()).filter((row) => row.failures >= JOB_FAILURES_NOTICED && row.latestAt - row.since >= JOB_FAILING_MS);
      return jobArea.values.flatMap((affects): AttentionItem[] => {
        const rows = failing.filter(({ job }) => jobAreaOf(job) === affects).sort((a, b) => b.latestAt - a.latestAt || b.failures - a.failures);
        const [latest] = rows;
        return latest === undefined ? [] : [{ kind: 'job_failing', tone: 'warn', affects, jobs: rows.map(({ job }) => job), reason: latest.reason,
          failures: Math.max(...rows.map(({ failures }) => failures)), since: Math.min(...rows.map(({ since }) => since)), latestAt: latest.latestAt }];
      });
    },
  },
  {
    kind: 'stored_files_failing',
    read: async (env, _now, _harnessFacts, _metadata, _repositoryFacts, _storage, failures) => (await failures()).filter((row) => row.job === STORED_FILES && row.failures >= STORED_FILES_NOTICED)
      .map(({ reason, since, latestAt }) => ({ kind: 'stored_files_failing', tone: 'bad', target: env.platform.name, reason, since, latestAt })),
  },
];

/** Every rule, each read on its own so one that fails is named and the rest still answer. */
export async function readAttention(env: ServerEnv, now: number): Promise<AttentionAnswer> {
  let pendingHarnessFacts: Promise<HarnessAttentionFact[]> | undefined;
  const harnessFacts = () => pendingHarnessFacts ??= provisionedHarnessAttention(env.db, now);
  let pendingMetadata: Promise<StatusMetadata> | undefined;
  const metadata = () => pendingMetadata ??= statusMetadata(env.db);
  let pendingRepositoryFacts: Promise<RepositoryNotice[]> | undefined;
  const repositoryFacts = () => pendingRepositoryFacts ??= readRepositoryAttention(env);
  const storage = readStorage(env, now);
  let pendingFailures: Promise<JobFailureRow[]> | undefined;
  const failures = () => pendingFailures ??= jobFailures(env.db);
  const settled = await Promise.allSettled(RULES.map((rule) => rule.read(env, now, harnessFacts, metadata, repositoryFacts, storage, failures)));
  const items: AttentionItem[] = [];
  const unavailable: AttentionKind[] = [];
  settled.forEach((outcome, i) => {
    if (outcome.status === 'fulfilled') items.push(...outcome.value);
    else unavailable.push(RULES[i]!.kind);
  });
  return { items, unavailable, storage: await storage.then(storageSummary, () => null) };
}

/** What one Project needs an administrator for: a repository it has not connected, and its repository failures. */
export async function readProjectAttention(env: ServerEnv, scope: ProjectKey, now: number): Promise<AttentionAnswer> {
  const requirement = await projectRepositoryNeeded(env, scope);
  const streaks = await readRepositoryAttention(env, scope.projectId);
  const failures = await repositoryFailuresRetrying(env, streaks, now);
  return {
    items: [...(requirement === null ? [] : [{ kind: 'repository_missing', tone: 'warn', ...requirement } as const]),
      ...failures.map(streak => ({ kind: 'repository_preparation_failed', tone: 'warn', ...streak } as const))],
    unavailable: [], storage: null,
  };
}

/** A repository's failure streak with when its work is next due; null while no schedule that is on starts it. */
type RepositoryNotice = Omit<RepositoryFailureStreak, 'retryAt'> & { retryAt: number | null };

/** Repository notices follow the configured normal interval unless their reason requires back-off. */
async function readRepositoryAttention(env: ServerEnv, projectId?: string): Promise<RepositoryNotice[]> {
  const failures = await repositoryFailureStreaks(env.db, projectId);
  if (failures.length === 0) return [];
  const leaves = await scheduleLeaves(env);
  const tasks = leaves.enabled ? scheduledTasks(leaves.overrides) : [];
  return failures.map(failure => {
    const schedule = tasks.find(row => row.task === failure.task)?.schedule;
    if (schedule === undefined) return { ...failure, retryAt: null };
    return failure.backoff ? failure : { ...failure, retryAt: failure.latestAt + schedule.intervalSeconds * 1000 };
  });
}
