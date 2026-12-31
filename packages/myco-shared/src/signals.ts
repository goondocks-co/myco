/**
 * Signals: what the server finds that a reader should know of, as every view receives it.
 *
 * A signal is a kind with the facts its words need, never prose. The server decides how each stands, what it affects and
 * which step ends it; a view words it and decides nothing.
 */
import type { PassedAgent } from './agent-work.js';
import type { OperatorTarget } from './github-app-setup.js';
import type { RepositoryFailure } from './repository.js';
import type { QueueReason, RunnerSignInSource } from './runner-fleet.js';
import type { DeploymentTarget, QuickJobsHold } from './settings-contract.js';
import type { StorageNotice, StorageSummary } from './storage-contract.js';
import type { DecisionHold, DecisionProvider, JobArea } from './vocabulary.js';

/** The lines Health answers "is the server well?" with; a signal lowers the one it affects. */
export type HealthLine = 'sessions' | 'learning' | 'runners' | 'budget' | 'database';

/** What a person can do to end a signal. */
export type SignalStep =
  | 'connect_repository' | 'try_again' | 'look_at_run' | 'open_backups' | 'make_room' | 'run_store_check' | 'finish_update'
  | 'finish_setup' | 'match_versions' | 'restore_file_storage' | 'provide_runner' | 'choose_agents' | 'choose_quick_jobs' | 'replace_key' | 'renew_access_key' | 'renew_login' | 'raise_budget'
  | 'add_to_project' | 'repair_harness' | 'check_hooks' | 'look_at_search' | 'choose_decision_model' | 'report_fault';

/**
 * How an open signal stands: a person has a step to take, Myco is repairing it, or it is told and there is nothing to
 * do. Only a signal with a step can need a person. A repair that does not work within its limit becomes that step.
 */
export type SignalStanding = { standing: 'needs_person'; step: SignalStep } | { standing: 'repairing' } | { standing: 'noted' };

/**
 * What a person may decide of a signal that needs them: have Myco repair it, leave it as it is, or turn off, for its
 * Project, the work that raises it. The server says which of these a signal offers.
 */
export const SIGNAL_CHOICES = ['approve', 'leave', 'turn_off'] as const;
export type SignalChoice = typeof SIGNAL_CHOICES[number];
/** How a repair a person approved went; `unknown` where its owner no longer knows it. */
export type RepairState = 'running' | 'worked' | 'failed' | 'unknown';

/** The decision a signal follows, or followed until it got worse. */
export interface SignalDecision { choice: SignalChoice; at: number; outcome?: RepairState }

export type OutcomeKind = 'learn' | 'title' | 'map' | 'seed' | 'card' | 'spore-curation' | 'plan-curation';

