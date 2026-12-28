import { AGENT_TEST_CAPABILITY, NAMED_LOGIN_CAPABILITY, RUNNER_SIGN_IN_CAPABILITY, type TestReport } from '@goondocks/myco-shared/agents-list';
import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { memberMask } from '../member/capture-mask.js';
import { claimRefusal, runStatus, type FinishedRunStatus } from '@goondocks/myco-shared/vocabulary';
import { abortable } from '@myco/utils/abortable.js';
import { RUNNER_CONTACT_PATH, RUNNER_HAND_BACK_PATH } from './runner-routes.js';
import { runnerRequest, RUNNER_REQUEST_TIMEOUT_MS, type LateResult } from './request.js';
import { HARNESS_STOP_FEATURE } from '@goondocks/myco-shared/run-protocol';
import { resolveMycoHome } from '@myco/paths/home.js';
import { deploymentKeyFor } from '@myco/member/registry.js';
import { issueReportOrder } from '@myco/utils/order-stamp.js';
import { memberServerDialUrl } from '@myco/member/server-url.js';
import { runnerCheckIn } from '@goondocks/myco-shared/setup-guidance';
import { featureAdvertised, FEATURES_HEADER } from '@goondocks/myco-shared/member-protocol';
import { SERVER_SCHEMA_VERSION } from '@goondocks/myco-server/contract';
import { runnerAheadWords, serverCommand, serverTarget } from '@goondocks/myco-shared/server-update';
import { EFFORT_UNAPPLIED, EXECUTION_PROFILE_FEATURE, MODEL_CATALOG_FEATURE, PROFILE_OUTCOME_FEATURE, PROFILE_UNAPPLIED, parseProfileRefusal, profileSupported, type ExecutionProfile, type ProfileRefusal } from '@goondocks/myco-shared/execution-profile';
import type { RunDiagnosticCode } from '@goondocks/myco-shared/run-diagnostic';
import { repositoryFailureForVersion, runErrorDiagnostic, parseHarnessStop, type HarnessStop, parseRepositoryFailure, budgetError, classifyDiagnostic, HARNESS_NO_ENDING_ERROR, harnessStoppedError, workerFailedError, workerStartError, type WorkerFailureCode, type WorkerStartCode } from '@goondocks/myco-shared/run-text';
import { sumAttemptUsage, ExecutionAccounting } from './accounting.js';
import { WORKER_ACCOUNTING_FEATURE, WORKER_ACCOUNTING_VERSION, type ExecutionIdentity, type WorkerUsage, type WorkerExecutionAccounting } from '@goondocks/myco-shared/worker-usage';
import { WORKER_STEPS_FEATURE } from '@goondocks/myco-shared/worker-steps';
/**
 * The worker: claim one run, hold it on a lease, drive a harness, end it.
 *
 * A worker is a client of the Deployment's HTTP surface and nothing more, so a
 * worker inside the laptop server process and a worker on a machine of its own
 * run the same code against the same routes. The runner holds its own credential.
 * The harness child it starts holds a different
 * credential entirely, scoped to its one run, and reaches only the MCP surface.
 *
 * The lease is what makes a worker's disappearance survivable. It is renewed on
 * a timer through harness disposal and the terminal request, and a renewal the Deployment declines says
 * another worker holds the run now: the child is stopped and nothing is written,
 * so two workers never both report an outcome for one run.
 *
 * A machine that sleeps is a worker that disappears for as long as it sleeps,
 * so a worker claims only once its machine has stayed awake (`wake.ts`), holds
 * the machine awake until its terminal request settles where the platform allows
 * (`keep-awake.ts`), and on waking from a sleep that outlasted its lease stops
 * the harness at once rather than spend a session on a run it no longer holds.
 */
import nodeFs from 'node:fs';
const { realpathSync } = nodeFs;
import { join, dirname } from 'node:path';
import { detectHarnessesAsync, HARNESS_DETECTION_MAX_MS, harnessDetection, offerOf, stopVersionProbes, unofferedReason, withInstallationVerdicts, CODEX_HOME_NAME, WITHHELD_REASON, type DetectionMode } from './detect.js';
import { keepDiagnostic } from './diagnostic-log.js';
import { driverFor } from './drivers/registry.js';
import { STOP_GRACE_MS } from './process-group.js';
import { harnessById, HARNESSES, offerable } from './harnesses.js';
import { recoverAbandonedRunDirectories, retryPendingRunDirectoryDiscards } from './run-directory.js';
import { discardRunDir, writeRunDir } from './mcp-config.js';
import { deploymentScopedHeaders, MEMBER_PROTOCOL } from '../member/constants.js';
import type { RefreshStatus } from '../member/refresh.js';
import { RUNNER_REMOVED_CODE } from '@goondocks/myco-shared/member-protocol';
import type { RunnerRefreshStatus } from './runner-rotation.js';
import { classifyEventAnswer, rawAnswerOf, type RawAnswer } from '../member/transport.js';
import { callOutcome, failedCallsNote, type RunEvent } from './events.js';
import { KNOWLEDGE_REPOSITORY_TASKS, REPOSITORY_TASKS, REPOSITORY_PREPARATION_TIMEOUT_MS, knowledgeOnlyInstruction, parseRepositoryCheckoutSpec, REPOSITORY_FAILURE_FEATURE, LEGACY_REPOSITORY_FAILURE_FEATURE, LEGACY_REPOSITORY_PREPARATION_TIMEOUT_MS, REPOSITORY_DIGEST_TASKS, type RepositoryFailure, WORKER_CAPABILITIES, type RepositoryCheckoutSpec } from '@goondocks/myco-shared/repository';
import { prepareWorkerCheckout, RepositoryAlreadyCurrent, revokeRepositoryToken } from './repository.js';
import { holdWorkerInstance } from './instance.js';
import { RepositoryCheckoutError, type RepositoryCheckout } from './repository-checkout.js';
import { watchWake, type WakeSettle, type WakeWatch } from './wake.js';
import { modelCatalogs, type ListModels } from './catalogs.js';
import { listModels } from './models.js';
import type { KeepAwake } from './keep-awake.js';
import { StepLog } from './steps.js';
import { claimedTestOf, runAgentTest, type ClaimedTest } from './agent-test.js';
import type { RunLogin } from './events.js';
import { namedLoginOf, resolveLogin, type NamedLogin } from './run-login.js';
import { runnerLogins } from './runner-logins.js';
import { LoginInUseError, offTurn, signInTurns, SIGN_IN_TURNS_DIRNAME, type OnTurn } from './sign-in-turns.js';
import { runToolUse } from './tool-use.js';
import { deliverStepOutbox, pendingStepOutboxes, removeEmptyOutbox, STEP_OUTBOX_DIRNAME, sweepStepOutbox, writeStepOutbox, type PageDelivery } from './step-outbox.js';

/** What a claim answers: the run, the harness chosen for it, and what it runs under. */
interface ClaimedRun {
  repository?: RepositoryCheckoutSpec;
  preparationTimeoutMs?: number;
  projectId: string;
  id: string;
  task: string;
  instruction: string | null;
  /** The standing rules the Deployment handed beside the prompt, written as the run's instructions file; null where the prompt is the whole instruction. */
  instructions: string | null;
  harness: string;
  runToken: string;
  attemptId?: string;
  credentialEnv: Record<string, string>;
  /** The login the job runs on; absent where the claim names none. */
  login?: NamedLogin;
  profile?: ExecutionProfile;
  /** The run's own budget, as the Deployment decided it. The worker records it; the Deployment enforces it through the sweep. */
  timeoutSeconds: number;
}

export interface WorkerOptions {
  /** The selected reporting home; defaults to the configured member home. */
  reportHome?: string;
  /** Git executable override for a controlled checkout environment. */
  repositoryGitPath?: string;
  /** GitHub API transport for ending a checkout's token, for a controlled environment; defaults to `fetch`. */
  githubApi?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  /** Private persistent mirrors shared by this runner's attempts. */
  repositoryCacheRoot?: string;
  serverUrl: string;
  /**
   * The runner credential, read afresh on every request when provided by a reader.
   */
  token: string | (() => string | null);
  /**
   * Renews the credential `token` reads, and says what came of it: asked before
   * every request, when it is due only (`force` false), and after the
   * Deployment refuses the credential (`force` true) before that refusal is
   * taken as final. The next read of `token` presents whatever it wrote.
   */
  renew?: (force: boolean, signal?: AbortSignal) => Promise<RunnerRefreshStatus>;
  /**
   * Where this machine's worker locks live (`instance.ts`), or null for a worker
   * that shares the Deployment with nothing — a test's own server.
   */
  lockDir: string | null;
  /** Every address this worker's Deployment answers at; the worker locks each. Defaults to `serverUrl`. */
  deploymentUrls?: readonly string[];
  runRoot: string;
  /** Where each attempt's step log waits until the Deployment holds it (`step-outbox.ts`). Defaults to `.steps` inside `runRoot`. */
  stepRoot?: string;
  /** Where the words behind a failed run's coded reason are kept on this machine (`diagnostic-log.ts`); where none is named, they are kept nowhere. */
  diagnosticRoot?: string;
  /** Where the sign-ins this runner holds itself are kept (`runner-logins.ts`). Defaults to `.logins` inside `runRoot`. */
  loginRoot?: string;
  /** Only these harnesses are offered, where the caller names any. */
  only?: readonly string[];
  /** Stop after one run rather than polling forever. */
  once?: boolean;
  /** What a worker waits when the Deployment says nothing about it. Every answer carries the Deployment's own cadence, which is what a worker actually keeps. */
  pollIdleMs: number;
  /** The wait between idle polls; defaults to the abortable worker sleep. */
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  log: (line: string) => void;
  fetchImpl?: typeof fetch;
  signal: AbortSignal;
  /** Told once, when the Deployment first answers a claim: the worker is attached. */
  onAttached?: () => void;
  /**
   * Whether the program this worker runs is still the one on disk, asked before
   * each claim. False ends the worker, so the service starts the new one.
   */
  stillCurrent?: () => boolean;
  /** This machine's wall clock, which a lease's remaining time is counted down on and a sleep is noticed on. Defaults to `Date.now`. */
  clock?: () => number;
  /** How long the machine must have been awake since it last slept before this worker claims, and how far that grows. Defaults to `WAKE_SETTLE_MS` and `WAKE_SETTLE_MAX_MS`. */
  wakeSettle?: WakeSettle;
  /** Held until the terminal request settles. Nothing is held when omitted. */
  keepAwake?: KeepAwake;
  /** Lists the models of the harnesses this worker offers, for a Deployment that stores them. Defaults to each manifest's listing (`models.ts`). */
  listModels?: ListModels;
  /** The enrolled Deployment; a different authenticated contact refuses execution. */
  deploymentId?: string;
  beforeContact?: () => void;
  /** `takesWork` is whether the server serves the schema this runner needs before it may claim. */
  onContact?: (body: Record<string, unknown>, takesWork: boolean) => Promise<void>;
  /** The offer sent on a claim whose reply the Deployment acknowledged. */
  onOfferAcknowledged?: (offer: { offered: string[]; withheld: string[] }, observedAt: number) => Promise<void>;
  /** Metadata published with the runner's next authenticated contact. */
  contactBody?: () => Record<string, unknown>;
  /** Runs under the instance lock between attempts while contact continues; claims wait for completion. */
  onIdle?: (signal: AbortSignal) => Promise<'restart' | 'hold' | void>;
  /**
   * Successful lease contact keeps the local service observation current, and carries what the Deployment says to a
   * machine at work. `stop` ends the job at once and gives it back, so that `onIdle` runs next.
   */
  onLeaseRenewed?: (at: number, body: Record<string, unknown>) => Promise<'stop' | void>;
  /** The run is admitted under this executor's lease. */
  onClaim?: () => void;
  /** A driven attempt's terminal outcome was accepted by the Deployment. */
  onClaimCompleted?: () => void;
  /** The attempt is over and the runner goes on, whether or not its outcome was accepted. */
  onClaimEnded?: () => void;
  /** What a harness probe reads of a credential file. Defaults to reading it. */
  detection?: DetectionMode;
}

