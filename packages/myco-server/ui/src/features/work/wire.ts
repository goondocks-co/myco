import type { QueuedAgain } from '@goondocks/myco-shared/run-control';
import type { RunPayer } from '@goondocks/myco-shared/runner-fleet';
import type { HarnessStop, StoredKeyFailure } from '@goondocks/myco-shared/run-diagnostic';
import type { ExecutionProfile } from '@goondocks/myco-shared/execution-profile';
import type { RecordedIdentity, CostProvenance } from '@goondocks/myco-shared/worker-usage';
import type { StepKind, StepOutcome, UnrecognizedCount } from '@goondocks/myco-shared/worker-steps';
import type { RepositoryFailure } from '@goondocks/myco-shared/repository';
import type { RunResult } from '../today/wire';

export type RunCallPage = RunDetailAnswer['toolCallCoverage'] & { rows: RunDetailAnswer['toolCalls'] };

/**
 * The shapes Myco's work reads off the wire beyond `/api/work` (whose shapes
 * live in `features/today/wire.ts`): a page of a project's runs, one run with
 * what it read and produced, the answers to starting a task, and a project's
 * capabilities.
 *
 * The server's own declarations (`read/runs.ts`, `read/run-reads.ts`,
 * `api/harness.ts`) pull in the server's runtime modules, which this
 * dashboard's build does not carry, so the shapes are declared here and held to
 * the server's by `tests/myco-server/wire-types/work.ts`, which the tests
 * typecheck compiles. This file imports only shared accounting types, so that check can read it
 * outside the dashboard.
 */

/**
 * The machine a run ran on: its credential, the machine that credential
 * names, the machine's name, and the member whose machine it is. The server
 * names a machine only to the member it belongs to; to anyone else
 * `machineName` is null and the run reads as that member's.
 */
export interface RunWorker {
  credentialId: string;
  machineId: string | null;
  machineName: string | null;
  /** The member the machine belongs to, served to every viewer; Myco's own runtime is named Myco. Null where the server holds none. */
  member: { id: string; label: string | null } | null;
  /** The runner that ran it, by the name every member may read; null for a member's machine. */
  runner: { id: string; name: string | null } | null;
}

/** The fields Myco's work reads of a run, on a page of the list and on its detail. */
export interface RunFields {
  payment?: RunPayer;
  fallbackQueued?: boolean;
  retryKeyReason?: StoredKeyFailure;
  dryRun?: boolean;
  fleetWait?: { reason: import('@goondocks/myco-shared/runner-fleet').QueueReason; observedAt: number };
  requested: ExecutionProfile | null;
  result: RunResult | null;
  identity: RecordedIdentity;
  costProvenance: CostProvenance | null;
  provider: string | null;
  repositoryFailure?: RepositoryFailure | null;
  harnessStop?: HarnessStop | null;
  endedNote?: string | null;

  id: string;
  agentId: string;
  task: string | null;
  /** The piece of work the run's claim named, as a curation run names its cluster; null for a task that names none. */
  subject: string | null;
  status: string;
  model: string | null;
  startedAt: number | null;
  completedAt: number | null;
  tokensUsed: number | null;
  costUsd: number | null;
  costSource: string | null;
  failed: boolean;
  queuedAt: number | null;
  heldBy: string | null;
  /** Why a queued run is waiting, its holder's code, and since when; null for any other run. */
  waitReason: string | null;
  /** Which update stopped this run and what comes next; absent for any other run. */
  stoppedNote?: string;
  waitingSince: number | null;
  /** How many runs of this task wait in this Project, this one included; null while the queue is measured. */
  taskQueued: number | null;
  harness: string | null;
  worker: RunWorker | null;
  /** The member who started it by hand, `clock` or `backfill` when Myco started it on its own, null where the run names no one. */
  startedBy: string | null;
  /** The session the run's dispatch named, as a titling run's; null otherwise. */
  targetSessionId: string | null;
  /** The classifier for why a run was skipped. */
  skipReasonCode?: string | null;
  /** Why a skipped run did not run; null for any other run. */
  skipReason: string | null;
}

/** What a listed run came to: the spores it wrote and the sessions it read, as its detail counts them. */
export interface RunOutcomeCounts {
  spores: number;
  sessions: number;
  /** False when the run recorded no reads: `sessions` then counts the sessions it worked from, and 0 means no record, not "read nothing". */
  readsRecorded: boolean;
}