/** The facts of each kind of signal: what its words need, and what its standing is decided from. */
export interface SignalFacts {
  repository_preparation_failed: {
    projectId: string; runId: string; failure: RepositoryFailure; failures: number;
    /** When it is next due; null while Myco starts no work by itself. */
    retryAt: number | null;
    code: RepositoryFailure['code'];
    /** When its work last succeeded or its settings last changed. */
    okAt: number;
    latestAt: number; task: string; backoff: boolean; retrying: boolean;
  };
  repository_missing: { projectId: string; codeMap?: boolean };
  backup_overdue: { lastBackupAt: number | null; intervalHours: number };
  backup_failed: { attempt: number | null; form: 'staging' | 'artifact'; startedAt: number | null; failure: string | null };
  store_check: {
    check: 'optimize' | 'integrity';
    /** Whether its last finished run found a problem or did not finish. */
    state: 'findings' | 'failed';
    trigger: 'schedule' | 'owner'; startedAt: number; finishedAt: number | null; errorClass: string | null; findingCode: string | null;
    progress?: { completedTables: number; totalTables: number };
    /** Runs in a row that did not reach their end. */
    unfinished: number;
    /** A new run of it is under way, which has not settled this one. */
    rerunning: boolean;
    /** Whether it runs again by itself. */
    scheduled: boolean;
  };
  server_update: { requestId: string; release: string; outcome: 'failed' | 'retrying' | 'recovery_needed' | 'stuck'; target: OperatorTarget | null; /** Whether a machine takes update requests for this server. */ byMachine: boolean };
  storage_filling: StorageNotice;
  outcome_failed: {
    projectId: string; outcome: OutcomeKind; task: string; failures: number; since: number; latestAt: number; runId: string; reason: string;
    /** How many of the task's subjects fail: sessions, groups of notes, or the Project itself. */
    subjects: number;
    retrying: boolean;
    /** Whether a person may start this task by hand. */
    startable: boolean;
    interruptionMachine?: string | null; interruptionCode?: string;
  };
  runs_without_audit: { projectId: string; runs: number; closed: number; since: number; latestAt: number; runId: string };
  /** `count` texts that wait to be indexed, or updates in a row that failed. */
  search_index_behind: { cause: 'text_waiting' | 'updates_failing'; count: number; since: number };
  transcripts_stopped: {
    projectId: string; transcripts: number; latestAt: number | null; reasons: Record<string, number>;
    latestDiagnostic?: {
      branch: 'foreign_session_record' | 'malformed_lines' | 'event_not_stored' | 'no_progress' | 'event_refused' | 'blob_absent' | 'record_too_large' | 'scheme_unread' | 'scheme_conflict' | 'record_kind_undeclared' | 'record_source_invalid' | 'record_identity_scheme_unsupported';
      subreason?: 'kind_unsupported' | 'inline_body_required' | 'unpaired_surrogate' | 'payload_invalid' | 'incomplete_tail';
      offset: number;
      lineKind: string;
    };
  };
  records_set_aside: { sessions: number; invalidJsonRecords: number; newest: Array<{ projectId: string; sessionId: string; title: string | null }> };
  runs_held_for_capability: { capability: string; runs: number; since: number };
  /** Automatic or hand-started work that no machine has taken for a while, together where the same thing keeps the machines from it. */
  work_untaken: { reason: QueueReason; tasks: string[]; projects: number; since: number; lastContactAt: number | null };
  agent_work_stopped: { tasks: string[]; runs: number; since: number; runners: Array<{ id: string; name: string; passed: PassedAgent[] }> };
  agent_took_over: {
    runnerId: string; runnerName: string; from: string; to: string; reason: string; words: string;
    /** When the later agent began taking this work there; null where its runs go back further than the attempts read. */
    since: number | null;
    runs: number; tasks: string[]; payer: RunnerSignInSource | null;
    /** The names of the login that can't work and of the one that took over: the same agent can hold both. */
    fromLogin: string; toLogin: string;
    /** The entries of the agents list the work moved between. */
    fromEntry: string; toEntry: string;
  };
  /** A login Myco's work uses is about to end, or has. */
  login_ending: { loginId: string; login: string; agents: string[]; endsAt: number; within: 'month' | 'week' | 'ended' };
  /** The daily budget is spent, so automatic work waits until earlier spending leaves the window. */
  budget_reached: { spentUsd: number; dailyUsd: number };
  /** The next run of a task that the budget holds: until it has room, or for good where one run needs more than all of it. */
  budget_holds_work: { task: string; reason: 'budget' | 'budget_too_small'; requiredUsd: number | null; dailyUsd: number; /** Which setting of the budget holds it. */ budgetRevision: number };
  access_key_expiring: { grantId: string; projectId: string; label: string | null; expiresAt: number };
  member_naming_failed: { members: Array<{ memberId: string; errorClass: string; failures: number; lastFailedAt: number }>; hasMore: boolean };
  people_placed: { generation: number; people: number; projects: number; unresolved: number; endedSignIns: number; endedCodes: number };
  people_in_no_project: { people: number; /** Who they are, the first hundred of them. */ memberIds: string[] };
  person_held: { memberId: string; memberLabel: string | null; projectId: string; projectName: string; since: number; latestAt: number };
  run_body_stuck: { bodies: Array<{ projectId: string; runId: string; kind: string; item: number; failures: number; error: string; since: number }>; hasMore: boolean };
  /** One for each thing a person notices, with each of the server's own jobs behind it that fails, the longest failing first. */
  job_failing: { area: JobArea; jobs: Array<{ job: string; reason: string; failures: number; since: number; latestAt: number }> };
  stored_files_failing: { target: DeploymentTarget; reason: string; since: number; latestAt: number };
  /** Parts of this server that its operator has not set up, by their capability. */
  setup_incomplete: { missing: string[] };
  schema_mismatch: { expected: number; found: number | null; target: OperatorTarget | null };
  unreadable_secrets: { slots: string[]; paused: string; action: string };
  quick_jobs_held: { hold: QuickJobsHold };
  decision_provider_held: { provider: DecisionProvider; reason: DecisionHold; answering: DecisionProvider | null; since: number | null; needsKey: boolean };
  harness_needs_repair: { memberId: string | null; machineId: string; machineName: string | null; harness: string; state: 'binary_missing' | 'unwritable' | 'trust_required' | 'repair_failed'; action: string; since: number };
  harness_capture_silent: { memberId: string | null; machineId: string; machineName: string | null; harness: string; lastCapturedAt: number; lastMachineActivityAt: number };
}

