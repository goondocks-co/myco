import type { StorageNotice, StorageSummary } from '@goondocks/myco-shared/storage-contract';
import type { connectRefusal, DecisionHold, DecisionProvider, JobArea } from '@goondocks/myco-shared/vocabulary';
import { type UncapturedReason } from '@goondocks/myco-shared/member-protocol';
import type { RunPayer, RunnerSignInSource } from '@goondocks/myco-shared/runner-fleet';
import type { PassedAgent } from '@goondocks/myco-shared/agent-work';
import type { ExecutionProfile } from '@goondocks/myco-shared/execution-profile';
import type { RecordedIdentity, CostProvenance } from '@goondocks/myco-shared/worker-usage';
import type { RepositoryFailure } from '@goondocks/myco-shared/repository';
import type { DeploymentTarget, QuickJobsHold } from '@goondocks/myco-shared/settings-contract';

export type { CaptureRow, MachineHarnessHealth } from '../../lib/api';

/**
 * The shapes Today reads off the wire: `/api/work`, `/api/attention`,
 * `/api/uncaptured` and its connect, the `capture` rows of `/api/status`, and
 * the fields it reads of a session and a spore listed across Projects.
 *
 * The server's own declarations (`read/work.ts`, `core/attention.ts`,
 * `read/capture.ts`, `read/catalog/sessions.ts`, `core/spores.ts`) pull in the server's
 * runtime modules, which this dashboard's build does not carry, so the shapes
 * are declared here and held to the server's by
 * `tests/myco-server/wire-types/today.ts`, which the tests typecheck compiles.
 */

/** What an outcome task produces. */
export type OutcomeKind = 'learn' | 'title' | 'map' | 'seed' | 'card' | 'spore-curation' | 'plan-curation';

export type Range = readonly [number, number] | null;

/** One Project's work of one kind over the window. */
export interface WorkOutcome {
  projectId: string;
  kind: OutcomeKind;
  task: string;
  routine?: true;
  produced: number;
  runs: Record<string, number>;
  alreadyCurrent?: number;
  cancelled?: number;
  outcome: { spores: number; sessions: number; maps: number };
  failedWithOutput: number;
  failed: number;
  handedOn?: number;
  failure: { runs: number; latestAt: number; latestRunId: string; unresolved: boolean } | null;
  latestAt: number | null;
  tokens: number;
  costUsd: number;
  runsWithoutCost: number;
  spend: { tokens: Range; costUsd: Range; durationMs: Range };
}

/** How a listed run ended, by what it produced. */
export type RunResult = 'produced' | 'unchanged' | 'failed' | 'failed_with_output' | 'cancelled';

/** One run the timeline lists: one that produced something, or one that failed. */
export interface WorkRun {
  payment?: RunPayer;
  dryRun: boolean;
  requested: ExecutionProfile | null;
  queuedAt: number | null;
  startedAt: number | null;
  completedAt: number | null;
  identity: RecordedIdentity;
  costProvenance: CostProvenance | null;
  provider: string | null;
  harness: string | null;
  model: string | null;

  id: string;
  projectId: string;
  task: string;
  kind: OutcomeKind;
  status: string;
  result: RunResult;
  at: number | null;
  outcome: { spores: number; sessions: number; maps: number };
  sessionId: string | null;
  /** `reason` is why the run failed in the reader's words, where the worker that ran it gave one. */
  failure: { fallbackQueued?: boolean; cause: string; code?: string | null; reason?: string | null; error?: string | null; repositoryFailure?: RepositoryFailure | null; source: 'report' | 'error' } | null;
  tokens: number | null;
  costUsd: number | null;
}

/** The search index's upkeep over the window. */
export interface Upkeep {
  task: string;
  lastSuccessAt: number | null;
  failedInWindow: number;
  unrecovered: { runs: number; since: number; latestFailure?: { projectId: string; runId: string; at: number; code: string | null } } | null;
}

/** `GET /api/work`. */
export interface WorkMap { projectId: string; branch: string; commit: string; generatedAt: number; sourceRunId: string; carriedForward?: boolean }