/** A run on a page of `GET /api/projects/{p}/runs`. */
export interface RunPageRow extends RunFields {
  outcome: RunOutcomeCounts;
}

/** A page of `GET /api/projects/{p}/runs`. */
export interface RunPage {
  readonly rows: readonly RunPageRow[];
  readonly cursor: string | null;
}

/** The fields the run panel reads of a run's detail. */
export interface RunDetailFields extends RunFields {
  canCancel: boolean;
  cancelReason: string | null;
  instruction: string | null;
  instructions: string | null;
  estimatedCostUsd: number | null;
  actualCostUsd: number | null;
  errorCode?: string | null;
  /** When the machine holding it last renewed its hold on the run; absent or null when never recorded. */
  lastRenewedAt?: number | null;
  /** Why the run failed in the reader's words, where the worker that ran it gave one. */
  errorReason?: string | null;
  /** The run was cancelled after it had saved something. */
  cancelledWithOutput?: true;
  error: string | null;
}

/** A failure the agent's account names, and how it recovered; an empty recovery is none given. */
export interface RunAuditFailure {
  what: string;
  recovery: string;
}

/** The agent's own account of a pass, as its report carried it: commands and files kept in their shaped forms. */
export interface RunAudit {
  steps: string[];
  examined: string[];
  commands: string[];
  failures: RunAuditFailure[];
  reasoning: string;
  /** How many entries past their list's bound were cut. */
  omitted: number;
}

/** One report a run filed. */
export interface RunReport {
  action: string;
  summary: string;
  details: string | null;
  /** The agent's account of the pass the report closes; null where the report carries none. */
  audit: RunAudit | null;
  createdAt: number;
}

/** One claim of a run, and what its worker's step log holds; `steps` is null where no page of the log has arrived. */
export interface RunAttempt {
  payment?: RunPayer | null;
  attemptId: string;
  claimedAt: number;
  /** Who took the attempt: a runner by name, or the member whose worker credential claimed it. */
  executor: { kind: 'runner'; runnerId: string; name: string | null } | { kind: 'legacy-worker'; memberId: string | null };
  steps: { total: number; received: number; overflow: number; unrecognized: UnrecognizedCount | null } | null;
  /** The hold its run waited under in the queue before this attempt took it; null when none was recorded. */
  waitedFor: string | null;
  /** When the stay in the queue this attempt ended began; null when the run was never queued or it was not recorded. */
  waitedSince: number | null;
  /** Why the run had gone back to the queue before this attempt; absent for a first attempt and where it was not recorded. */
  queuedAgain?: QueuedAgain;
  /** The runner's own version at the claim, as it last reported it; null where it reported none or no runner took it. */
  runnerVersion: string | null;
  /** The coding agent's version the claim reported for the harness it ran; null where it reported none. */
  agentVersion: string | null;
  /** The harness this attempt was claimed for, as its claim recorded it; null for an attempt that recorded none. */
  harness: string | null;
}

/** One step a worker observed, metadata only: its target in its shaped form, where `…` marks words not kept. */
export interface RunStep {
  seq: number;
  callId: string | null;
  kind: StepKind;
  tool: string;
  target: string | null;
  outcome: StepOutcome;
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
}

/** One page of an attempt's step log, in step order: the run's detail carries the latest attempt's first. */
export interface RunStepPage {
  attemptId: string;
  rows: RunStep[];
  cursor: string | null;
}

/** One call a run made back to the Deployment. */
export interface RunCall {
  id: number;
  status: 'success' | 'failed' | 'unknown';
  tool: string;
  op: string | null;
  durationMs: number | null;
  recordedAt: number;
  /** Present on a call the Deployment answered with a failure. */
  failure?: { code: string; message: string };
  /** Present on a route call whose answer the Deployment kept: its scalar fields. */
  result?: Readonly<Record<string, string | number | boolean>>;
}

/** A spore as a run's outcome lists it: its line, never its body. */
export interface RunSpore {
  id: string;
  observationType: string;
  status: string;
  agentLine: string | null;
  sessionId: string | null;
  createdAt: number;
}