/** What a request needs of a worker: where, as whom, and when to give up. */
type Requester = Pick<WorkerOptions, 'reportHome' | 'serverUrl' | 'token' | 'renew' | 'fetchImpl' | 'signal'>;

/**
 * What a worker's request came back as.
 *
 * Three outcomes, acted on differently and therefore distinct: an answer the
 * worker can read, a refusal of the worker itself, and a Deployment it could not
 * reach. A refusal is repeated identically on every later request and ends the
 * attachment; an unreachable Deployment is not, and the worker keeps polling. A
 * single "no answer" for both makes a refusal indistinguishable from silence.
 */
export type WorkerAnswer =
  | { kind: 'answered'; body: Record<string, unknown>; accounting: boolean; executionProfile: boolean; profileOutcome: boolean; modelCatalog: boolean; steps: boolean; repositoryFailure?: 1 | 2; harnessStop?: boolean }
  /** `serverBehind` when the refusal is of a protocol newer than the Deployment's own. */
  | { kind: 'refused'; code: string; detail: string; serverBehind?: true }
  | { kind: 'unreachable'; detail: string; retryAfterMs?: number };

/** The credential to present now: the one given, or the one the membership holds at this moment. */
const credentialOf = (options: Requester): string | null =>
  typeof options.token === 'function' ? options.token() : options.token;

/**
 * One worker request, classified the way every other member call is.
 *
 * The headers are the member's own — bearer and protocol, and no Project, which
 * a Deployment-scoped route names none of — and the answer goes through the
 * member classifier, so a protocol window, a dead credential and a refusal all
 * arrive here as themselves rather than as an unreadable body.
 */
const NO_RUNNER: WorkerAnswer = { kind: 'refused', code: 'no_runner', detail: 'this machine no longer holds a runner credential for the Deployment' };

/** A request body already serialized, sent byte for byte as it is held. */
class SerializedBody {
  constructor(readonly text: string) {}
}