export interface WorkAnswer {
  window: { since: number; until: number };
  /** `building` while the rollups first cover history: totals are not known yet, never a partial total. */
  state: 'ready' | 'building';
  /** Full-window counts on a supported UTC window; null on any other range and while building. */
  summary: WorkOutcome[] | null;
  timeline: WorkRun[];
  hasMore: boolean;
  cursor: string | null;
  /** Each Project's current code map, whatever the window. */
  maps: WorkMap[];
  upkeep: Upkeep;
}

/** One thing an administrator should act on: a kind, a tone and the numbers its words need. */
export type AttentionItem =
  | { kind: 'repository_preparation_failed'; tone: 'warn'; projectId: string; runId: string; failure: RepositoryFailure; failures: number; /** When it is next due; null while Myco starts no work by itself. */ retryAt: number | null; latestAt: number; task: string; backoff: boolean; retrying: boolean }
  | { kind: 'repository_missing'; tone: 'warn'; projectId: string; codeMap?: boolean }
  | { kind: 'backup_overdue'; tone: 'warn'; lastBackupAt: number | null; intervalHours: number }
  | ({ kind: 'storage_filling'; tone: 'warn' | 'bad' } & StorageNotice)
  | { kind: 'outcome_failed'; tone: 'bad'; projectId: string; outcome: OutcomeKind; task: string; failures: number; since: number; latestAt: number; runId: string; reason: string; retrying: boolean; interruptionMachine?: string | null; interruptionCode?: string }
  | { kind: 'runs_without_audit'; tone: 'warn'; projectId: string; runs: number; closed: number; since: number; latestAt: number; runId: string }
  | { kind: 'search_index_behind'; tone: 'warn'; pendingBlobs: number; pendingSince: number | null; failedUpdates: number; failingSince: number | null; lastSuccessAt: number | null }
  | { kind: 'transcripts_stopped'; tone: 'warn'; projectId: string; transcripts: number; latestAt: number | null; reasons: Record<string, number>; latestDiagnostic?: {
    branch: 'foreign_session_record' | 'malformed_lines' | 'event_not_stored' | 'no_progress' | 'event_refused' | 'blob_absent' | 'record_too_large' | 'scheme_unread' | 'scheme_conflict' | 'record_kind_undeclared' | 'record_source_invalid' | 'record_identity_scheme_unsupported';
    subreason?: 'kind_unsupported' | 'inline_body_required' | 'unpaired_surrogate' | 'payload_invalid' | 'incomplete_tail';
    offset: number;
    lineKind: string;
  } }
  | { kind: 'records_set_aside'; tone: 'warn'; sessions: number; invalidJsonRecords: number; newest: Array<{ projectId: string; sessionId: string; title: string | null }> }
  | { kind: 'runs_held_for_capability'; tone: 'warn'; capability: string; runs: number; since: number }
  | { kind: 'no_worker'; tone: 'bad'; runs: number; since: number | null; lastContactAt: number | null }
  | { kind: 'agent_work_stopped'; tone: 'bad'; tasks: string[]; runs: number; since: number; runners: Array<{ id: string; name: string; passed: PassedAgent[] }> }
  | { kind: 'agent_took_over'; tone: 'warn'; runnerId: string; runnerName: string; from: string; to: string; reason: string; words: string; since: number | null; runs: number; tasks: string[]; payer: RunnerSignInSource | null;
    /** The names of the login that can't work and of the one that took over: the same agent can hold both. */
    fromLogin: string; toLogin: string }
  | { kind: 'access_key_expiring'; tone: 'warn'; grantId: string; projectId: string; label: string | null; expiresAt: number }
  | { kind: 'run_body_stuck'; tone: 'warn'; bodies: Array<{ projectId: string; runId: string; kind: string; item: number; failures: number; error: string; since: number }>; hasMore: boolean }
  | { kind: 'member_naming_failed'; tone: 'warn'; members: Array<{ memberId: string; errorClass: string; failures: number; lastFailedAt: number }>; hasMore: boolean }
  | { kind: 'people_placed'; tone: 'warn'; generation: number; people: number; projects: number; unresolved: number; endedSignIns: number; endedCodes: number }
  | { kind: 'people_in_no_project'; tone: 'warn'; people: number }
  | { kind: 'person_held'; tone: 'warn'; memberId: string; memberLabel: string | null; projectId: string; projectName: string; since: number; latestAt: number }
  | { kind: 'job_failing'; tone: 'warn'; affects: JobArea; jobs: string[]; reason: string; failures: number; since: number; latestAt: number }
  | { kind: 'stored_files_failing'; tone: 'bad'; /** What this server runs on. */ target: DeploymentTarget; reason: string; since: number; latestAt: number }
  | { kind: 'schema_mismatch'; tone: 'bad'; expected: number; found: number | null }
  | { kind: 'unreadable_secrets'; tone: 'bad'; slots: string[]; paused: string; action: string }
  | { kind: 'quick_jobs_held'; tone: 'warn'; hold: QuickJobsHold }
  | { kind: 'decision_provider_held'; tone: 'warn'; provider: DecisionProvider; reason: DecisionHold; answering: DecisionProvider | null; since: number | null; needsKey: boolean }
  | { kind: 'harness_needs_repair'; tone: 'bad'; machineId: string; machineName: string | null; harness: string; state: 'binary_missing' | 'unwritable' | 'trust_required' | 'repair_failed'; action: string; since: number }
  | { kind: 'harness_capture_silent'; tone: 'warn'; machineId: string; machineName: string | null; harness: string; lastCapturedAt: number; lastMachineActivityAt: number };