/** A session a run read, or worked from. */
export interface RunReadSession {
  sessionId: string;
  title: string | null;
  readAt: number | null;
}

/** `GET /api/projects/{p}/runs/{r}`: the run, its reports and calls, what it read and what it produced. */
export interface RunDetailAnswer {
  run: RunDetailFields;
  reports: readonly RunReport[];
  /** The run holds more reports than the latest ones listed. */
  reportsHasMore: boolean;
  toolCalls: readonly RunCall[];
  toolCallCoverage: { total: number | null; failed: number | null; cursor: string | null };
  source: { branch: string; commit: string } | null;
  map: { revision: string; branch: string; commit: string; generatedAt: number; sourceRunId: string | null; replaced: boolean } | null;
  read: {
    sessions: readonly RunReadSession[];
    total: number;
    /** False when the run recorded no reads: the sessions are then the ones it worked from, and none listed means no record, not "read nothing". */
    recorded: boolean;
  };
  produced: { spores: { total: number; items: readonly RunSpore[] } };
  /** The run's latest claims, oldest first; `attemptCount` counts them all, 0 is a run no worker's claim recorded, and null means the count is still being built. */
  attempts: readonly RunAttempt[];
  attemptCount: number | null;
  /** The first page of the latest attempt's step log; null for a run with no recorded attempt. */
  steps: RunStepPage | null;
  /** What the run's task owes before it closes, checked against what is stored now; null for a task held to no rule. */
  outcomeEvidence: RunCloseEvidence | null;
  /** The distinct prompts Myco served the run; null for a run queued before Myco counted them. */
  servedPrompts: number | null;
  projectId: string;
}

/**
 * The evidence a run's task owes, as the server reads it now: a closing report, its account where one is owed, and
 * the row it owed or Myco's agreement with a report that there was nothing to do. A null field is not owed or not checked.
 */
export interface RunCloseEvidence {
  hasReport: boolean;
  hasAudit: boolean | null;
  artifactPresent: boolean | null;
  skipSupported: boolean | null;
  targetSessionId: string | null;
}

/** `POST /api/harness/dispatch`, answered 200: a run queued or started, or input that has not moved. */
export type DispatchAnswer = { outcome: 'unchanged' } | { runId: string; projectId: string; queued: boolean };

/** 429 from a dispatch: the member's day of this task is spent, or `perDay` is 0 and members may not start the task at all. */
export interface DailyLimitRefusal {
  error: 'daily_limit';
  task: string;
  perDay: number;
}

/** 409 from a dispatch: the capability the task needs is switched off for the project. */
export interface CapabilityOffRefusal {
  error: 'capability_off';
  capability: string;
  message: string;
}

/** 403 from a dispatch that asked a member's run to start fresh. */
export interface FreshNeedsAdminRefusal {
  error: 'fresh_needs_admin';
}

/** A place in a Project's notes the server hands back to continue a curation preview from; sent back unread. */
export type CurationContinuation = Record<string, unknown>;

/** `POST /api/harness/dispatch` with `dryRun:true` for curation, answered 200: a preview started, or why none was. */
export type CurationPreviewAnswer =
  | { outcome: 'group_found'; runId: string; projectId: string; queued: boolean; continuation: CurationContinuation | null }
  | { outcome: 'no_qualifying_group'; continuation: CurationContinuation | null; message: string }
  | { outcome: 'vectors_pending'; continuation: null; message: string };

/** One note a curation answer writes: the group members it comes from and its full text. */
export interface CurationNote {
  sources: string[];
  observation_type: string;
  agent_line: string;
  content: string;
}

/** A curation run's checked decision for its group. */
export interface CurationAnswer {
  notes: CurationNote[];
  keep: string[];
  retire: { id: string; reason: string; made_unnecessary_by: string }[];
  reason: string;
}

/** One group member as the run was offered it, and as it reads now; `current` is null once the Project no longer holds it. */
export interface CurationSource {
  id: string;
  revision: number;
  current: { revision: number; status: string; observationType: string; agentLine: string | null; content: string } | null;
}

/** `GET /api/projects/{p}/curation/answers/{r}` (admins only): a curation run's checked answer and its group's notes as they read now. */
export interface CurationAnswerRead {
  applied: boolean;
  checked: { answer: CurationAnswer } | null;
  sources: CurationSource[];
}