async function post(options: Requester, path: string, body: unknown, late?: LateResult<WorkerAnswer>): Promise<WorkerAnswer> {
  try {
    return await runnerRequest(signal => postWithin({ ...options, signal }, path, body), options.signal, late);
  } catch (error) {
    return { kind: 'unreachable', detail: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * A repository preparation request. When the run stops waiting while the answer is still arriving, the read may finish
 * within `REPOSITORY_ANSWER_LINGER_MS` for cleanup alone: a whole answer carrying a checkout token has that token
 * revoked, on the revoke's own deadline. An answer that does not finish in that time, or cannot be shown whole, is not
 * read as one; a token it held stays usable for at most the hour GitHub gives it, for reads of one repository.
 */
function postRepository(options: Requester & Pick<WorkerOptions, 'githubApi' | 'log'>, body: unknown): Promise<WorkerAnswer> {
  return post(options, '/worker/repository', body, {
    lingerMs: REPOSITORY_ANSWER_LINGER_MS,
    discarded: async (late) => {
      if (late.kind === 'answered') await revokeRepositoryToken(late.body, { fetchImpl: options.githubApi, log: options.log });
    },
  });
}
/** How long a repository answer still arriving may finish, for its cleanup, once the run stopped waiting for it. */
const REPOSITORY_ANSWER_LINGER_MS = 10_000;

const RUNNER_REMOVAL: WorkerAnswer = { kind: 'refused', code: RUNNER_REMOVED_CODE, detail: '' };

async function postWithin(options: Requester, path: string, body: unknown): Promise<WorkerAnswer> {
  if (await options.renew?.(false, options.signal) === RUNNER_REMOVED_CODE) return RUNNER_REMOVAL;
  options.signal.throwIfAborted();
  const token = credentialOf(options);
  if (token === null) return NO_RUNNER;
  const answer = await postAs(options, token, path, body);
  if (answer.kind !== 'refused' || answer.code !== 'unauthorized') return answer;
  const next = await afterRefusal(options, token);
  switch (next.kind) {
    case 'present': return postAs(options, next.token, path, body);
    case 'final': return answer;
    case 'gone': return NO_RUNNER;
    case 'removed': return RUNNER_REMOVAL;
    case 'wait': return { kind: 'unreachable', detail: next.detail };
  }
}

/** Renewal answers that say the refused credential is finished: nothing a later renewal asks can change it. */
const RENEWAL_FINAL: readonly RefreshStatus[] = ['unauthorized', 'terminal', 'lineage-expired', 'route-missing', 'not-due', 'non-rotating'];
/** How long a worker waits for another process holding the registry — most often a hook rotating this very credential — and how often it looks. */
export const RENEW_BUSY_WAIT_MS = 250;
export const RENEW_BUSY_ATTEMPTS = 20;

/**
 * What to do after the Deployment refused `refused`. A credential rotated
 * between the read and the request is presented as it now stands. One still
 * the same is renewed — a lapsed one rotates — and presented again when that
 * replaced it. The refusal is final only when the renewal says the credential
 * is finished; a registry another process holds is waited on, and a renewal
 * that could not be completed leaves the worker waiting rather than ended.
 */
async function afterRefusal(options: Requester, refused: string): Promise<
  { kind: 'present'; token: string } | { kind: 'final' } | { kind: 'gone' } | { kind: 'removed' } | { kind: 'wait'; detail: string }
> {
  for (let attempt = 0; ; attempt += 1) {
    const current = credentialOf(options);
    if (current === null) return { kind: 'gone' };
    if (current !== refused) return { kind: 'present', token: current };
    if (options.renew === undefined) return { kind: 'final' };
    const status = await options.renew(true, options.signal);
    const renewed = credentialOf(options);
    if (renewed === null || status === 'no-entry') return { kind: 'gone' };
    if (renewed !== refused) return { kind: 'present', token: renewed };
    if (status === RUNNER_REMOVED_CODE) return { kind: 'removed' };
    if (RENEWAL_FINAL.includes(status)) return { kind: 'final' };
    if (status !== 'busy' || attempt + 1 >= RENEW_BUSY_ATTEMPTS || options.signal.aborted) {
      return { kind: 'wait', detail: `the credential was refused and could not be renewed yet (${status})` };
    }
    await sleep(RENEW_BUSY_WAIT_MS, options.signal);
  }
}

/**
 * An identity as a Deployment that does not advertise the profile outcome reads it: without the warning it would take
 * as accounting in doubt, which would leave the run's cost unpriced.
 */
function withoutProfileOutcome(identity: ExecutionIdentity): ExecutionIdentity {
  if (identity.status === 'unknown' || identity.warnings === undefined) return identity;
  const { warnings, ...rest } = identity;
  const kept = warnings.filter((warning) => warning !== EFFORT_UNAPPLIED);
  return kept.length === 0 ? rest : { ...rest, warnings: kept };
}

async function postAs(options: Requester, token: string, path: string, body: unknown): Promise<WorkerAnswer> {
  const send = options.fetchImpl ?? fetch;
  let raw: RawAnswer;
  let accounting = false;
  let executionProfile = false;
  let profileOutcome = false;
  let modelCatalog = false;
  let steps = false;
  let repositoryFailure: 1 | 2 | undefined;
  let harnessStop = false;
  try {
    options.signal.throwIfAborted();
    const res = await send(memberServerDialUrl(new URL(path, options.serverUrl).toString()), {
      method: 'POST',
      headers: { ...deploymentScopedHeaders({ token }), 'content-type': 'application/json' },
      body: memberMask(options.reportHome, token)(body instanceof SerializedBody ? body.text : JSON.stringify(body)),
      signal: options.signal,
    });
    accounting = featureAdvertised(res.headers.get(FEATURES_HEADER), WORKER_ACCOUNTING_FEATURE);
    executionProfile = featureAdvertised(res.headers.get(FEATURES_HEADER), EXECUTION_PROFILE_FEATURE);
    profileOutcome = featureAdvertised(res.headers.get(FEATURES_HEADER), PROFILE_OUTCOME_FEATURE);
    modelCatalog = featureAdvertised(res.headers.get(FEATURES_HEADER), MODEL_CATALOG_FEATURE);
    harnessStop = featureAdvertised(res.headers.get(FEATURES_HEADER), HARNESS_STOP_FEATURE);
    repositoryFailure = featureAdvertised(res.headers.get(FEATURES_HEADER), REPOSITORY_FAILURE_FEATURE) ? 2
      : featureAdvertised(res.headers.get(FEATURES_HEADER), LEGACY_REPOSITORY_FAILURE_FEATURE) ? 1 : undefined;
    steps = featureAdvertised(res.headers.get(FEATURES_HEADER), WORKER_STEPS_FEATURE);
    raw = await rawAnswerOf(res, options.signal);
  } catch (error) {
    raw = { kind: 'transport', detail: error instanceof Error ? error.message : String(error) };
  }
  const outcome = classifyEventAnswer(raw);
  switch (outcome.class) {
    case 'acked':
      return { kind: 'answered', body: outcome.body, accounting, executionProfile, profileOutcome, modelCatalog, steps, ...(repositoryFailure ? { repositoryFailure } : {}), ...(harnessStop ? { harnessStop: true } : {}) };
    case 'protocol':
      return {
        kind: 'refused',
        code: 'protocol_version_unsupported',
        ...(outcome.serverProtocol != null && outcome.serverProtocol < MEMBER_PROTOCOL ? { serverBehind: true as const } : {}),
        detail: `this worker speaks member protocol ${MEMBER_PROTOCOL}; the Deployment speaks ${outcome.serverProtocol ?? '?'}`
          + ` and accepts nothing below ${outcome.minCompatMemberProtocol ?? '?'}`,
      };
    case 'unauthorized':
      if (outcome.runnerRemoved !== undefined) return RUNNER_REMOVAL;
      return { kind: 'refused', code: 'unauthorized', detail: 'the Deployment does not hold the credential this worker presented' };
    case 'route_missing':
      return { kind: 'refused', code: 'route_missing', detail: 'the Deployment serves no worker control plane at this address' };
    case 'retry':
      // A 200 whose body is not the shape this route answers in is a wrong
      // address rather than a passing fault: nothing the worker sends next
      // time differs, so it is a refusal. Every other retry class — 429, 503,
      // 5xx, a timeout, a dead socket — is transient and keeps the worker.
      return outcome.status === 200
        ? { kind: 'refused', code: 'malformed_answer', detail: outcome.detail }
        : { kind: 'unreachable', detail: outcome.detail, ...(outcome.retryAfterMs === undefined ? {} : { retryAfterMs: outcome.retryAfterMs }) };
    case 'slow':
      return { kind: 'unreachable', detail: outcome.detail };
    case 'parked':
    case 'refused':
    case 'reslice':
      return { kind: 'refused', code: outcome.code, detail: 'reason' in outcome ? outcome.reason : '' };
  }
}

/** What the Deployment said, when it said a positive number; the fallback otherwise. */
function waitOf(told: unknown, fallback: number): number {
  return typeof told === 'number' && Number.isFinite(told) && told > 0 ? Math.min(told, RUNNER_REQUEST_TIMEOUT_MS) : fallback;
}

/** The longest `Retry-After` a worker keeps; a Deployment asking for longer is asked again after this. */
const RETRY_AFTER_MAX_MS = 5 * 60_000;

/** The wait before asking again after an unavailable answer: `fallback`, or the Deployment's `Retry-After` where it asks for longer, to `RETRY_AFTER_MAX_MS`. */
function retryWaitOf(answer: Extract<WorkerAnswer, { kind: 'unreachable' }>, fallback: number): number {
  return answer.retryAfterMs === undefined ? fallback : Math.max(fallback, Math.min(answer.retryAfterMs, RETRY_AFTER_MAX_MS));
}

/**
 * A worker request's signal: the caller's, and a deadline of `ms`. A request
 * sent on a connection that died under it — a machine that slept, a network
 * that changed — would otherwise wait on it without end.
 */
const within = (signal: AbortSignal, ms: number): AbortSignal => AbortSignal.any([signal, AbortSignal.timeout(ms)]);

/**
 * When a lease lapses, counted on this machine's clock: the instant the request
 * that won or renewed it was sent, plus the lease the Deployment said it
 * granted from receiving it. Both ends are this machine's, so a clock set apart
 * from the Deployment's moves neither, and the Deployment granted its lease no
 * earlier than the request was sent, so the count never outlasts the lease. A
 * Deployment that states no lease leaves the deadline unknown, and the renewal
 * answer alone decides.
 */
const leaseDeadline = (sentAt: number, leaseMs: unknown): number =>
  typeof leaseMs === 'number' && Number.isFinite(leaseMs) && leaseMs > 0 ? sentAt + leaseMs : Number.POSITIVE_INFINITY;

/** How often a test's ending is sent to a Deployment that can't be reached. */
const TEST_REPORT_ATTEMPTS = 5;

/** What a worker keeps only until a Deployment tells it otherwise, which is on its first answer. */
const DEFAULT_HEARTBEAT_MS = 30_000;

/** What a worker waits between claims before its first answer tells it the Deployment's own cadence. */
export { RUNNER_POLL_INTERVAL_MS as CLAIM_IDLE_POLL_MS } from './request.js';

/**
 * How long past its own budget a run's child is left alone before the worker
 * stops it.
 *
 * The worker enforces the budget the claim answered, rather than leaving it to
 * the Deployment: the Deployment's sweep fails an overrunning run on a margin of
 * its own, and a worker that waited for that would hold a harness child for
 * minutes after the run it belongs to was already lost. This grace is small for
 * the same reason — it is there for a harness finishing its last write, not for
 * a second attempt — and well under the Deployment's margin, so the worker's own
 * account of the overrun is the one that lands.
 */
const RUN_OVERRUN_GRACE_MS = 5_000;
/** The total time allowed for iterator return and repository disposal. */
const RUN_CLEANUP_TIMEOUT_MS = STOP_GRACE_MS * 3;
/** The largest delay represented by the runtime's signed 32-bit timer. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

const asRun = (value: unknown): ClaimedRun | null => {
  if (value === null || typeof value !== 'object') return null;
  const run = value as ClaimedRun;
  const named = typeof run.id === 'string' && typeof run.task === 'string' && typeof run.harness === 'string' && typeof run.runToken === 'string' && MYCO_TOKENS.run.pattern.test(run.runToken);
  if (!named || !(typeof run.instruction === 'string' || run.instruction === null)) return null;
  let repository: RepositoryCheckoutSpec | undefined;
  try { repository = run.repository === undefined ? undefined : parseRepositoryCheckoutSpec(run.repository); } catch { return null; }
  let context: { preparationTimeoutMs?: unknown } = {};
  try { if (typeof Reflect.get(value, 'runContext') === 'string') context = JSON.parse(Reflect.get(value, 'runContext')) ?? {}; } catch { /* An older claim can omit its context. */ }
  const allowance = run.preparationTimeoutMs ?? context.preparationTimeoutMs;
  if (allowance !== undefined && (typeof allowance !== 'number' || !Number.isSafeInteger(allowance) || allowance < 0)) return null;
  return { ...run, login: namedLoginOf(run.login), preparationTimeoutMs: allowance as number | undefined, repository, instructions: typeof run.instructions === 'string' ? run.instructions : null };
};

interface AttemptLease {
  readonly runnerRemoved: boolean;
  readonly deadline: number;
  readonly lost: boolean;
  signal: AbortSignal;
  /** Aborts where the job is to be stopped and given back. The lease is still held and renewed until the job has ended. */
  readonly yielding: AbortSignal;
  lose(line: string): void;
  release(): void;
}

/** Hold renewal and wake protection until the attempt's terminal request settles. */
function holdAttemptLease(options: WorkerOptions, run: ClaimedRun, heartbeatMs: number, initialDeadline: number, wake: WakeWatch): AttemptLease {
  const clock = options.clock ?? Date.now;
  const stopping = new AbortController();
  const renewals = new AbortController();
  const yielding = new AbortController();
  let deadline = initialDeadline;
  let lost = false;
  let runnerRemoved = false;
  let unreachable = false;
  let requestSequence = 0;
  let acceptedSequence = 0;
  let released = false;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let beat = wake.begin(heartbeatMs);
  const onAbort = (): void => stopping.abort();
  options.signal.addEventListener('abort', onAbort, { once: true });
  if (options.signal.aborted) onAbort();
  const losing = (line?: string): void => {
    if (lost) return;
    lost = true;
    if (line !== undefined) options.log(line);
    clearTimeout(expiryTimer);
    renewals.abort();
    stopping.abort();
  };
  const expired = (slept: boolean): void => losing(slept
    ? `this machine slept past its lease on ${run.id}; stopping the harness`
    : `the lease on ${run.id} expired; stopping the harness`);
  const scheduleExpiry = (): void => {
    clearTimeout(expiryTimer);
    if (released || lost || deadline === Number.POSITIVE_INFINITY) return;
    const remaining = deadline - clock();
    if (remaining <= 0) {
      expired(beat());
      return;
    }
    expiryTimer = setTimeout(scheduleExpiry, Math.min(remaining, MAX_TIMER_DELAY_MS));
  };
  const renew = (): void => {
    if (lost || renewals.signal.aborted) return;
    const sentAt = clock();
    const sequence = ++requestSequence;
    void post({ ...options, signal: within(renewals.signal, heartbeatMs) }, '/worker/lease', {
      projectId: run.projectId, runId: run.id, ...(run.attemptId === undefined ? {} : { attemptId: run.attemptId }),
    }).then((answer) => {
      if (renewals.signal.aborted || sequence < acceptedSequence) return;
      if (answer === RUNNER_REMOVAL) { runnerRemoved = true; losing(); return; }
      if (clock() >= deadline) { scheduleExpiry(); return; }
      if (answer.kind === 'unreachable') {
        if (!unreachable) { unreachable = true; options.log(`cannot renew the lease on ${run.id}: ${answer.detail}`); }
        return;
      }
      unreachable = false;
      if (answer.kind === 'answered' && answer.body.held === true) {
        const renewed = leaseDeadline(sentAt, answer.body.leaseMs);
        acceptedSequence = sequence;
        deadline = renewed;
        scheduleExpiry();
        void options.onLeaseRenewed?.(clock(), answer.body).then((asked) => { if (asked === 'stop') yielding.abort(); }).catch((error: unknown) => options.log(`could not record lease contact: ${error instanceof Error ? error.message : String(error)}`));
        return;
      }
      losing(answer.kind === 'refused'
        ? `the Deployment refused the lease on ${run.id}: ${answer.code}`
        : `lease lost on ${run.id}: ${typeof answer.body.reason === 'string' ? answer.body.reason : 'the Deployment no longer holds it for this worker'}`);
    }).catch((error: unknown) => {
      if (!renewals.signal.aborted) options.log(`could not renew the lease on ${run.id}: ${error instanceof Error ? error.message : String(error)}`);
    });
  };
  const releaseAwake = options.keepAwake?.() ?? (() => {});
  const heartbeat = setInterval(() => {
    const slept = beat();
    beat = wake.begin(heartbeatMs);
    if (clock() >= deadline) expired(slept);
    else renew();
  }, heartbeatMs);
  scheduleExpiry();
  wake.driving(true);
  return {
    get runnerRemoved() { return runnerRemoved; },
    get deadline() { return deadline; }, get lost() { return lost; }, signal: stopping.signal, yielding: yielding.signal, lose: losing,
    release() {
      released = true;
      clearTimeout(expiryTimer);
      clearInterval(heartbeat);
      renewals.abort();
      stopping.abort();
      options.signal.removeEventListener('abort', onAbort);
      wake.driving(false);
      releaseAwake();
    },
  };
}

function loginMissingForRun(code: RunDiagnosticCode | null, run: ClaimedRun): boolean {
  return code === 'login_missing' || (code === 'invalid_key' && Object.keys(run.credentialEnv).length === 0);
}

/**
 * Drive one claimed run to its end.
 *
 * The outcome a worker reports is whether the harness reached the end of its
 * turn. What the run actually achieved is the Deployment's to decide, from the
 * writes it can see; nothing here reads the harness's own account of its
 * success.
 */
async function drive(
  options: WorkerOptions, run: ClaimedRun, login: RunLogin | undefined, lease: AttemptLease, wake: WakeWatch, features: { steps: boolean; repositoryFailure?: 1 | 2 }, recheckLogin?: () => Promise<boolean>,
): Promise<{ status: FinishedRunStatus; error: string | null; usage?: WorkerUsage | null; identity: ExecutionIdentity; refusal?: ProfileRefusal; repositoryFailure?: RepositoryFailure; harnessStop?: HarnessStop } | { status: 'lost'; error: null } | { status: 'settled'; error: null } | { status: 'stopped'; error: null }> {
  const clock = options.clock ?? Date.now;
  // A claim answered after its own lease ran out — its answer held up by a
  // machine that slept, or a network that stalled — is another worker's run
  // already. No harness is started and nothing is written about it.
  const lapsedBeforeStart = (): { status: 'lost'; error: null } | null => {
    if (clock() < lease.deadline) return null;
    options.log(`the lease on ${run.id} lapsed before its harness started; leaving the run to the Deployment`);
    return { status: 'lost', error: null };
  };
  // A run that fails before its harness starts has no event to log it by, so it is said here.
  // Its record carries the coded reason; the worker's log says it in words.
  const failedBeforeStart = (code: WorkerStartCode, words: string, name?: string): { status: 'failed'; error: string; identity: ExecutionIdentity } => {
    options.log(`run ${run.id} failed before its harness started: ${words}`);
    return { status: 'failed', error: workerStartError(code, name), identity: { status: 'unknown', reason: 'harness_not_started' } };
  };
  const named = harnessById(run.harness);
  if (named !== null && !offerable(named)) return failedBeforeStart('harness_not_offered', `this worker does not drive ${run.harness}: ${unofferedReason(named)}`, run.harness);
  const driver = driverFor(run.harness);
  if (driver === null) return failedBeforeStart('no_driver', `no driver serves the harness ${run.harness}`, run.harness);
  if (named === null || run.profile === undefined || !profileSupported(run.profile, named.profile)) {
    return { ...failedBeforeStart('profile_unapplied', PROFILE_UNAPPLIED), refusal: { code: PROFILE_UNAPPLIED, reason: null } };
  }
  // A harness given nothing to do ends its turn at once, and a worker that
  // launched it would then report a run that did nothing as one that finished.
  // The Deployment ends such a run at the claim; a Deployment that hands one
  // out anyway is answered with the failure it would otherwise have hidden.
  if (run.instruction === null || run.instruction.trim() === '') return failedBeforeStart('no_instruction', `the Deployment supplied no instruction for this ${run.task} run`, run.task);
  const lapsed = lapsedBeforeStart();
  if (lapsed !== null) return lapsed;
  if (lease.yielding.aborted) return { status: 'stopped', error: null };

  let { scratchDir, mcpConfigPath } = writeRunDir(options.runRoot, run.id, {
    serverUrl: options.serverUrl, projectId: run.projectId, runToken: run.runToken,
  }, run.instructions, run.attemptId, run.task);

  const scratchDirs = [scratchDir];
  let previousUsage: WorkerUsage | null = null;

  const stopping = new AbortController();
  const readDeadline = new AbortController();
  let cancellationTimer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = (): void => {
    stopping.abort();
    cancellationTimer ??= setTimeout(() => readDeadline.abort(), RUN_CLEANUP_TIMEOUT_MS);
  };
  options.signal.addEventListener('abort', onAbort, { once: true });
  if (options.signal.aborted) onAbort();
  let lost = false;
  let overran = false;
  const singleAnswer = run.task === 'curate-spores';
  const preparationAllowance = run.repository !== undefined && REPOSITORY_TASKS.includes(run.task) ? (run.preparationTimeoutMs ?? REPOSITORY_PREPARATION_TIMEOUT_MS) : 0;
  const cleanupDeadline = clock() + preparationAllowance + run.timeoutSeconds * 1000 + RUN_OVERRUN_GRACE_MS + RUN_CLEANUP_TIMEOUT_MS;
  /**
   * The budget, settled by the timer rather than by the harness.
   *
   * Aborting the child is asked for, not waited on: a signal reaches the process
   * the driver started, and that process may leave a grandchild holding the same
   * standard output — a shell waiting on a sleep is enough — in which case the
   * driver's stream never ends and a worker that only read it would hold the run
   * for as long as the harness felt like living. The budget therefore ends the
   * READ as well, and the run's outcome is written from it.
   */
  let budgetReached: () => void = () => {};
  const overrunReached = new Promise<'overran'>((resolve) => { budgetReached = () => { resolve('overran'); }; });
  const budget = setTimeout(() => {
    overran = true;
    options.log(`run ${run.id} outlived its budget of ${run.timeoutSeconds}s; stopping the harness`);
    stopping.abort();
    budgetReached();
  }, preparationAllowance + run.timeoutSeconds * 1000 + RUN_OVERRUN_GRACE_MS);
  const events: RunEvent[] = [];
  // A turn that ended before the job was asked to stop is reported as it ended.
  let stopped = false;
  const onYield = (): void => {
    const last = events.at(-1);
    if (last?.kind === 'ended' && last.stop === 'end_turn') return;
    stopped = true;
    onAbort();
  };
  lease.yielding.addEventListener('abort', onYield, { once: true });
  const accounting = new ExecutionAccounting(named?.accounting.primarySources);
  // A Deployment that stores step logs is sent this attempt's; the log is kept from the harness's own events.
  const stepLog = features.steps && run.attemptId !== undefined ? new StepLog(named, clock, runDiagnosticSecrets(options, run)) : null;
  let stream: AsyncIterator<RunEvent> | undefined;
  let checkout: RepositoryCheckout | undefined;
  let failure: { code: WorkerFailureCode; words: string; repositoryFailure?: RepositoryFailure; harnessStop?: HarnessStop } | null = null;
  let preparing = false;
  let repositoryUnavailable = false;
  let alreadyCurrent = false;
  const originalInstruction=run.instruction;
  let prompt = originalInstruction;
  const prepare = async (): Promise<void> => {
    if (run.repository !== undefined && !singleAnswer && !repositoryUnavailable) {
      preparing = true;
      try {
        checkout = await prepareWorkerCheckout(run.repository, scratchDir, stopping.signal, async (input, signal) => {
          const answer = await postRepository({ ...options, signal }, { ...input, projectId: run.projectId, runId: run.id, ...(run.attemptId === undefined ? {} : { attemptId: run.attemptId }) });
          if (answer.kind !== 'answered') throw new Error(`Repository preparation failed: ${answer.detail}`);
          if (answer.body.held !== true) { lost = true; stopping.abort(); throw new Error('The repository lease is no longer held.'); }
          const repositoryFailure = parseRepositoryFailure(answer.body.repositoryFailure);
          if (repositoryFailure !== null) throw new RepositoryCheckoutError(repositoryFailure.code, typeof answer.body.error === 'string' ? answer.body.error : 'Repository access was refused.');
          if (typeof answer.body.error === 'string') throw new Error(answer.body.error);
          return answer.body;
        }, { preparationTimeoutMs: run.preparationTimeoutMs, task: run.task, gitPath: options.repositoryGitPath, digests: REPOSITORY_DIGEST_TASKS.includes(run.task), cacheRoot: options.repositoryCacheRoot ?? join(dirname(options.runRoot),'repositories'), log: options.log, fetchImpl: options.githubApi });
      } catch (error) {
        if (!KNOWLEDGE_REPOSITORY_TASKS.includes(run.task) || lost || stopping.signal.aborted) throw error;
        const unavailable = repositoryFailureForVersion(error instanceof RepositoryCheckoutError ? { code: error.failure.code } : { code: 'checkout_failed' }, features.repositoryFailure ?? 1);
        const recorded = await postRepository(options,{projectId:run.projectId,runId:run.id,attemptId:run.attemptId,unavailable});
        if (recorded.kind !== 'answered') throw new Error('Could not record unavailable repository preparation.');
        if (recorded.body.held !== true) { lost=true; stopping.abort(); throw new Error('The repository lease is no longer held.'); }
        repositoryUnavailable = true;
        prompt = knowledgeOnlyInstruction(originalInstruction);
        options.log(`run ${run.id} continues on knowledge alone: repository ${unavailable.code}`);
      }
      if (checkout !== undefined) stepLog?.within(checkout.root, resolvedPath(checkout.root));
      preparing = false;
    }
  };
  try {
    await prepare();
    stopping.signal.throwIfAborted();
    const toolUse = runToolUse(named.steps, checkout !== undefined);
    const start = () => {
      if (clock() >= lease.deadline) { lost = true; stopping.abort(); }
      stopping.signal.throwIfAborted();
      return driver.run({
        prompt, scratchDir, mcpConfigPath, mycoHome: options.reportHome, credentialEnv: run.credentialEnv, login,
        profile: run.profile,
        singleAnswer,
        sourceReadOnly: checkout !== undefined,
        sourceFilesOnly: KNOWLEDGE_REPOSITORY_TASKS.includes(run.task),
        serverToolsOnly: KNOWLEDGE_REPOSITORY_TASKS.includes(run.task) ? checkout === undefined : !REPOSITORY_TASKS.includes(run.task),
      }, stopping.signal)[Symbol.asyncIterator]();
    };
    stream = start();
    let retriedLogin = false;
    for (;;) {
      const step = await abortable(readDeadline.signal, () => Promise.race([stream!.next(), overrunReached]));
      if (step === 'overran') break;
      if (step.done === true) {
        const last = events.at(-1);
        if (!retriedLogin && recheckLogin !== undefined && named.retryFirstLoginMissing === true
          && last?.kind === 'ended' && last.stop === 'error'
          && loginMissingForRun(classifyDiagnostic(run.harness, last).code, run)
          && !events.some((event) => event.kind === 'tool_call') && !stopping.signal.aborted) {
          retriedLogin = true;
          if (last.detail !== null) keepRunDiagnostic(options, run, harnessStoppedError('error', classifyDiagnostic(run.harness, last)), last.detail);
          await runnerRequest(async () => { await stream!.return?.(); }, stopping.signal);
          if (await recheckLogin() && !stopping.signal.aborted && clock() < lease.deadline) {
            options.log(`run ${run.id}: login readiness rechecked; retrying the first ${run.harness} run once`);
            await runnerRequest(() => checkout?.dispose() ?? Promise.resolve(), stopping.signal);
            checkout = undefined;
            ({ scratchDir, mcpConfigPath } = writeRunDir(options.runRoot, run.id, {
              serverUrl: options.serverUrl, projectId: run.projectId, runToken: run.runToken,
            }, run.instructions, run.attemptId, run.task));
            scratchDirs.push(scratchDir);
            await prepare();
            previousUsage = sumAttemptUsage(previousUsage, accounting.totals);
            accounting.totals = null;
            events.length = 0;
            stream = start();
            continue;
          }
        }
        break;
      }
      stepLog?.observe(step.value);
      if (step.value.kind === 'unrecognized') continue;
      events.push(step.value);
      if (step.value.kind === 'identity') accounting.observe(step.value.identity, step.value.snapshot);
      if (step.value.kind === 'usage') {
        const { kind: _kind, ...reported } = step.value;
        accounting.usage(reported);
      }
      if (step.value.kind === 'tool_call') options.log(`run ${run.id} called ${step.value.name}: ${step.value.status === 'error' ? callOutcome(step.value) : step.value.status}`);
      if (step.value.kind === 'ended') options.log(`run ${run.id} ended ${step.value.stop}`);
      const unused = toolUse(step.value);
      if (unused !== null) {
        events.push(unused);
        options.log(`run ${run.id} stopped before using Myco’s tools`);
        stopping.abort();
        break;
      }
    }
  } catch (error) {
    if (error instanceof RepositoryAlreadyCurrent) alreadyCurrent = true;
    else failure = { code: preparing ? 'repository_unprepared' : 'worker_error', words: error instanceof Error ? error.message : String(error),
      ...(preparing ? { repositoryFailure: error instanceof RepositoryCheckoutError ? error.failure : parseRepositoryFailure({ code: 'other', summary: error instanceof Error ? error.message : String(error) }, runDiagnosticSecrets(options, run))! } : {}),
    };
  } finally {
    clearTimeout(budget);
    clearTimeout(cancellationTimer);
    options.signal.removeEventListener('abort', onAbort);
    lease.yielding.removeEventListener('abort', onYield);
    stopping.abort();
    const deadline = Math.min(cleanupDeadline, clock() + RUN_CLEANUP_TIMEOUT_MS);
    let expired = false;
    let abandon: () => void = () => {};
    const abandoned = new Promise<false>((resolve) => {
      abandon = () => {
        if (expired) return;
        expired = true;
        lost = true;
        lease.lose(`cleanup of ${run.id} exceeded its deadline or lost its lease; leaving the run to the Deployment`);
        resolve(false);
      };
    });
    const cleanupTimer = setTimeout(abandon, Math.max(0, deadline - clock()));
    lease.signal.addEventListener('abort', abandon, { once: true });
    const checkDeadline = (): void => {
      if (lease.lost || lease.signal.aborted || clock() >= deadline || clock() >= lease.deadline) abandon();
    };
    const dispose = async (work: () => Promise<unknown> | undefined): Promise<void> => {
      checkDeadline();
      const settled = Promise.resolve().then(work).then(() => true).catch((error: unknown) => {
        if (expired) options.log(`cleanup of ${run.id} failed after its attempt was abandoned: ${error instanceof Error ? error.message : String(error)}`);
        throw error;
      });
      await Promise.race([settled, abandoned]);
      checkDeadline();
    };
    try {
      try {
        await dispose(() => stream?.return?.());
      } catch (error) {
        failure ??= { code: 'worker_error', words: error instanceof Error ? error.message : String(error) };
      } finally {
        if (stepLog !== null) keepStepLog(options, run, stepLog, clock());
        try {
          await dispose(() => checkout?.dispose());
        } catch (error) {
          failure ??= { code: 'worker_error', words: error instanceof Error ? error.message : String(error) };
        } finally {
          for (const directory of scratchDirs) try { discardRunDir(directory); } catch (error) {
            const words = error instanceof Error ? error.message : String(error);
            options.log(`could not discard the attempt directory of ${run.id}: ${words}`);
            failure ??= { code: 'worker_error', words };
          }
        }
      }
    } finally {
      checkDeadline();
      clearTimeout(cleanupTimer);
      lease.signal.removeEventListener('abort', abandon);
    }
  }

  // A lost lease is decided before anything else, including an overrun: a worker
  // that no longer holds the run writes NOTHING about it, and a run that both
  // overran and changed hands belongs to whoever holds it now. Reporting the
  // overrun instead would have this worker account for a run it does not own.
  if (alreadyCurrent) return { status: 'settled', error: null };
  if (lost || lease.lost) return { status: 'lost', error: null };
  if (stopped) return { status: 'stopped', error: null };
  // A harness driven to its end with the lease held: the machine stayed up for
  // a whole run, and the settle returns to its base. A run that ended before
  // its harness started says nothing about whether the machine stays up.
  if (stream !== undefined) wake.ranThrough();
  // The budget is otherwise the outcome, whatever the harness wrote on its way
  // out: a child stopped for overrunning did not finish its turn, and a stop
  // reason it managed to emit as it died would otherwise read as one.
  const identity = accounting.identity;
  const totals = sumAttemptUsage(previousUsage, accounting.totals);
  const usage: WorkerUsage | null = identity.status === 'unknown' ? totals : {
    ...(totals ?? { inputTokens: null, outputTokens: null, costUsd: null }),
    model: identity.primary.model, ...(identity.primary.provider === undefined ? {} : { provider: identity.primary.provider }),
  };
  if (overran) return { status: 'failed', identity, usage, error: budgetError(run.timeoutSeconds) };
  if (failure !== null) {
    const error = workerFailedError(failure.code);
    keepRunDiagnostic(options, run, error, failure.words);
    return { status: 'failed', error, identity, usage, ...(failure.repositoryFailure === undefined ? {} : { repositoryFailure: failure.repositoryFailure }) };
  }
  const last = events.at(-1);
  if (last === undefined || last.kind !== 'ended') return { status: 'failed', error: HARNESS_NO_ENDING_ERROR, identity, usage };
  if (last.stop === 'end_turn') return { status: 'completed', error: failedCallsNote(events), identity, usage };
  const diagnostic = last.stop === 'error' ? classifyDiagnostic(run.harness, last) : undefined;
  const error = harnessStoppedError(last.stop, diagnostic);
  if (last.detail !== null) keepRunDiagnostic(options, run, error, last.detail);
  const refusal = last.refusal === undefined ? null : parseProfileRefusal(last.refusal);
  const harnessStop = last.stop === 'error' ? parseHarnessStop({ ...diagnostic, fields: last.fields }) : null;
  return { status: 'failed', identity, usage, error, ...(refusal === null ? {} : { refusal }), ...(harnessStop === null ? {} : { harnessStop }) };
}

function runDiagnosticSecrets(options: WorkerOptions, run: ClaimedRun): string[] {
  return [run.runToken, ...(typeof options.token === 'string' ? [options.token] : []), ...Object.values(run.credentialEnv)];
}

/** Keep what a harness or this worker said about a failed run on this machine; a log that cannot be written is said in the worker's log. */
function keepRunDiagnostic(options: WorkerOptions, run: ClaimedRun, error: string, detail: string): void {
  const root = options.diagnosticRoot;
  options.log(`run ${run.id} failed: ${error}${root === undefined ? '' : `; what was said is kept in ${root}`}`);
  keepDiagnosticWords(options, run, error, detail, runDiagnosticSecrets(options, run));
}

function keepDiagnosticWords(options: WorkerOptions, run: Pick<ClaimedRun, 'id' | 'harness'>, error: string, detail: string, secrets: string[], words = false): void {
  const root = options.diagnosticRoot;
  if (root === undefined) return;
  try {
    keepDiagnostic(root, { runId: run.id, harness: run.harness, error, detail }, (options.clock ?? Date.now)(), { secrets, words });
  } catch (error) {
    options.log(`could not keep the diagnostics of ${run.id}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Where this worker's step logs wait for the Deployment. */
const stepRootOf = (options: Pick<WorkerOptions, 'stepRoot' | 'runRoot'>): string => options.stepRoot ?? join(options.runRoot, STEP_OUTBOX_DIRNAME);

/** Sweep the whole outbox by age and size, whatever Deployment each log waits for; a fault is said in the worker's log. */
function sweepStepLogs(options: WorkerOptions): void {
  try {
    sweepStepOutbox(stepRootOf(options), (options.clock ?? Date.now)(), options.log);
  } catch (error) {
    options.log(`could not sweep the waiting step logs: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Write an attempt's step log to the outbox; a log that cannot be written is said in the worker's log. */
/** A directory as the filesystem resolves it, so a step naming it either way is read as inside it; itself where it can't be resolved. */
function resolvedPath(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

function keepStepLog(options: WorkerOptions, run: ClaimedRun, stepLog: StepLog, now: number): void {
  const { steps, overflow, unrecognized } = stepLog.result();
  try {
    writeStepOutbox(stepRootOf(options), {
      serverUrl: options.serverUrl, projectId: run.projectId, runId: run.id, attemptId: run.attemptId!, createdAt: now, steps, overflow, unrecognized,
    });
  } catch (error) {
    options.log(`could not keep the step log of ${run.id}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The refusals that say this worker may not be answered at all, rather than that a page is refused. */
const WORKER_REFUSALS: ReadonlySet<string> = new Set(['unauthorized', 'no_runner', 'protocol_version_unsupported', 'route_missing', 'malformed_answer']);

/**
 * Deliver every step log waiting for this Deployment, oldest first, where it advertises that it stores them. A page
 * the Deployment does not answer (a transport failure, a 5xx or a 429) or a refusal of the worker itself leaves its
 * log waiting for the next pass; a page the Deployment answers with a refusal ends that log, and the next is sent.
 * Returns true on a runner removal refusal.
 */
async function deliverStepLogs(options: WorkerOptions, advertised: boolean, requestMs: number): Promise<boolean> {
  if (!advertised) return false;
  let runnerRemoved = false;
  const send = async (body: string): Promise<PageDelivery> => {
    const answer = await post({ ...options, signal: within(options.signal, requestMs) }, '/worker/steps', new SerializedBody(body));
    // A page the Deployment did not answer waits; one it answered with a refusal of the page ends that log. A refusal
    // of this worker itself ends the pass and keeps the log, which the sweep bounds.
    if (answer === RUNNER_REMOVAL) { runnerRemoved = true; return 'retry'; }
    if (answer.kind === 'unreachable') return 'retry';
    if (answer.kind === 'refused') return WORKER_REFUSALS.has(answer.code) ? 'retry' : 'refused';
    return answer.body.stored === true ? 'acked' : 'refused';
  };
  const root = stepRootOf(options);
  try {
    for (const file of pendingStepOutboxes(root, options.serverUrl, options.log)) {
      if (options.signal.aborted) return false;
      if (await deliverStepOutbox(file, (options.clock ?? Date.now)(), send, options.log) === 'pending') return runnerRemoved;
    }
    removeEmptyOutbox(root, options.serverUrl);
  } catch (error) {
    // The outbox is the worker's own disk; a fault reading or writing it is said, and the next pass reads it again.
    options.log(`could not deliver the waiting step logs: ${error instanceof Error ? error.message : String(error)}`);
  }
  return runnerRemoved;
}

/** How a worker's attachment ended: what it drove, and the code it was refused with where a Deployment refused it. */
export interface WorkerOutcome {
  driven: number;
  /** The code the Deployment answered, or null when the worker was stopped or drove its one run. A worker refused here cannot claim anything. */
  refused: string | null;
  /** Set when that refusal is of a runner newer than the Deployment. */
  serverBehind?: true;
  /** Set when the program on disk changed under this worker, which stopped so the new one can start. */
  replaced?: true;
}

/**
 * Claim runs until the caller stops the worker, or until one run has been
 * driven when `once` is set.
 *
 * A refusal ends the attachment and says why. There is nothing a worker can do
 * about a credential the Deployment does not hold, a protocol it does not
 * speak, or a runner that no longer has authority — every later claim is
 * refused identically — so polling against one is an attached worker that drives
 * nothing and reports nothing. A Deployment it cannot reach is the opposite: the
 * worker keeps polling, and says once that it is failing and once that it is back.
 */
export async function runWorker(options: WorkerOptions): Promise<WorkerOutcome> {
  const instance = await becomeInstance(options);
  if (instance === null) return { driven: 0, refused: null };
  const identityLock: { instance: { release: () => void } | null } = { instance: null };
  let heldIdentity: string | undefined;
  try {
    const recovery = recoverAbandonedRunDirectories(options.runRoot, (path, error) => options.log(`recovery held ${path}: ${error instanceof Error ? error.message : String(error)}`));
    if (recovery.recovered > 0) options.log(`reclaimed ${recovery.recovered} abandoned run directories`);
    return await claimUntilStopped(options, watchWake(options.clock, options.wakeSettle), async (body, takesWork) => {
      const runner = body.runner as { deploymentId?: unknown } | undefined;
      const identity = runner?.deploymentId ?? body.deploymentId;
      if (typeof identity !== 'string' || identity === '') return options.deploymentId === undefined;
      if ((options.deploymentId !== undefined && identity !== options.deploymentId) || (heldIdentity !== undefined && identity !== heldIdentity)) return false;
      if (options.lockDir !== null && identityLock.instance === null) {
        identityLock.instance = await becomeInstance({ ...options, deploymentUrls: [] }, identity);
        if (identityLock.instance === null) return false;
        heldIdentity = identity;
      }
      await options.onContact?.(body, takesWork);
      return true;
    });
  } finally {
    identityLock.instance?.release();
    instance.release();
  }
}

/**
 * Hold this machine's worker locks for the Deployment, waiting while another
 * worker holds them and checking again at the idle poll interval. Null when the
 * worker is stopped before it gets them.
 */
async function becomeInstance(options: WorkerOptions, deploymentId?: string): Promise<{ release: () => void } | null> {
  if (options.lockDir === null) return { release: () => {} };
  const urls = options.deploymentUrls ?? [options.serverUrl];
  let said = false;
  while (!options.signal.aborted) {
    const attempt = holdWorkerInstance(options.lockDir, urls, deploymentId);
    if (attempt.held) {
      if (said) options.log('the other worker stopped; this one serves the Deployment now');
      return attempt;
    }
    if (!said) {
      said = true;
      const holder = attempt.holder === null ? 'another process' : `process ${attempt.holder.pid}`;
      options.log(`another worker on this machine (${holder}) already serves ${options.serverUrl}; waiting until it stops`);
    }
    await sleep(options.pollIdleMs, options.signal);
  }
  return null;
}

/** Surface a refused cleanup and retry it at the next worker lifecycle boundary. */
function retryRunDirectoryDiscards(options: WorkerOptions): void {
  try { retryPendingRunDirectoryDiscards(); }
  catch (error) { options.log(`could not discard waiting run directories: ${error instanceof Error ? error.message : String(error)}`); }
}

/** The schema an answer says is served, and whether it is one this runner may claim from. */
export function servedSchema(answer: { body: Record<string, unknown>; executionProfile: boolean }): { served: number | null; claims: boolean } {
  const { schema, schemaVersion } = answer.body;
  const found = schemaVersion ?? (schema !== null && typeof schema === 'object' && 'found' in schema ? schema.found : undefined);
  const served = typeof found === 'number' && Number.isSafeInteger(found) && found >= 0 ? found : null;
  return { served, claims: served === null ? answer.executionProfile : served >= SERVER_SCHEMA_VERSION };
}

async function claimUntilStopped(options: WorkerOptions, wake: WakeWatch, admitIdentity: (body: Record<string, unknown>, takesWork: boolean) => Promise<boolean>): Promise<WorkerOutcome> {
  let offerSignature: string | null = null;
  let driven = 0;
  let unreachable = false;
  let attached = false;
  /** The words of a runner whose server is too old to give it work, or null while it may claim. */
  let ahead: string | null = null;
  const refusedContact = ({ code, serverBehind }: Extract<WorkerAnswer, { kind: 'refused' }>): WorkerOutcome =>
    ({ driven, refused: code, ...(serverBehind ? { serverBehind } : {}) });
  /** The reason the last claim answered nothing, so a change in it is said once and a repeat is not. */
  let waiting: string | null = null;
  /** The cadence the Deployment last answered, which also bounds each request a worker makes of it. */
  let requestMs = DEFAULT_HEARTBEAT_MS;
  /** Whether the wait for a woken machine to settle has been said. */
  let settling = false;
  const idleLifetime = new AbortController();
  const idleSignal = AbortSignal.any([options.signal, idleLifetime.signal]);
  type IdleStep = { outcome?: { ok: true; result: 'restart' | 'hold' | void } | { ok: false; error: unknown }; pending: Promise<void> };
  let idleStep: IdleStep | undefined;
  const settledIdle = (): { restart: WorkerOutcome } | { idle: 'hold' | void } | undefined => {
    const outcome = idleStep?.outcome;
    if (outcome === undefined) return undefined;
    idleStep = undefined;
    if (!outcome.ok) throw outcome.error;
    if (outcome.result === 'restart') {
      options.log('runner update ready; stopping between runs so the service starts the new program');
      return { restart: { driven, refused: null, replaced: true } };
    }
    return { idle: outcome.result };
  };
  /**
   * Every wait the loop makes is also where a sleep is noticed: one the wall
   * clock says lasted far longer than `ms`, the most it can take awake. A
   * request is bounded by `ms`, so a sleep with a claim or an end in flight is
   * seen as surely as one between polls.
   */
  const noticing = async <T>(ms: number, wait: () => Promise<T>): Promise<T> => {
    const woke = wake.begin(ms);
    try {
      return await wait();
    } finally {
      // Each wake is said, with the settle it now has to stay awake for.
      if (woke()) settling = false;
    }
  };
  const pause = (ms: number, signal = options.signal): Promise<void> => noticing(ms, () => (options.wait ?? sleep)(ms, signal));
  const clock = options.clock ?? Date.now;
  const detection = harnessDetection({ detect: async (excluded) => {
    const wanted = HARNESSES.filter(harness => (options.only === undefined || options.only.length === 0 || options.only.includes(harness.id))
      && !excluded.includes(harness.id)).map(harness => harness.id);
    const found = wanted.length === 0 ? [] : await runnerRequest(signal => detectHarnessesAsync(wanted, signal, { credentialBytes: options.detection?.credentialBytes ?? true, versions: true }), options.signal);
    for (const harness of found) if (harness.error !== undefined) options.log(`${harness.id} unavailable: ${harness.error}`);
    return found;
  }, judge: async (found) => {
    const detected = await withInstallationVerdicts(found, process.env, { runDir: options.runRoot, codexHome: join(options.runRoot, CODEX_HOME_NAME) });
    for (const harness of detected) if (harness.installationRefusal !== undefined) options.log(`${harness.id} unavailable: ${harness.installationRefusal}`);
    return detected;
  }, clock });
  const startedHarnesses = new Set<string>();
  const logins = runnerLogins(options.loginRoot ?? join(options.runRoot, '.logins'));
  // Every worker on this machine waits in one folder of locks, whichever server it serves.
  const takeTurn = signInTurns(options.lockDir === null ? join(options.runRoot, `.${SIGN_IN_TURNS_DIRNAME}`) : join(options.lockDir, SIGN_IN_TURNS_DIRNAME), options.log);
  const catalogs = modelCatalogs({
    harnesses: [],
    issueOrder: (floor) => issueReportOrder(options.reportHome ?? resolveMycoHome(), deploymentKeyFor(options.serverUrl), floor),
    list: options.listModels ?? ((ids, signal) => listModels(ids, options.runRoot, signal, clock, takeTurn)),
    send: (catalog) => post({ ...options, signal: within(options.signal, requestMs) }, '/worker/models', { catalog }),
    log: options.log,
    clock,
  });
  try {
    return await claimLoop();
  } finally {
    idleLifetime.abort();
    try { await Promise.all([idleStep?.pending, catalogs.stop(), stopVersionProbes()]); } finally { retryRunDirectoryDiscards(options); }
  }

  async function claimLoop(): Promise<WorkerOutcome> {
    while (!options.signal.aborted) {
      options.beforeContact?.();
      retryRunDirectoryDiscards(options);
      sweepStepLogs(options);
      if (options.stillCurrent !== undefined && !options.stillCurrent()) {
        options.log('the myco program on disk changed; stopping so the new one starts');
        return { driven, refused: null, replaced: true };
      }
      let settled = settledIdle();
      if (settled && 'restart' in settled) return settled.restart;
      // A machine that has only just woken may be about to sleep again — a closed
      // laptop wakes for a while at a time — and a run claimed now would lapse
      // under it. It claims once it has stayed awake for the settle.
      if (!wake.settled()) {
        const awake = wake.awakeFor();
        const settleMs = wake.settleMs();
        if (!settling) { settling = true; options.log(`this machine woke ${Math.max(0, Math.round(awake / 1000))}s ago; claiming once it has been awake ${Math.round(settleMs / 1000)}s`); }
        const contactBody = options.contactBody;
        if (contactBody !== undefined) {
          const contact = await noticing(requestMs, () => post({ ...options, signal: within(options.signal, requestMs) }, RUNNER_CONTACT_PATH, {
            ...contactBody(), arch: process.arch, availability: 'settling', readinessReason: 'Waiting to settle after waking.',
          }));
          if (contact.kind === 'refused') return refusedContact(contact);
          if (contact.kind === 'answered' && !await admitIdentity(contact.body, servedSchema(contact).claims)) return { driven, refused: options.signal.aborted ? null : 'unauthorized' };
        }
        await pause(Math.min(settleMs - awake, Math.max(options.pollIdleMs, 1)));
        continue;
      }
      settling = false;
      // Compatibility is checked on a read before the queue can be claimed.
      let advertisesCatalog = false;
      let paused = false;
      let claimCompatible = false;
      {
        const compatibility = await noticing(requestMs, () => post({ ...options, signal: within(options.signal, requestMs) }, RUNNER_CONTACT_PATH, options.contactBody === undefined ? {} : { ...options.contactBody(), arch: process.arch,
          ...(ahead === null ? { availability: 'ready', readinessReason: 'Awake and checking for work.' } : { availability: 'incompatible', readinessReason: ahead }) }));
        if (compatibility.kind === 'refused') {
          if (compatibility !== RUNNER_REMOVAL) options.log(`the Deployment refused the compatibility check: ${compatibility.code}${compatibility.detail === '' ? '' : ` — ${compatibility.detail}`}`);
          return refusedContact(compatibility);
        }
        if (compatibility.kind === 'unreachable') {
          if (!unreachable && !options.signal.aborted) { unreachable = true; options.log(`cannot reach ${options.serverUrl}: ${compatibility.detail}; still polling`); }
          await pause(retryWaitOf(compatibility, options.pollIdleMs));
          continue;
        }
        const { served, claims } = servedSchema(compatibility);
        claimCompatible = claims;
        if (!await admitIdentity(compatibility.body, claims)) {
          if (options.signal.aborted) return { driven, refused: null };
          options.log('the contact names another Deployment or carries no enrolled Deployment identity; no work is claimed');
          return { driven, refused: 'unauthorized' };
        }
        const runner = compatibility.body.runner;
        paused = runner !== null && typeof runner === 'object' && 'state' in runner && runner.state === 'paused';
        const standing = claims ? null : runnerAheadWords(serverTarget(compatibility.body.target));
        if (standing !== null && ahead === null) {
          const serving = served === null ? 'The Deployment reports no schema version' : `The Deployment serves schema ${served}`;
          options.log(`${serving} and this runner requires schema ${SERVER_SCHEMA_VERSION}. Run ${serverCommand('update', serverTarget(compatibility.body.target))} on the machine that manages it.`);
        }
        const changed = (standing === null) !== (ahead === null);
        ahead = standing;
        advertisesCatalog = compatibility.modelCatalog;
        if (await deliverStepLogs(options, compatibility.steps, requestMs)) return { driven, refused: RUNNER_REMOVED_CODE };
        // What this contact said of the runner came before the answer that changed it, so it is said again at once.
        if (changed && options.contactBody !== undefined) continue;
        if (!wake.settled()) continue;
      }
      if (options.signal.aborted) break;
      if (settled === undefined && options.onIdle !== undefined) {
        if (idleStep === undefined) {
          const step: IdleStep = { pending: Promise.resolve() };
          step.pending = options.onIdle(idleSignal).then(result => { step.outcome = { ok: true, result }; }, error => { step.outcome = { ok: false, error }; });
          idleStep = step;
        }
        const polling = new AbortController();
        try {
          await Promise.race([idleStep.pending, pause(options.pollIdleMs, AbortSignal.any([options.signal, polling.signal]))]);
        } finally { polling.abort(); }
        settled = settledIdle();
        if (settled === undefined) continue;
        if ('restart' in settled) return settled.restart;
      }
      if (!claimCompatible || settled?.idle === 'hold' || paused) { await pause(options.pollIdleMs); continue; }
      let offer: ReturnType<typeof offerOf>;
      try { offer = offerOf(await noticing(HARNESS_DETECTION_MAX_MS, () => detection.read())); }
      catch (error) {
        options.log(`harness detection failed: ${error instanceof Error ? error.message : String(error)}; still polling`);
        await pause(options.pollIdleMs);
        continue;
      }
      const { offered: harnesses, withheld } = offer;
      if (options.signal.aborted) break;
      if (!wake.settled()) continue;
      const ready = harnesses.filter((h) => h.installed && h.authenticated).map((h) => h.id);
      catalogs.reconcile(ready);
      const signature = JSON.stringify({ harnesses, withheld });
      if (advertisesCatalog) catalogs.due();
      const claimSentAt = (options.clock ?? Date.now)();
      const answer = await noticing(requestMs, () => post({ ...options, signal: within(options.signal, requestMs) }, '/worker/claim', {
        harnesses, capabilities: [...WORKER_CAPABILITIES, NAMED_LOGIN_CAPABILITY, AGENT_TEST_CAPABILITY,
          ...(harnesses.some((h) => h.installed && h.unavailableReason !== 'installation_refused' && driverFor(h.id)?.signIn?.offered(h.version) === true) ? [RUNNER_SIGN_IN_CAPABILITY] : [])],
        signIns: logins.held(),
      }));
      if (answer.kind !== 'answered') detection.invalidate();
      if (answer.kind === 'refused') {
        if (answer !== RUNNER_REMOVAL) options.log(`the Deployment refused the claim: ${answer.code}${answer.detail === '' ? '' : ` — ${answer.detail}`}`);
        return { driven, refused: answer.code };
      }
      if (answer.kind === 'unreachable') {
        // Said once rather than every poll: a worker left attached across an
        // outage would otherwise fill a log with one line per poll, and the
        // recovery — the line that says claiming resumed — would be lost in it.
        if (!unreachable && !options.signal.aborted) { unreachable = true; options.log(`cannot reach ${options.serverUrl}: ${answer.detail}; still polling`); }
        await pause(retryWaitOf(answer, options.pollIdleMs));
        continue;
      }
      const acknowledgedAt = (options.clock ?? Date.now)();
      await options.onOfferAcknowledged?.({ offered: ready, withheld }, acknowledgedAt);
      if (signature !== offerSignature) {
        offerSignature = signature;
        options.log(runnerCheckIn(ready, withheld.map(id => `${id} (${WITHHELD_REASON})`), acknowledgedAt));
      }
      if (unreachable) { unreachable = false; options.log(`reached ${options.serverUrl} again`); }
      if (!attached) { attached = true; options.onAttached?.(); }

      const claim = answer.body;
      if (Array.isArray(claim.removedLogins)) {
        const removed = logins.remove(claim.removedLogins.filter((id): id is string => typeof id === 'string'));
        if (removed.length > 0) options.log(`deleted ${removed.length} sign-in${removed.length === 1 ? '' : 's'} the server no longer holds`);
      }
      if (claim.claimed !== true) {
        // Said once per change rather than once per poll. `no_work` is an idle
        // queue and `no_harness` is work this worker cannot run — actionable, and
        // indistinguishable from idleness to anyone reading an unlabelled silence.
        const decoded = claimRefusal.decode(typeof claim.reason === 'string' ? claim.reason : 'unexplained');
        const reason = typeof decoded === 'string' ? decoded : decoded.text;
        if (reason !== waiting) { waiting = reason; options.log(`nothing claimed: ${reason}`); }
        await pause(waitOf(claim.pollAfterMs, options.pollIdleMs));
        continue;
      }
      waiting = null;

      if (claim.test !== undefined) {
        requestMs = waitOf(claim.heartbeatMs, DEFAULT_HEARTBEAT_MS);
        const test = claimedTestOf(claim.test, claim.credentialEnv);
        if (test === null) {
          options.log('the Deployment answered a test this runner can\'t read; it is left to the Deployment');
          await pause(options.pollIdleMs);
        } else if (await runTest(test)) return { driven, refused: RUNNER_REMOVED_CODE };
        continue;
      }
      const run = asRun(claim.run);
      if (run === null) {
        options.log('the Deployment answered a claim naming no run');
        return { driven, refused: 'malformed_answer' };
      }
      if (answer.repositoryFailure !== 2) run.preparationTimeoutMs = LEGACY_REPOSITORY_PREPARATION_TIMEOUT_MS;
      options.log(`claimed ${run.id} (${run.task}) on ${run.harness}, budget ${run.timeoutSeconds}s`);
      // The cadence and the lease are the Deployment's, carried on the claim it answered.
      requestMs = waitOf(claim.heartbeatMs, DEFAULT_HEARTBEAT_MS);
      let givesBack = false;
      const lease = holdAttemptLease(options, run, requestMs, leaseDeadline(claimSentAt, claim.leaseMs), wake);
      try {
        let outcome: Awaited<ReturnType<typeof drive>>;
        try {
          options.onClaim?.();
          const firstRun = !startedHarnesses.has(run.harness);
          startedHarnesses.add(run.harness);
          outcome = await driveInTurn({ ...options, signal: lease.signal }, run, lease, { steps: answer.steps, repositoryFailure: answer.repositoryFailure }, firstRun ? async () => {
            detection.invalidate();
            const fresh = await detection.read();
            return fresh.some((harness) => harness.id === run.harness && harness.installed && harness.authenticated);
          } : undefined);
        } catch (error) {
          const coded = workerFailedError('worker_error');
          keepRunDiagnostic(options, run, coded, error instanceof Error ? error.message : String(error));
          outcome = { status: 'failed', error: coded, identity: { status: 'unknown', reason: 'worker_failure' } };
        }
        if (outcome.status === runStatus.key.failed) {
          const loginMissing = loginMissingForRun(runErrorDiagnostic(outcome.error ?? ''), run);
          if (loginMissing) loginRefused(run.harness, run.login, Object.keys(run.credentialEnv).length > 0);
          else detection.invalidate();
        } else if (outcome.status === runStatus.key.completed) loginAccepted(run.harness, run.login);
        if (lease.runnerRemoved) return { driven, refused: RUNNER_REMOVED_CODE };
        givesBack = outcome.status === 'stopped' && !lease.lost;
        // Only the current lease owner reports the attempt's outcome.
        if (outcome.status === 'settled') {
          options.log(`run ${run.id}: the code map was already current`);
          options.onClaimCompleted?.();
        }
        if (outcome.status !== 'lost' && outcome.status !== 'settled' && outcome.status !== 'stopped' && !lease.lost) {
          const { cacheCreation5mTokens: _five, cacheCreation1hTokens: _hour, ...legacyUsage } = outcome.usage ?? {};
          const accounting: WorkerExecutionAccounting | { attemptId?: string; usage?: WorkerUsage | null } = run.attemptId === undefined ? {} : answer.accounting ? {
            attemptId: run.attemptId, usage: outcome.usage ?? null, accountingVersion: WORKER_ACCOUNTING_VERSION, identity: answer.profileOutcome ? outcome.identity : withoutProfileOutcome(outcome.identity),
          } : { attemptId: run.attemptId, usage: outcome.usage == null ? null : legacyUsage as WorkerUsage };
          const ended = await reportEnd(run, lease, new SerializedBody(JSON.stringify({ projectId: run.projectId, runId: run.id, status: outcome.status, error: outcome.error,
            ...accounting,
            ...(answer.harnessStop && outcome.harnessStop !== undefined ? { harnessStop: parseHarnessStop(outcome.harnessStop) } : {}),
            ...(answer.repositoryFailure && outcome.repositoryFailure !== undefined ? { repositoryFailure: repositoryFailureForVersion(parseRepositoryFailure(outcome.repositoryFailure)!, answer.repositoryFailure) } : {}),
            ...(answer.profileOutcome && outcome.refusal !== undefined ? { refusal: outcome.refusal } : {}),
          })));
          if (ended.kind === 'refused') {
            if (ended !== RUNNER_REMOVAL) options.log(`the Deployment refused the outcome of ${run.id}: ${ended.code}`);
            return { driven, refused: ended.code };
          }
          // The Deployment records the task's close evidence independently of the harness outcome.
          if (ended.kind === 'answered' && ended.body.ended === false) {
            options.log(`the Deployment did not record the outcome of ${run.id}: ${typeof ended.body.reason === 'string' ? ended.body.reason : 'no reason given'}`);
          }
          if (ended.kind === 'answered') {
            if (ended.body.ended !== false) options.onClaimCompleted?.();
            const recorded = ended.body.status;
            if (typeof recorded === 'string' && recorded !== outcome.status) {
              options.log(`reported ${run.id} as ${outcome.status}; the Deployment recorded it ${recorded}`);
            }
          }
        }
      } finally { lease.release(); }
      options.onClaimEnded?.();
      if (givesBack) await handBack(run);
      driven += 1;
      if (await deliverStepLogs(options, answer.steps, requestMs)) return { driven, refused: RUNNER_REMOVED_CODE };
      if (options.once === true) return { driven, refused: null };
    }
    return { driven, refused: null };
  }

  /** A provider refused this login: the runner's own sign-in is reported as ended, and the machine's sign-in is offered as missing. */
  function loginRefused(harness: string, login: NamedLogin, stored: boolean): void {
    if (login === undefined) { detection.loginMissing(harness, stored ? 'stored' : 'own'); return; }
    if (login !== 'unreadable' && login.kind === 'machine-sign-in') { detection.loginMissing(harness, 'own'); return; }
    // Another login says nothing about the machine's sign-in, so the agent stays offered for the others.
    if (login !== 'unreadable' && login.kind === 'runner-sign-in') logins.observed(harness, login.id, false);
    detection.invalidate();
  }

  function loginAccepted(harness: string, login: NamedLogin): void {
    if (login === undefined || login === 'unreadable') return;
    if (login.kind === 'runner-sign-in') logins.observed(harness, login.id, true);
    if (login.kind === 'machine-sign-in') detection.loginAccepted(harness);
  }

  /** Drive a run on the login it names, once it is its turn there. The run's budget starts with its turn; its lease is held through the wait. */
  async function driveInTurn(attempt: WorkerOptions, run: ClaimedRun, lease: AttemptLease, features: Parameters<typeof drive>[5], recheckLogin: Parameters<typeof drive>[6]): ReturnType<typeof drive> {
    const harness = harnessById(run.harness);
    // A harness this worker has no facts of is refused by `drive`, which says so.
    const resolved = harness === null ? { credentialEnv: run.credentialEnv, turnOn: null } : resolveLogin(harness, run.login, run.credentialEnv ?? {}, logins);
    if (resolved === null) {
      options.log(`run ${run.id} failed before its harness started: the login it names can't be used on this runner`);
      return { status: 'failed', error: harnessStoppedError('error', { code: 'login_missing' }), identity: { status: 'unknown', reason: 'harness_not_started' } };
    }
    run.credentialEnv = resolved.credentialEnv;
    let onTurn: OnTurn | null;
    try {
      onTurn = resolved.turnOn === null ? offTurn
        : await takeTurn(resolved.turnOn, AbortSignal.any([lease.signal, lease.yielding]), () => options.log(`run ${run.id} waits for its turn on the ${run.harness} sign-in`));
    } catch (error) {
      if (!(error instanceof LoginInUseError)) throw error;
      const problem = workerStartError('login_in_use');
      options.log(`run ${run.id} failed before its harness started: ${error.message}`);
      keepDiagnosticWords(options, run, problem, error.message, [], true);
      return { status: 'failed', error: problem, identity: { status: 'unknown', reason: 'harness_not_started' } };
    }
    if (onTurn === null) return lease.signal.aborted ? { status: 'lost', error: null } : { status: 'stopped', error: null };
    return onTurn(() => drive(attempt, run, resolved.login, lease, wake, features, recheckLogin));
  }

  /** Give back a job that has ended because this machine updates. The update waits no longer than one cadence for the answer. */
  async function handBack(run: ClaimedRun): Promise<void> {
    const signal = within(options.signal, requestMs);
    let answer: WorkerAnswer;
    for (;;) {
      answer = await noticing(requestMs, () => post({ ...options, signal }, RUNNER_HAND_BACK_PATH, { attemptId: run.attemptId }));
      if (answer.kind !== 'unreachable' || signal.aborted) break;
      await pause(retryWaitOf(answer, Math.max(options.pollIdleMs, 1)), signal);
    }
    options.log(answer.kind === 'answered' && typeof answer.body.handedBack === 'number'
      ? `stopped ${run.id} (${run.task}) so this machine can update; it starts again by itself`
      : `stopped ${run.id} (${run.task}) so this machine can update; the server did not take it back at once and starts it again after its lease ends`);
  }

  /** Run one claimed test and report it. True where the server's answer is that it has removed this runner. */
  async function runTest(test: ClaimedTest): Promise<boolean> {
    options.log(`testing ${test.agent}`);
    let runnerRemoved = false;
    const report = async (body: TestReport): Promise<boolean> => {
      for (let attempt = 1; ; attempt += 1) {
        const answer = await noticing(requestMs, () => post({ ...options, signal: within(options.signal, requestMs) }, `/worker/agent-tests/${encodeURIComponent(test.testId)}`, body));
        if (answer === RUNNER_REMOVAL) runnerRemoved = true;
        if (answer.kind !== 'unreachable') return answer.kind === 'answered' && answer.body.held !== false;
        // A step not told is told with the next; only the ending is sent again.
        if (body.state === 'running' || attempt >= TEST_REPORT_ATTEMPTS || options.signal.aborted) return true;
        await pause(retryWaitOf(answer, options.pollIdleMs));
      }
    };
    const releaseAwake = options.keepAwake?.() ?? (() => {});
    try {
      const { problem, accepted } = await runAgentTest(test, {
        runRoot: options.runRoot, mycoHome: options.reportHome, logins, takeTurn, detect: () => detection.read(), report, signal: options.signal, within, clock,
        beat: (again) => { const beating = setInterval(again, requestMs); return () => clearInterval(beating); },
        keep: (error, detail) => keepDiagnosticWords(options, { id: test.testId, harness: test.agent }, error, detail, Object.values(test.credentialEnv), true),
      });
      if (accepted === true) loginAccepted(test.agent, test.login);
      if (accepted === false) loginRefused(test.agent, test.login, false);
      options.log(problem === null ? `${test.agent} works with the login tested` : `the test of ${test.agent} failed: ${problem}`);
    } finally { releaseAwake(); }
    return runnerRemoved;
  }

  /**
   * Send one attempt's terminal report, the same bytes each time, until the Deployment answers or refuses it. An
   * unavailable Deployment is asked again after its `Retry-After`, or after a wait doubling from the idle poll to the
   * request cadence, for as long as the attempt's lease stands on this machine's clock and is not lost. Past that the
   * Deployment can no longer accept the report, and its sweep settles the run. A report not answered within the
   * request cadence is not sent again: the Deployment may hold it already. The loop claims nothing meanwhile.
   */
  async function reportEnd(run: ClaimedRun, lease: AttemptLease, report: SerializedBody): Promise<WorkerAnswer> {
    const firstWait = Math.max(options.pollIdleMs, 1);
    for (let attempt = 0; ; attempt += 1) {
      const signal = within(options.signal, requestMs);
      const ended = await noticing(requestMs, () => post({ ...options, signal }, '/worker/end', report));
      if (ended.kind !== 'unreachable') return ended;
      if (signal.aborted) {
        options.log(`could not report the outcome of ${run.id}: ${ended.detail}; ${options.signal.aborted ? 'the worker is stopping' : `no answer within ${requestMs} ms, and the Deployment may hold it`}; the Deployment settles the run`);
        return ended;
      }
      if (attempt === 0) options.log(`could not report the outcome of ${run.id}: ${ended.detail}; retrying while its lease stands`);
      const delay = retryWaitOf(ended, Math.min(firstWait * 2 ** Math.min(attempt, 16), Math.max(requestMs, firstWait)));
      if (!options.signal.aborted && !lease.lost) await pause(Math.max(0, Math.min(delay, lease.deadline - clock())), lease.signal);
      const stopped = options.signal.aborted ? 'the worker is stopping' : lease.lost ? 'its lease was lost' : clock() >= lease.deadline ? 'its lease lapsed' : null;
      if (stopped !== null) {
        options.log(`gave up reporting the outcome of ${run.id}: ${stopped} before the Deployment took the report; the Deployment settles the run`);
        return ended;
      }
    }
  }
}

/** Wait `ms`, or until `signal` aborts. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const timer = setTimeout(done, ms);
    function done(): void { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
    signal.addEventListener('abort', done, { once: true });
  });
}