export type AttentionKind = AttentionItem['kind'];

/** Whether Myco tries an item again by itself: it belongs with Myco's work as stuck or failing, not in "Needs you". */
export const retrying = (item: AttentionItem): boolean => 'retrying' in item && item.retrying === true;

/** `GET /api/attention`. */
export interface AttentionAnswer {
  items: AttentionItem[];
  /** The rules whose facts could not be read, so their absence from `items` says nothing. */
  unavailable: AttentionKind[];
  /** The database against its limit, from the same read as its item; null when it could not be read, or for one project. */
  storage: StorageSummary | null;
}

/** Why a member's machine is not capturing a repository: outside its folders, no remote, or refused by the server. */
export type { UncapturedReason };

/** What the machine still holds of that repository's capture: all of it, no more past its cap, or none past its age. */
export type HeldState = 'held' | 'full' | 'expired';

/** One repository a member's machine is not capturing yet, as "Needs you" lists it. */
export interface UncapturedRootItem {
  machineId: string;
  /** The machine's name, to the member it belongs to alone; null to anyone else, and while it has none. */
  machineName: string | null;
  member: { id: string; label: string | null };
  rootKey: string;
  /** The repository's folder name, never a path. */
  label: string;
  remote: string | null;
  reason: UncapturedReason;
  misses: number;
  held: HeldState;
  firstSeenAt: number;
  lastSeenAt: number;
  /** The keys of the folders in `groups` that hold it; none for one asked about alone. */
  groups: string[];
  /** The folder that tells it from the other waiting repositories of its name, as a path where one name does not; null where none has its name. */
  within: string | null;
  /** The nearest folders around it, up to three, the outermost first as a path; null where its machine named none. */
  place: string | null;
}

/** Three or more waiting repositories in one folder of a machine, asked about as one. */
export interface UncapturedGroup {
  machineId: string;
  machineName: string | null;
  /** The folder, by the key its machine gave it and its name, never a path. */
  folder: { key: string; name: string };
  /** The name of the folder around it, where another in `groups` has the same name; null otherwise. */
  within: string | null;
  /** One repository in it, which a dismissal of the folder names. */
  rootKey: string;
  /** How many wait in it, and in how many work is no longer kept, over every page. */
  repositories: number;
  losing: number;
  /** How many of them have no git remote. */
  withoutRemote: number;
}

/** The folders with no git remote that wait on one machine, asked about as one. */
export interface UncapturedRemoteless {
  machineId: string;
  machineName: string | null;
  /** One of them, which a dismissal of them all names. */
  rootKey: string;
  /** How many wait, and in how many work is no longer kept, over every page. */
  repositories: number;
  losing: number;
}