export type SignalKind = keyof SignalFacts;
/** How bad it is while it is open: only worth knowing, something is not as it should be, or something does not work. */
export type SignalTone = 'info' | 'warn' | 'bad';

/** One open signal, of any kind or of the kinds named. `stops` says that what it affects does not work at all while it is open. */
export type Signal<K extends SignalKind = SignalKind> = {
  [P in K]: {
    kind: P;
    /** Tells it from every other open signal of its kind, and names it to `POST /api/signals/decisions`. */
    key: string;
    tone: SignalTone; affects: HealthLine | null; stops?: true;
    /** What a person may decide of it now; absent where there is only a step to take, or none. */
    choices?: SignalChoice[];
    /** What a decision about it would keep, as it is told here. A decision sends it back, and is refused once it is not so any more. */
    seen?: string;
    /** The capability `turn_off` turns off. */
    turnsOff?: string;
    decision?: SignalDecision;
  } & SignalStanding & SignalFacts[P]
}[K];

/** `GET /api/signals`. */
export interface SignalsAnswer {
  items: Signal[];
  /** The checks that could not be read, so their absence from `items` says nothing, each with the line it bears on. */
  unavailable: Array<{ kind: SignalKind; affects: HealthLine | null }>;
  /** The database against its limit, from the same read as its signal; null when it could not be read, or for one project. */
  storage: StorageSummary | null;
  /** When to read again although nothing announced a change: a signal may open, clear or change its standing by time alone. */
  readAgainAt?: number;
}

/** One decision, with only the facts that name its signal, as they were. */
export interface DecisionEntry {
  id: string; kind: SignalKind; key: string; facts: Record<string, unknown>; choice: SignalChoice; at: number;
  /** The project its signal is of; null for one of the server or a machine. */
  projectId: string | null;
  /** Who decided; null where their name is not known. */
  by: string | null;
  /** How the repair went, for one that was approved. */
  outcome?: RepairState;
  /** Whether it is the newest one about its signal. */
  latest: boolean;
  undone: boolean; canUndo: boolean;
}
/** `GET /api/signals/decisions`: the newest decisions, the latest first. */
export interface DecisionsAnswer {
  decisions: DecisionEntry[];
  /** When to read it again although nothing stored changed. A server of an earlier release does not say. */
  readAgainAt?: number;
}

/** What each check reads, for the line naming the checks that could not be read. It names every kind this reader knows. */
export const SIGNAL_CHECKS: Readonly<Record<SignalKind, string>> = {
  repository_missing: 'project repositories',
  repository_preparation_failed: 'repository preparation',
  backup_overdue: 'automatic backups',
  backup_failed: 'automatic backups',
  store_check: 'store checks',
  server_update: 'server updates',
  storage_filling: 'how full the database is',
  job_failing: 'the server’s own jobs',
  stored_files_failing: 'stored files',
  outcome_failed: 'Myco’s work',
  runs_without_audit: 'agents’ accounts of their work',
  search_index_behind: 'search',
  transcripts_stopped: 'transcripts',
  records_set_aside: 'records set aside',
  runs_held_for_capability: 'waiting tasks',
  work_untaken: 'machines',
  agent_work_stopped: 'agents on runners',
  agent_took_over: 'agents on runners',
  login_ending: 'logins',
  budget_reached: 'the work budget',
  budget_holds_work: 'the work budget',
  access_key_expiring: 'access keys',
  member_naming_failed: 'member names',
  run_body_stuck: 'saved run text',
  people_placed: 'who is in which project',
  people_in_no_project: 'people in no project',
  person_held: 'work held for people outside a project',
  setup_incomplete: 'the server’s own parts',
  schema_mismatch: 'the database',
  unreadable_secrets: 'stored keys',
  quick_jobs_held: 'quick jobs',
  decision_provider_held: 'decision models',
  harness_needs_repair: 'installed agents',
  harness_capture_silent: 'agent capture',
};