/** `GET /api/uncaptured`. */
export interface UncapturedAnswer {
  items: UncapturedRootItem[];
  /** The folders that hold three or more of every repository that waits, the same on every page. */
  groups: UncapturedGroup[];
  /** The folders with no git remote, one entry a machine, the same on every page. */
  remoteless: UncapturedRemoteless[];
  /** How many repositories wait, each counted once, and in how many work is no longer kept, over every page. */
  waiting: { repositories: number; losing: number };
  /** Passed back as `cursor` for the next page; null on the last. */
  cursor: string | null;
}

/** The pages of `GET /api/uncaptured` read so far, as one list: each repository once, with the newest word on the folders and the counts. */
export type UncapturedList = Pick<UncapturedAnswer, 'items' | 'groups' | 'remoteless' | 'waiting'>;

/** `POST /api/uncaptured/{machineId}/{rootKey}/connect`: the project to join, or none for the one its remote names, or a new one. */
export interface ConnectRequest {
  projectId?: string;
}

/** Why a connect is refused, in `error`: an archived project holds its remote, another project does, or no project does and its member may not start one. */
export type ConnectRefusalCode = typeof connectRefusal.values[number];

/** A refused connect's answer: the code, with the server's words in `reason`. */
export interface ConnectRefusal {
  error: ConnectRefusalCode;
  reason: string;
}

/** `POST /api/uncaptured/{machineId}/{rootKey}/dismiss`: optionally a folder never to ask about, as its path on that machine, or as the key of one around the repository. */
export interface DismissRequest {
  folder?: string;
  folderKey?: string;
  withoutRemote?: true;
}

/** What the dismissal answers: the repository is no longer listed, and the folder rule, when given, is saved. */
export interface DismissAnswer {
  dismissed: true;
  machineId: string;
  rootKey: string;
  folder: string | null;
}

/** What the connect answers: the machine joins at a hook in the repository, within minutes. */
export interface ConnectAnswer {
  connected: true;
  machineId: string;
  rootKey: string;
  projectId: string | null;
}

/** The fields Today reads of a session listed across Projects. */
export interface TodaySession {
  projectId: string;
  sessionId: string;
  agent: string | null;
  startedAt: number | null;
  firstReceivedAt: number;
  lastReceivedAt: number;
  /** The session's last recorded activity: when its newest event happened, bounded by its receipt. */
  lastActiveAt: number;
  endedAt: number | null;
  /** When the session stops being live unless it sends more: the server's idle close past its last receipt. Null when it is not live. */
  liveUntil: number | null;
  memberId: string | null;
  memberLabel: string | null;
  runtimeLabel: string | null;
  title: string | null;
  summary: string | null;
  label: string;
  promptCount: number;
  /** When the session first sent anything in the day's window; null when nothing it sent is dated in it. */
  activeFrom?: number | null;
}

/** A page of `GET /api/sessions`. */
export interface TodaySessionPage {
  readonly rows: readonly TodaySession[];
  readonly cursor: string | null;
}

/** The fields Today reads of a spore listed across Projects. */
export interface TodaySpore {
  projectId: string;
  id: string;
  observationType: string;
  status: string;
  content: string;
  agentLine: string | null;
  /** The run, member or grant that wrote it. */
  author: string | null;
  createdAt: number;
}

/** A page of `GET /api/spores`. */
export interface TodaySporePage {
  readonly spores: readonly TodaySpore[];
  /** Whether the window holds more spores than this page. */
  readonly hasMore: boolean;
}

export type SetupStepId = 'owner' | 'sign-in' | 'machine' | 'project' | 'repository-access' | 'capture' | 'runner' | 'work' | 'storage-plan' | 'project-capture';
export interface SetupStep { id: SetupStepId; done: boolean }

/** Get started: complete once and for good, or the viewer's steps in order; a member's runner counts are redacted. */
export type SetupAnswer = { scope: SetupScope } & (
  | { complete: true; completedAt: number }
  | { complete: false; steps: SetupStep[]; viewerIsOwner: boolean; repositoriesConnected: number | null; runnerInContact: boolean | null; queuedWithoutRunner: boolean });
/** Whose Get started the answer speaks for: the Deployment's, shared by every administrator, or this member's own. */
export type SetupScope = 'deployment' | 'member';
