import { dispatchForMember, memberAllowance, type MemberDispatch } from '../core/member-dispatch.js';
import { ownDeletionPreview, sessionDeletionOffer } from '../core/tombstones.js';
import { removalStanding } from '../db/storage/project-removal.js';
import { projectCommands, type CommandInput, type CommandResult, type ProjectActor, type ProjectCommand } from '../core/project-commands.js';
import { deploymentOperations, type DeploymentActor } from '../core/deployment-operations.js';
import { readOwnSignals, readSignals } from '../core/signals/answer.js';
import { recoveryAdministration } from '../core/recovery-administration.js';
import { repositoryAdministration } from '../core/repository-administration.js';
import { stoppedWorkLine } from '../core/agents/signals.js';
import { agentsAdministration } from '../core/agents/administration.js';
import { serverAdministration, type MaintenanceAdministrator } from '../core/server-administration.js';
import { servedAs } from '../core/server-updates.js';
import { secretOperations, settingReset, settingsOperations } from '../core/settings-operations.js';
import { credentialSummaries, deploymentSummaries, type CredentialViewer, type SummaryViewer } from '../core/deployment-summaries.js';
import { githubAppConfigured } from '../core/github-app.js';
import { connectAfterBinding, remoteMatch } from '../core/github-app-connect.js';
import { noteHeldPerson } from '../core/held-work.js';
import { projectRepositories } from '../core/repositories.js';
import { createOrJoinProject, type PlacedProject } from '../core/project-creation.js';
import { placementOperations, type PlacementActor } from '../core/repository-placement.js';
import { cancelRun } from '../db/runs/lifecycle.js';
import { capturingProject } from '../db/storage/projects.js';
import { fleetWaits } from '../db/runs/fleet.js';
import { captureEvent, refused, type IngestResult } from '../ingest/events.js';
import { storeUpload, type BlobResult, type Upload } from '../ingest/blobs.js';
import { noteTurnStarted } from '../ingest/turn-start.js';
import { drainAfterRelease } from '../core/release.js';
import { controlPolicies, credentialListScope, dashboardPolicies, entryPolicies, leasePolicies, protocolPolicy, runnerPolicies } from './http-authorization.js';
import { runnerAdministrationOperations, type RunnerAdministrator } from './runner-administration.js';
import { accountOperations, type SignedInAccount } from './account.js';
import { enrollmentOperations, type EnrollingMachine } from './device.js';
import { readCookie } from './owner/cookie.js';
import { OAUTH_STATE_COOKIE } from './owner/github.js';
import { signInOperations, type SignInExchange } from './owner/sign-in.js';
import { administrationOperations, type Administrator, type Visitor } from './administration.js';
import { TELEMETRY_INGEST_POLICY } from './telemetry-policy.js';
import { issueIdentityLinkAuthority } from './identity-link.js';
import { machineExchange, type MachineReport } from './machine-exchange.js';
import { credentialOperations, ownResources, type CredentialActor, type OwnActor, type PresentedCredential } from './own-resources.js';
import { RawResourceReader, type TranscriptOptions } from '../core/raw-resources.js';
import { searchAcross, searchDeployment } from '../core/search.js';
import { resolveSemanticSearch } from '../core/semantic-search.js';
import { promptNotes } from '../core/prompt-notes.js';
import { recordDecisionLater } from '../core/decision/decisions.js';
import type { SearchRequest } from '../core/search-query.js';
import { captureMask, maskWrite, openCaptureMask } from '../core/capture-mask.js';
import { toolChanges, type ToolChange, type ToolChangeName, type ToolWriter } from '../core/tool-changes.js';
import { leaseOperations, openLeasedRepository, type LeaseCaller } from '../core/lease-operations.js';
import { creditControl, runControls, type ControlAnswer, type ControlledRun, type RunControlName } from '../core/run-controls.js';
import { RunWriteExpired } from '../core/run-write-store.js';
import { claimWork, runnerOperations, type RunnerCaller, type WorkOffer } from '../core/runner-operations.js';
import { pluginsAdministration } from '../core/plugins.js';
import { telemetryKeyOperations, type TelemetryKeyActor } from '../core/telemetry-key-operations.js';
import type { ParsedTraces } from '../core/otlp.js';
import { storeTelemetrySpans, type StoredTelemetry } from '../db/telemetry/ingest.js';
import { runTools, type HeldRunCall, type RunPort, type RunPortName } from '../core/run-tools.js';
import type { ContextTimings } from '../core/context-timing.js';
import { writeSpore } from '../core/spore-admission.js';
import { sessionFamily, type FamilyRequest } from '../read/lineage.js';
import { sessions_listProjects as listProjects } from '../read/catalog/sessions.js';
import { readTaskDescriptions } from '../read/task-descriptions.js';
import { readTaskStartPreview } from '../read/task-start.js';
import { readSessionWaits } from '../read/work-holds.js';
import { readWorkNow } from '../read/work-now.js';
import type { AdmittedProjects, ProjectKey } from '../read/scope.js';
import type { ProjectCursor } from '../db/runs/now.js';
import type { ObjectSchema } from '@goondocks/myco-shared/contract';
import type { RelationalStore, ServerEnv } from '../core/adapters.js';
import type { DecisionRefusal } from './member-write-store.js';
import { objectBody, ok, type BodyForm, type DecodedBody } from '../api/scope.js';
import type { HeldRun } from '../db/runs/lifecycle.js';
import { emit, refusal, type Refusal } from '../telemetry.js';
import { controlAdmission, namedLease, namedRunner, runnerCaller, admittedAccount, admittedFor, admittedStore, admittedTelemetryKey, changeAdmission, runAdmission, toolProject, toolReadable, unrestrictedAdmission, protocolAdmission, type ProtocolAdmission, bootstrapAdmission, dashboardProject, administrationAdmission, captureAdmission, dashboardProjects, exchangeAdmission, creationAdmission, lookupDestination, machineAdmission, maintenanceAdmission, ownAdmission, placementAdmission, admittedProjects, callerProjects, projectKey, projectsAction, summaryViewer, validOperation, type AuthorizationDeclaration, type Authorized } from './authorization.js';

type MemberDeclaration = AuthorizationDeclaration & { transport: 'http' };
const issuer = Symbol();

interface SessionInput {
  env: Omit<ServerEnv, 'db'>;
  origin: string;
  now: number;
  params: Record<string, string>;
  searchParams: URLSearchParams;
  body: Record<string, unknown>;
  form: BodyForm;
  ifMatch?: string;
  /** A member credential's own row and what its machine reports. Absent on a dashboard session. */
  credential?: PresentedCredential & { report: MachineReport };
  /** What came with an event beside its envelope: its length, its sender's clock and whether it ends a turn. */
  delivery?: { bodyBytes: number; sentAt?: number };
  /** An upload whose body nothing has read yet. */
  upload?: Upload;
  /** Where a context request's stages are timed for its answer's header. */
  timings?: ContextTimings;
  /** The signed-in account behind a dashboard session and where its request came from. */
  visitor?: Visitor;
}

/** What a machine's request carries beside its body's fields. */
export type CarriedInput = Pick<SessionInput, 'delivery' | 'upload' | 'timings'>;

type Serve = (db: RelationalStore, decision: Authorized, memberId: string, input: SessionInput, clock: () => number) => Promise<Response>;

function frozen<D extends AuthorizationDeclaration>(declaration: D): D {
  const { action, source, subjects } = declaration;
  return Object.freeze({ ...declaration, source: Object.freeze({ ...source }), subjects: Object.freeze([...subjects]),
    action: typeof action === 'string' ? action : Object.freeze({ ...action, actions: Object.freeze([...action.actions]) }) });
}

interface ToolSchemas { inputSchema?: ObjectSchema; answerSchema?: ObjectSchema }
/** The fields of a tool's input that carry text, masked before its handler reads them. */
type TextFields = readonly string[];
/** `onRefused` tells whoever dispatched the operation of a write its store refused because whom it admitted no longer holds. */
type OnRefused = (error: DecisionRefusal) => void;
type Answer<Input, Output> = (decision: Authorized, input: Input, clock: () => number, onRefused?: OnRefused) => Promise<Output>;

/** The one form a registered operation takes: it answers only a decision issued for its own declaration, whoever that admits. */
class AdmittedOperation<D extends AuthorizationDeclaration, Input, Output> {
  readonly #answer: Answer<Input, Output>;
  readonly declaration: D;
  declare readonly inputSchema?: ObjectSchema;
  declare readonly answerSchema?: ObjectSchema;

  constructor(key: typeof issuer, declaration: D, answer: Answer<Input, Output>, readonly name: string, schemas?: ToolSchemas, readonly textFields?: TextFields) {
    if (key !== issuer || !validOperation(declaration)) throw new Error('Invalid admitted operation');
    this.declaration = frozen(declaration);
    this.#answer = answer;
    if (schemas?.inputSchema) this.inputSchema = schemas.inputSchema;
    if (schemas?.answerSchema) this.answerSchema = schemas.answerSchema;
    Object.freeze(this);
  }

  async invoke(decision: Authorized, input: Input, clock: () => number, onRefused?: OnRefused): Promise<Output> {
    if (!admittedFor(decision, this.declaration)) throw new Error('Wrong operation admission');
    return this.#answer(decision, input, clock, onRefused);
  }

  static registered(value: unknown, declaration: AuthorizationDeclaration): boolean {
    return value instanceof AdmittedOperation && #answer in value && value.declaration === declaration;
  }
}

export const isOperationHandler = (value: unknown, declaration: AuthorizationDeclaration): boolean => AdmittedOperation.registered(value, declaration);

export type SessionOperation = AdmittedOperation<MemberDeclaration, SessionInput, Response>;

/** What a member does, over a dashboard session or the credential they present. It is served the store that carries their writes. */
function memberOperation<const D extends MemberDeclaration>(declaration: D, serve: Serve, answerSchema?: ObjectSchema) {
  if (declaration.transport !== 'http' || !declaration.subjects.includes('member')) throw new Error('Invalid member operation');
  return new AdmittedOperation<D, SessionInput, Response>(issuer, declaration, async (decision, input, clock, onRefused) => {
    const { kind, memberId } = decision.subject;
    if (kind !== 'member' || !memberId) throw new Error('Wrong operation admission');
    return serve(admittedStore(decision, clock, onRefused), decision, memberId, input, clock);
  }, 'member', { answerSchema });
}

type Operations = Record<string, (actor: never, input: never) => Promise<unknown>>;
type AskOf<O extends Operations, N extends keyof O> = Parameters<O[N]> extends [unknown, infer Input] ? Input : undefined;
type ResultOf<O extends Operations, N extends keyof O> = Awaited<ReturnType<O[N]>>;

export type PublicOperation = AdmittedOperation<MemberDeclaration, undefined, Response>;

/** An answer that is the same for everyone. Its handler is given nothing. */
export function publicOperation(answer: () => Response): PublicOperation {
  return new AdmittedOperation(issuer, entryPolicies.anyone, async () => answer(), 'public');
}

interface SignInInput extends SignInExchange { searchParams: URLSearchParams; cookie: string | null }
export type SignInOperation = AdmittedOperation<MemberDeclaration, SignInInput, Response>;
/** What a browser brings back: the address's query, and the state this server planted in it. */
type SignInQuery = Readonly<{ searchParams: URLSearchParams; planted: string | null }>;
type SignInName = keyof typeof signInOperations;
const signIns: { readonly [N in SignInName]: (exchange: SignInExchange, input: AskOf<typeof signInOperations, N>) => Promise<ResultOf<typeof signInOperations, N>> } = signInOperations;

/** One exchange with GitHub for a caller nobody has identified. Its handler holds neither the keys it is made with nor a way to ask anything else. */
export function signInOperation<const N extends SignInName>(name: N, decode: (query: SignInQuery) => AskOf<typeof signInOperations, N> | Response,
  present: (result: ResultOf<typeof signInOperations, N>) => Response): SignInOperation {
  return new AdmittedOperation(issuer, entryPolicies.anyone, async (_decision, { searchParams, cookie, ...exchange }) => {
    const input = decode({ searchParams, planted: readCookie(cookie, OAUTH_STATE_COOKIE) || null });
    return input instanceof Response ? input : present(await signIns[name](exchange, input));
  }, name);
}

interface AccountInput extends Pick<SignedInAccount, 'classifyError' | 'account'> { body: DecodedBody }
export type AccountOperation = AdmittedOperation<MemberDeclaration, AccountInput, Response>;
type AccountName = keyof typeof accountOperations;
const accounts: { readonly [N in AccountName]: (actor: SignedInAccount, input: AskOf<typeof accountOperations, N>) => Promise<ResultOf<typeof accountOperations, N>> } = accountOperations;

/** What a signed-in account does for itself. The account is its session's, the member beside it the decision's, or none, and the time the one its body had arrived by. */
export function accountOperation<const N extends AccountName>(name: N, decode: (body: DecodedBody) => AskOf<typeof accountOperations, N> | Response,
  present: (result: ResultOf<typeof accountOperations, N>) => Response): AccountOperation {
  return new AdmittedOperation(issuer, entryPolicies.account, async (decision, { body, ...session }, clock) => {
    const input = decode(body);
    return input instanceof Response ? input
      : present(await accounts[name]({ ...session, now: clock(), db: admittedStore(decision, clock), subject: decision.subject }, input));
  }, name);
}

interface EnrollmentInput extends Omit<EnrollingMachine, 'db' | 'now'> { body: DecodedBody }
export type EnrollmentOperation = AdmittedOperation<MemberDeclaration, EnrollmentInput, Response>;
type EnrollmentName = keyof typeof enrollmentOperations;
const enrollments: { readonly [N in EnrollmentName]: (machine: EnrollingMachine, input: AskOf<typeof enrollmentOperations, N>) => Promise<ResultOf<typeof enrollmentOperations, N>> } = enrollmentOperations;
const enrollmentPolicies = {
  startDevice: entryPolicies.enrollment, pollDevice: entryPolicies.enrollment, join: entryPolicies.enrollment, readInvitation: entryPolicies.enrollment,
  startRunner: entryPolicies.registration, pollRunner: entryPolicies.registration,
} as const satisfies Record<EnrollmentName, MemberDeclaration>;

/** One step of a machine becoming a member's or a runner, before it holds a credential. What it presents is decoded once, and the operation spends it at the time its body had arrived by. */
export function enrollmentOperation<const N extends EnrollmentName>(name: N, decode: (body: DecodedBody) => AskOf<typeof enrollmentOperations, N> | Response,
  present: (result: ResultOf<typeof enrollmentOperations, N>) => Response): EnrollmentOperation {
  return new AdmittedOperation(issuer, enrollmentPolicies[name], async (decision, { body, ...machine }, clock) => {
    const input = decode(body);
    return input instanceof Response ? input : present(await enrollments[name]({ ...machine, now: clock(), db: admittedStore(decision, clock) }, input));
  }, name);
}

interface RunnerInput { env: Omit<ServerEnv, 'db'>; body: DecodedBody; now: number; params?: Readonly<Record<string, string>> }
export type RunnerOperation = AdmittedOperation<MemberDeclaration, RunnerInput, Response>;
type RunnerOperationName = keyof typeof runnerOperations;
const ofRunner: { readonly [N in RunnerOperationName]: (caller: RunnerCaller, input: AskOf<typeof runnerOperations, N>) => Promise<ResultOf<typeof runnerOperations, N>> } = runnerOperations;

/** What a runner does for itself. Who it is comes from the decision, and its handler is given what it sent and no credential. */
export function runnerOperation<const N extends RunnerOperationName>(name: N, decode: (body: DecodedBody, params: Readonly<Record<string, string>>) => AskOf<typeof runnerOperations, N> | Response,
  present: (result: ResultOf<typeof runnerOperations, N>, input: AskOf<typeof runnerOperations, N>) => Response): RunnerOperation {
  return new AdmittedOperation(issuer, runnerPolicies[name], async (decision, { env, body, now, params = {} }, clock) => {
    const input = decode(body, params);
    return input instanceof Response ? input : present(await ofRunner[name]({ ...runnerCaller(decision), serving: servedAs(env), db: admittedStore(decision, clock), now }, input), input);
  }, name);
}

/** A runner's claim on the Deployment's queue, the one operation of its own that may open a stored key for the run it takes. */
export function workClaim(decode: (body: DecodedBody) => WorkOffer | Response, present: (outcome: Awaited<ReturnType<typeof claimWork>>) => Response): RunnerOperation {
  return new AdmittedOperation(issuer, runnerPolicies.claim, async (decision, { env, body, now }, clock) => {
    const offer = decode(body);
    return offer instanceof Response ? offer : present(await claimWork({ ...env, db: admittedStore(decision, clock) }, { ...runnerCaller(decision), now }, offer));
  }, 'claim');
}

interface LeaseAsk<Ask> { unnamed: () => Response; decode: (fields: Record<string, unknown>) => Ask | Response }
/** A body that is no object, then a request naming no run, then the rest of the ask are answered before how the named run stands. */
async function leased<Ask, Result>(decision: Authorized, { body, now }: RunnerInput, clock: () => number, { unnamed, decode }: LeaseAsk<Ask>,
  run: (caller: LeaseCaller, input: Ask) => Promise<Result>, present: (result: Result) => Response, refuse: (error: unknown) => Response) {
  const { runnerId, credentialId } = runnerCaller(decision), lease = namedLease(decision);
  const input = objectBody(fields => lease === null ? unnamed() : decode(fields))(body);
  if (input instanceof Response || lease === null) return input as Response;
  return answered(() => run({ worker: { kind: 'runner', runnerId, credentialId, machineId: null }, lease, now, clock }, input), present, refuse);
}

type LeaseName = keyof typeof leaseOperations;
const ofLease: { readonly [N in LeaseName]: (caller: LeaseCaller & ServerEnv, input: AskOf<typeof leaseOperations, N>) => Promise<ResultOf<typeof leaseOperations, N>> } = leaseOperations;

/** What a runner does with the run its request names. The run, its attempt and how it stood are the decision's, so the handler decodes only the rest. */
export function leaseOperation<const N extends LeaseName>(name: N, ask: LeaseAsk<AskOf<typeof leaseOperations, N>>,
  present: (result: ResultOf<typeof leaseOperations, N>) => Response, refuse: (error: unknown) => Response): RunnerOperation {
  return new AdmittedOperation(issuer, leasePolicies[name], (decision, input, clock) =>
    leased(decision, input, clock, ask, (caller, asked) => ofLease[name]({ ...input.env, ...caller, db: admittedStore(decision, clock) }, asked), present, refuse), name);
}

/** The same for the repository of the run it holds, the one operation on a lease that may mint a credential for it. */
export function leasedRepository(ask: LeaseAsk<Record<string, unknown>>, present: (result: Awaited<ReturnType<typeof openLeasedRepository>>) => Response,
  refuse: (error: unknown) => Response): RunnerOperation {
  return new AdmittedOperation(issuer, leasePolicies.repository, (decision, input, clock) =>
    leased(decision, input, clock, ask, (caller, request) => openLeasedRepository({ ...input.env, db: admittedStore(decision, clock) }, caller, request), present, refuse), 'repository');
}

interface ControlInput { env: Omit<ServerEnv, 'db'>; fields: Record<string, unknown>; now: number; drain: ControlledRun['drain'] }
export type RunControlOperation = AdmittedOperation<MemberDeclaration, ControlInput, Response>;
const controls: { readonly [N in RunControlName]: (held: ControlledRun, input: AskOf<typeof runControls, N>) => Promise<ResultOf<typeof runControls, N>> } = runControls;
const isRefusal = (value: unknown): value is Refusal => typeof value === 'object' && value !== null && 'classifier' in value;

/**
 * What a run's credential does to its own run. The run and its attempt are the decision's, and so is the store: one
 * change to the run as it stood, or an index step while the run holds. What came of it is credited to that attempt.
 */
export function runControl<const N extends RunControlName>(name: N, decode: (fields: Record<string, unknown>, run: Readonly<HeldRun>, now: number) => AskOf<typeof runControls, N> | Refusal,
  present: (result: ResultOf<typeof runControls, N>, run: Readonly<HeldRun>) => ControlAnswer | Refusal): RunControlOperation {
  return new AdmittedOperation(issuer, controlPolicies[name], async (decision, { env, fields, now, drain }, clock) => {
    const { run, caller, credited } = controlAdmission(decision, now, clock);
    const { tokenId } = caller;
    const act = async (): Promise<ControlAnswer | Refusal> => {
      const input = decode(fields, run, now);
      if (isRefusal(input)) return input;
      try { return present(await controls[name]({ env: { ...env, db: admittedStore(decision, clock) }, run, caller, now, drain }, input), run); } catch (error) {
        if (error instanceof RunWriteExpired) return refusal(error.message, 'no_run');
        throw error;
      }
    };
    const started = clock();
    const outcome = await act();
    const answer = isRefusal(outcome) ? { ...refused({ projectId: run.projectId, tokenId }, outcome) } : outcome;
    return Response.json(await creditControl(credited, { run, tokenId, control: name, now, durationMs: Math.max(0, clock() - started) }, answer));
  }, name);
}

/** One signal as its receiver decoded it. */
export type TelemetryBatch = { signal: 'traces'; parsed: ParsedTraces } | { signal: 'logs' | 'metrics'; records: number };
export type TelemetryOperation = AdmittedOperation<MemberDeclaration, { batch: TelemetryBatch; now: number }, StoredTelemetry | null>;

/** All one telemetry key can do: append spans while it is live. Log records and metric points are checked where they arrive and never kept. */
export const telemetryIngest: TelemetryOperation = new AdmittedOperation(issuer, TELEMETRY_INGEST_POLICY, async (decision, { batch, now }, clock) =>
  batch.signal !== 'traces' ? null
    : storeTelemetrySpans(admittedStore(decision, clock), { key: admittedTelemetryKey(decision), now, spans: batch.parsed.spans, rejected: batch.parsed.rejected }), 'telemetry');

/** What a protocol adapter is handed beside whom the route admitted: the body as parsed, or null where it is not JSON, the Project a call that names none addresses, and the Accept and connection hint the request carried. */
export interface ProtocolInput {
  env: Omit<ServerEnv, 'db'>;
  projectId?: string;
  body: { json: unknown } | null;
  now: number;
  accept: string | null;
  sessionHint: string | null;
}

export type ProtocolOperation = AdmittedOperation<typeof protocolPolicy, ProtocolInput, Response>;

/** What the one protocol route speaks, always under its own policy; the route table takes it at `POST /mcp` alone. Its adapter holds no store: each call is decided, and writes, on its own. */
export function protocolOperation(speak: (admission: ProtocolAdmission, input: ProtocolInput, clock: () => number) => Promise<Response>): ProtocolOperation {
  return new AdmittedOperation(issuer, protocolPolicy, (decision, input, clock) => speak(protocolAdmission(decision), input, clock), 'protocol');
}

/** What a tool call carries past its decision: its arguments without the Project it names, which the decision settled. */
interface ToolCall extends Pick<SessionInput, 'env' | 'now'> { input: ToolArguments }
type ToolArguments = Readonly<Record<string, unknown>>;
type ToolRead = AuthorizationDeclaration & { transport: 'mcp'; action: 'read' };
export type ToolOperation = AdmittedOperation<AuthorizationDeclaration & { transport: 'mcp' }, ToolCall, unknown>;
/** What a tool does: the call's arguments, and the one reader or change its decision admits. */
type ToolAnswer<Access> = ((input: ToolArguments, access: Access) => Promise<unknown>) & ToolSchemas;
type ListedProject = Awaited<ReturnType<typeof listProjects>>[number];

/** A tool call answered with the Projects its caller may see. It addresses none, so a default that names none does not matter. */
export function projectsTool(declaration: ToolRead & { source: { kind: 'set'; selector: 'mine' } }, present: (projects: readonly ListedProject[], now: number) => unknown): ToolOperation {
  return new AdmittedOperation(issuer, declaration, async (decision, { now }, clock) => {
    const { scope } = decision;
    if (scope.kind !== 'set') throw new Error('Expected an admission across Projects');
    return present(await listProjects(admittedStore(decision, clock), admittedProjects(scope)), now);
  }, present.name);
}

/** One Project's reads for whoever the decision admitted: a member, a run in its own Project, or an access key in its own. */
function toolReader(db: RelationalStore, { scope, subject }: Authorized, transport: ToolCall) {
  const reader = subject.kind === 'member' ? `member:${subject.memberId}` : subject.kind === 'grant' ? `grant:${subject.grantId}` : `run:${subject.runId}`;
  return Object.freeze({
    ...projectReads(db, toolProject(scope), toolReadable(scope), reader, transport),
    /** An access key is answered no conversation turn, session family or skill body. */
    grant: subject.kind === 'grant',
    /** The member whose own machines are shown by name; an access key has none. */
    viewer: subject.memberId ?? reader,
    semantic: () => resolveSemanticSearch({ ...transport.env, db }),
    /** Judges a previewed prompt's notes and keeps no record of it. */
    notes: promptNotes({ ...transport.env, db }, toolProject(scope)),
    /** Refuses while a stored key cannot be opened, as the prompt hook does. */
    maskText: async (text: string) => (await captureMask({ ...transport.env, db }))(text),
  });
}
export type ToolReader = ReturnType<typeof toolReader>;

/** A tool's read of the one Project its call was decided for. */
export function projectTool(declaration: ToolRead & { source: { kind: 'argumentThenHeader' } }, read: ToolAnswer<ToolReader>): ToolOperation {
  return new AdmittedOperation(issuer, declaration, (decision, call, clock) => read(call.input, toolReader(admittedStore(decision, clock), decision, call)), read.name, read);
}

const changes: { readonly [N in ToolChangeName]: (writer: ToolWriter) => ToolChange<N> } = toolChanges;

/** A tool's change to the one Project its call was decided for. Its handler is given the change it names, bound to who is writing, and no store. */
export function projectChange<const N extends ToolChangeName>(name: N, declaration: AuthorizationDeclaration & { transport: 'mcp'; source: { kind: 'argumentThenHeader' } },
  textFields: TextFields, change: ToolAnswer<ToolChange<N>>): ToolOperation {
  return new AdmittedOperation(issuer, declaration, async (decision, { env, input, now }, clock) => {
    const { settle, ...admitted } = changeAdmission(decision);
    const guarded = { ...env, db: admittedStore(decision, clock), settle };
    return change(await maskWrite(guarded, input, textFields), Object.freeze(changes[name]({ ...admitted, env: guarded, now })));
  }, change.name, change, textFields);
}

const ports: { readonly [N in RunPortName]: (call: HeldRunCall) => RunPort<N> } = runTools;

/** A tool only a run holds. Its handler is given the operation it names, bound to the one run its call was decided for, and no store. */
export function runTool<const N extends RunPortName>(name: N, declaration: AuthorizationDeclaration & { transport: 'mcp'; source: { kind: 'heldRun' } },
  textFields: TextFields, answer: ToolAnswer<RunPort<N>>): ToolOperation {
  return new AdmittedOperation(issuer, declaration, async (decision, { env, input, now }, clock) => {
    const account = admittedAccount(decision, env, now, clock);
    if (!account) throw new Error('Expected a run admission');
    const guarded = { ...env, db: admittedStore(decision, clock) };
    return answer(await maskWrite(guarded, input, textFields), Object.freeze(ports[name]({ ...runAdmission(decision), env: guarded, now, account })));
  }, answer.name, answer, textFields);
}

/** What an administrator's tool answers of the server itself: the reads the dashboard's own operations make. */
const administratorReads = { serverUpdate: serverAdministration.serverUpdate, storage: serverAdministration.storage, decisionState: settingsOperations.decisionState,
  decisions: (administrator: Parameters<typeof settingsOperations.decisions>[0]) => settingsOperations.decisions(administrator, { use: null, before: null }), agents: agentsAdministration.agents, plugins: pluginsAdministration.plugins };
type AdministratorRead = keyof typeof administratorReads;

/** What needs the member who asks: for an administrator what is open on the server, for anyone else on their own machines. Its call names a Project the caller may see, which the answer is not about. */
export function signalsTool(declaration: AuthorizationDeclaration & { transport: 'mcp'; action: 'read'; source: { kind: 'server'; selector: 'requireTenancy' } }, schemas: ToolSchemas): ToolOperation {
  return new AdmittedOperation(issuer, declaration, async (decision, { env, now }, clock) => {
    const { subject: { memberId } } = decision;
    if (!memberId) throw new Error('Expected a member admission');
    const guarded = { ...env, db: admittedStore(decision, clock) };
    return dashboardAdmin(decision) ? readSignals(guarded, now, memberId) : readOwnSignals(guarded, memberId, now);
  }, 'signals', schemas);
}

/** One of those reads for an administrator. Its call still names a Project the caller may see, which the answer is not about. */
export function administratorTool(name: AdministratorRead, declaration: AuthorizationDeclaration & { transport: 'mcp'; action: 'admin.read'; source: { kind: 'server'; selector: 'requireTenancy' } },
  schemas: ToolSchemas): ToolOperation {
  return new AdmittedOperation(issuer, declaration, async (decision, { env, now }, clock) => {
    const { scope, subject: { memberId } } = decision;
    if (scope.kind !== 'server' || !dashboardAdmin(decision) || !memberId) throw new Error('Expected an administrator admission');
    return administratorReads[name]({ env: { ...env, db: admittedStore(decision, clock) }, memberId, now });
  }, name, schemas);
}

type ProjectDeclaration = MemberDeclaration & {
  source: { kind: 'path'; parameter?: never };
  subjects: readonly ['member'];
};

type ProjectReadDeclaration = ProjectDeclaration | (MemberDeclaration & { source: { kind: 'query' }; subjects: readonly ['member'] });

type ChildParams = Readonly<Record<'runId' | 'sessionId' | 'child' | 'promptId' | 'planKey' | 'sporeId' | 'grantId' | 'unitId' | 'leaf' | 'capability' | 'jobId' | 'kind' | 'id' | 'switchId' | 'name', string>>;

/** Every path segment a Project's child may be named by. The Project's own segment stays with the decision. */
const childParams = ({ runId, sessionId, child, promptId, planKey, sporeId, grantId, unitId, leaf, capability, jobId, kind, id, switchId, name }: Record<string, string>): ChildParams =>
  ({ runId, sessionId, child, promptId, planKey, sporeId, grantId, unitId, leaf, capability, jobId, kind, id, switchId, name });

export interface ProjectQuery {
  params: ChildParams;
  searchParams: URLSearchParams;
}

/** The query a read decodes. The Projects it names are the decision's to admit, so they never arrive here. */
function unselected(searchParams: URLSearchParams): URLSearchParams {
  const query = new URLSearchParams(searchParams);
  query.delete('project');
  return query;
}

/** The reads of one Project a page and a tool share, so both answer alike. */
function projectReads(db: RelationalStore, key: ProjectKey, readable: AdmittedProjects, reader: string, { env, now }: Pick<SessionInput, 'env' | 'now'>) {
  const mask = () => openCaptureMask({ ...env, db });
  return {
    db, key, now, mask, /** Where a related session may be told from: every Project the caller may read. */ readable, content: { db, blobs: env.blobs },
    family: (sessionId: string, options: FamilyRequest) => sessionFamily({ db, mask }, key, readable, sessionId, options),
    search: (request: SearchRequest) => searchDeployment({ ...env, db }, key, request, reader, now),
  };
}

/** Only the factory sees storage. The bound read takes the decoded child coordinates alone. */
function readBindings(db: RelationalStore, decision: Authorized, transport: SessionInput) {
  const { env, now } = transport;
  const { scope, memberId } = dashboardProject(decision);
  const key = projectKey(scope);
  const reads = projectReads(db, key, callerProjects(scope), `member:${memberId}`, transport);
  const { content } = reads;
  const admin = dashboardAdmin(decision);
  const repositories = projectRepositories({ ...env, db });
  return {
    ...reads, memberId, admin,
    fleetWaits: (tasks: readonly (string | null)[]) => fleetWaits({ ...env, db }, tasks, now, admin),
    canCancel: (runId: string, startedBy: string | null) => projectsAction(decision.subject, dashboardPolicies.runsCancel,
      { projectId: key.projectId, runId, requestedBy: startedBy ?? undefined }),
    removalStanding: () => removalStanding(db, key.projectId),
    ownDeletionPreview: (sessionIds: readonly string[]) => ownDeletionPreview(db, key, sessionIds, memberId),
    sessionDeletion: (sessionId: string) => sessionDeletionOffer(db, key, sessionId, memberId, ownerMemberId => projectsAction(decision.subject,
      dashboardPolicies.sessionDelete, { projectId: key.projectId, id: sessionId, ownerMemberId })),
    blob: () => RawResourceReader.admittedBlob(content, decision),
    transcripts: (sessionId: string, options: TranscriptOptions) => RawResourceReader.transcriptPage(content, decision, sessionId, options),
    setAside: (sessionId: string) => RawResourceReader.sessionCounts(content, decision, sessionId),
    sessionWaits: (sessionId: string) => readSessionWaits({ ...env, db }, { projectId: key.projectId, sessionId, now, includeSignIn: admin }),
    repository: async () => ({
      repository: await repositories.describe(key.projectId), disconnected: await repositories.disconnected(key.projectId), appConfigured: githubAppConfigured(env),
    }),
    repositoryRemote: async () => await repositories.describe(key.projectId) !== null ? null : remoteMatch({ ...env, db }, now, key.projectId),
    taskStart: async (task: string) => {
      const [preview, allowance] = await Promise.all([
        readTaskStartPreview({ ...env, db }, callerProjects(scope), key.projectId, task, memberId, now, admin),
        memberAllowance({ ...env, db }, { actor: { memberId, authority: admin ? 'admin' : 'member' }, now }, task),
      ]);
      return { ...preview, allowance };
    },
  };
}

export type ReadBindings = ReturnType<typeof readBindings>;

/** The adapter selects child coordinates. Only the port factory lowers the admitted scope to a storage key. */
export function projectRead<const D extends ProjectReadDeclaration & { action: 'read' | 'enumerate' | 'admin' }, Input, Result>(
  declaration: D,
  decode: (query: ProjectQuery, projectId: string) => Input | Response,
  bind: (bindings: ReadBindings) => (input: Input) => Promise<Result | Response>,
  present: (result: Result, input: Input) => Response = ok,
  answerSchema?: ObjectSchema,
) {
  return memberOperation<D>(declaration, async (db, decision, _memberId, transport) => {
    const bindings = readBindings(db, decision, transport);
    const input = decode({ params: childParams(transport.params), searchParams: unselected(transport.searchParams) }, bindings.key.projectId);
    if (input instanceof Response) return input;
    const read = bind(bindings);
    const result = await read(input);
    return result instanceof Response ? result : present(result, input);
  }, answerSchema);
}

/** The Projects a read covers, as its answer may name them. */
export type NamedProjects = 'all' | readonly string[];

/** Only the factory sees storage. Every bound read covers exactly the admitted Projects. */
function setBindings(db: RelationalStore, decision: Authorized, { env, now }: SessionInput) {
  const { scope, memberId } = dashboardProjects(decision);
  const admitted = admittedProjects(scope);
  const readable = callerProjects(scope);
  const admin = dashboardAdmin(decision);
  const named: NamedProjects = admitted.kind === 'named' ? admitted.projectIds : 'all';
  return {
    db, named, admitted, readable, memberId, now, admin,
    search: (request: SearchRequest) => searchAcross({ ...env, db }, admitted, request, `member:${memberId}`, now),
    taskDescriptions: () => readTaskDescriptions({ ...env, db }, admitted),
    workNow: (cursor: ProjectCursor | null) => readWorkNow({ ...env, db }, admitted, readable, now, admin, cursor, decision.subject.role, memberId),
  };
}

type SetDeclaration = MemberDeclaration & { source: { kind: 'set' }; subjects: readonly ['member']; action: 'read' };

/** A read across Projects. The adapter selects the page and filters, and the port covers the admitted Projects alone. */
export function projectSetRead<const D extends SetDeclaration, Input, Result>(
  declaration: D,
  decode: (searchParams: URLSearchParams, facts: { named: NamedProjects; now: number }) => Input | Response,
  bind: (bindings: ReturnType<typeof setBindings>) => (input: Input) => Promise<Result | Response>,
  present: (result: Result) => Response = ok,
  answerSchema?: ObjectSchema,
) {
  return memberOperation<D>(declaration, async (db, decision, _memberId, transport) => {
    const bindings = setBindings(db, decision, transport);
    const input = decode(unselected(transport.searchParams), bindings);
    if (input instanceof Response) return input;
    const result = await bind(bindings)(input);
    return result instanceof Response ? result : present(result);
  }, answerSchema);
}

const commandPolicies = {
  archive: dashboardPolicies.projects,
  unarchive: dashboardPolicies.projects,
  remove: dashboardPolicies.projects,
  rename: dashboardPolicies.projects,
  planStatus: dashboardPolicies.planStatus,
  title: dashboardPolicies.projects,
  endSession: dashboardPolicies.projects,
  deleteSession: dashboardPolicies.sessionDelete,
  deleteOwnSessions: dashboardPolicies.ownSessionsDelete,
  issueGrant: dashboardPolicies.grants,
  rotateGrant: dashboardPolicies.grants,
  revokeGrant: dashboardPolicies.grants,
  undoCuration: dashboardPolicies.projects,
  retireSpore: dashboardPolicies.projects,
  restoreSpore: dashboardPolicies.projects,
  eraseSpore: dashboardPolicies.sporeErase,
  setCapability: dashboardPolicies.projects,
  saveRepository: dashboardPolicies.projectConnections,
  connectRepository: dashboardPolicies.projectConnections,
  removeRepository: dashboardPolicies.projectConnections,
  saveReleaseTracking: dashboardPolicies.projectConnections,
  requestReleaseCheck: dashboardPolicies.projectConnections,
  addSearchQuestion: dashboardPolicies.searchQuestions,
  removeSearchQuestion: dashboardPolicies.searchQuestions,
  requestSearchCheck: dashboardPolicies.searchQuestions,
} as const satisfies Record<ProjectCommand, ProjectDeclaration>;

const commands: { readonly [N in ProjectCommand]: (actor: ProjectActor, input: CommandInput<N>) => Promise<CommandResult<N>> } = projectCommands;

/** Every body field a command may read. A Project named in a body is the decision's to admit, so it never arrives here. */
const COMMAND_FIELDS = [
  'name', 'label', 'expires_in_days', 'reason', 'status', 'revision', 'value', 'reset', 'enabled', 'agent', 'sessionId', 'sessionIds',
  'installationId', 'repositoryId', 'branch', 'url', 'username', 'credential', 'githubRepo',
  'productionRefs', 'integrationRefs', 'packageMap', 'includeUnknown', 'maxLookups', 'question', 'answer', 'kind', 'key', 'seen', 'choice',
] as const;

/** `form` tells an object body from other JSON and from text that is not JSON. A field the body leaves out is absent. */
export interface CommandRequest {
  params: ChildParams;
  form: BodyForm;
  fields: Readonly<Partial<Record<typeof COMMAND_FIELDS[number], unknown>>>;
  ifMatch?: string;
}

const commandRequest = ({ params, form, body, ifMatch }: SessionInput): CommandRequest => ({
  params: childParams(params), form, ifMatch,
  fields: Object.fromEntries(COMMAND_FIELDS.filter(name => Object.hasOwn(body, name)).map(name => [name, body[name]])),
});

interface CommandAnswers {
  /** Words the owner's own refusals; it throws on what it does not know. */
  refuse?: (error: unknown) => Response;
  answerSchema?: ObjectSchema;
}

async function answered<Result>(run: () => Promise<Result>, present: (result: Result) => Response, refuse?: (error: unknown) => Response) {
  let result: Result;
  try { result = await run(); }
  catch (error) {
    if (!refuse) throw error;
    return refuse(error);
  }
  return present(result);
}

/** The route names a command, which brings its own policy, and only decodes the ask and words the answer. */
export function projectCommand<const N extends ProjectCommand>(
  name: N,
  decode: (request: CommandRequest, projectId: string) => CommandInput<N> | Response,
  present: (result: CommandResult<N>, facts: { projectId: string; memberId: string; input: CommandInput<N> }) => Response,
  { refuse, answerSchema }: CommandAnswers = {},
) {
  const run = commands[name];
  return memberOperation<(typeof commandPolicies)[N]>(commandPolicies[name], async (db, decision, memberId, transport) => {
    const { env, origin, now } = transport;
    const { scope } = dashboardProject(decision);
    const { projectId } = projectKey(scope);
    const input = decode(commandRequest(transport), projectId);
    if (input instanceof Response) return input;
    return answered(() => run({ env: { ...env, db }, scope, memberId, admin: dashboardAdmin(decision), origin, now }, input), result => present(result, { projectId, memberId, input }), refuse);
  }, answerSchema);
}

type DeploymentOperations = typeof deploymentOperations;
type DeploymentOperation = keyof DeploymentOperations;
type DeploymentInput<N extends DeploymentOperation> = Parameters<DeploymentOperations[N]> extends [unknown, infer Input] ? Input : undefined;
type DeploymentResult<N extends DeploymentOperation> = Awaited<ReturnType<DeploymentOperations[N]>>;

const deploymentPolicies = {
  signals: dashboardPolicies.signals,
  decisions: dashboardPolicies.signals,
  decideSignal: dashboardPolicies.signals,
  undoDecision: dashboardPolicies.signals,
  setLeaf: dashboardPolicies.setting,
  reread: dashboardPolicies.reread,
} as const satisfies Record<DeploymentOperation, MemberDeclaration>;

const operations: { readonly [N in DeploymentOperation]: (actor: DeploymentActor, input: DeploymentInput<N>) => Promise<DeploymentResult<N>> } = deploymentOperations;

/** The same for an operation a request points at the Deployment, where the decision is verified as an unrestricted administrator's, or at one Project of it. `target` says which the decision admitted. */
export function deploymentOperation<const N extends DeploymentOperation>(
  name: N,
  decode: (request: CommandRequest, target: 'project' | 'deployment') => DeploymentInput<N> | Response,
  present: (result: DeploymentResult<N>) => Response,
  { refuse, answerSchema }: CommandAnswers = {},
) {
  const run = operations[name];
  return memberOperation<(typeof deploymentPolicies)[N]>(deploymentPolicies[name], async (db, decision, memberId, transport) => {
    const maintenance = decision.scope.kind === 'server' ? maintenanceAdmission(decision).maintenance : undefined;
    const scope = decision.scope.kind === 'server' ? null : dashboardProject(decision).scope;
    const input = decode(commandRequest(transport), scope === null ? 'deployment' : 'project');
    if (input instanceof Response) return input;
    return answered(() => run({ env: { ...transport.env, db }, scope, memberId, origin: transport.origin, now: transport.now, maintenance }, input), present, refuse);
  }, answerSchema);
}

export interface ServerQuery extends Pick<SessionInput, 'params' | 'searchParams' | 'form' | 'ifMatch'> { fields: Readonly<Record<string, unknown>> }

/** An administrator's operations on the server itself. The decision is verified as theirs before anything no Project bounds is reached. */
const administers = <D extends MemberDeclaration, O extends Operations>(declaration: D, operations: { readonly [N in keyof O]: (actor: MaintenanceAdministrator, input: AskOf<O, N>) => Promise<ResultOf<O, N>> }) =>
  <const N extends keyof O>(name: N, decode: (query: ServerQuery) => AskOf<O, N> | Response, present: (result: ResultOf<O, N>) => Response = ok, answerSchema?: ObjectSchema) =>
    memberOperation<D>(declaration, async (db, decision, _memberId, { env, now, params, searchParams, form, body, ifMatch }) => {
      const administrator = maintenanceAdmission(decision);
      const input = decode({ params, searchParams: unselected(searchParams), form, fields: body, ifMatch });
      return input instanceof Response ? input : present(await operations[name]({ env: { ...env, db }, ...administrator, now }, input));
    }, answerSchema);

export const administerServer = administers<typeof dashboardPolicies.settings, typeof serverAdministration>(dashboardPolicies.settings, serverAdministration);

/** The same for how it runs: its task overrides, its models, one leaf put back to its built-in value, and its provider credentials. */
export const administerSettings = administers<typeof dashboardPolicies.settings, typeof settingsOperations>(dashboardPolicies.settings, settingsOperations);
export const administerReset = administers<typeof dashboardPolicies.settingReset, typeof settingReset>(dashboardPolicies.settingReset, settingReset);
export const administerSecrets = administers<typeof dashboardPolicies.keys, typeof secretOperations>(dashboardPolicies.keys, secretOperations);

/** The same for the one list of who does Myco's work, its logins and their tests. */
export const administerAgents = administers<typeof dashboardPolicies.keys, typeof agentsAdministration>(dashboardPolicies.keys, agentsAdministration);

/** The same for its plugins. */
export const administerPlugins = administers<typeof dashboardPolicies.settings, typeof pluginsAdministration>(dashboardPolicies.settings, pluginsAdministration);

/** The same for its recovery producer. */
export const administerBackups = administers<typeof dashboardPolicies.backups, typeof recoveryAdministration>(dashboardPolicies.backups, recoveryAdministration);

/** The same for its GitHub App and the repositories that connects. */
export const administerRepositories = administers<typeof dashboardPolicies.settings, typeof repositoryAdministration>(dashboardPolicies.settings, repositoryAdministration);

type TelemetryKeys = typeof telemetryKeyOperations;
type TelemetryKeyName = keyof TelemetryKeys;
const telemetryKeyPolicies = {
  list: dashboardPolicies.settings,
  issue: dashboardPolicies.settings,
  rotate: dashboardPolicies.telemetryKey,
  revoke: dashboardPolicies.telemetryKey,
  forget: dashboardPolicies.telemetryKey,
} as const satisfies Record<TelemetryKeyName, MemberDeclaration>;

const telemetryKeys: { readonly [N in TelemetryKeyName]: (actor: TelemetryKeyActor, input: AskOf<TelemetryKeys, N>) => Promise<ResultOf<TelemetryKeys, N>> } = telemetryKeyOperations;

/** The same for the keys orchestrators send telemetry with, at the time the request's body had arrived by. The key a path names is the decision's, so it is never decoded. */
export function telemetryKeyOperation<const N extends TelemetryKeyName>(name: N, decode: (body: DecodedBody) => AskOf<TelemetryKeys, N> | Response,
  present: (result: ResultOf<TelemetryKeys, N>) => Response, answerSchema?: ObjectSchema) {
  return memberOperation<(typeof telemetryKeyPolicies)[N]>(telemetryKeyPolicies[name], async (db, decision, _memberId, { origin, form, body }, clock) => {
    const memberId = unrestrictedAdmission(decision);
    const input = decode(form === 'object' ? { form, fields: body } : { form });
    return input instanceof Response ? input
      : present(await telemetryKeys[name]({ db, memberId, now: clock(), endpoint: origin, keyId: () => admittedTelemetryKey(decision) }, input));
  }, answerSchema);
}

type RunnerAdministration = typeof runnerAdministrationOperations;
type RunnerAdministrationName = keyof RunnerAdministration;
const runnerAdministrationPolicies = {
  approve: dashboardPolicies.runnerFleet,
  workCheck: dashboardPolicies.runnerFleet,
  recredential: dashboardPolicies.runners,
  pause: dashboardPolicies.runners,
  resume: dashboardPolicies.runners,
  remove: dashboardPolicies.runners,
  rename: dashboardPolicies.runners,
  requestUpdate: dashboardPolicies.runners,
} as const satisfies Record<RunnerAdministrationName, MemberDeclaration>;

const runnerAdministrations: { readonly [N in RunnerAdministrationName]: (actor: RunnerAdministrator, input: AskOf<RunnerAdministration, N>) => Promise<ResultOf<RunnerAdministration, N>> } = runnerAdministrationOperations;

/** The same for the Deployment's runners, at the time the request's body had arrived by. The runner a path names is the decision's, so it is never decoded. */
export function runnerAdministration<const N extends RunnerAdministrationName>(name: N, decode: (body: DecodedBody) => AskOf<RunnerAdministration, N> | Response,
  present: (result: ResultOf<RunnerAdministration, N>) => Response, refuse?: (error: unknown) => Response) {
  return memberOperation<(typeof runnerAdministrationPolicies)[N]>(runnerAdministrationPolicies[name], async (db, decision, _memberId, { env, form, body }, clock) => {
    const memberId = unrestrictedAdmission(decision);
    const input = decode(form === 'object' ? { form, fields: body } : { form });
    if (input instanceof Response) return input;
    return answered(() => runnerAdministrations[name]({ env: { ...env, db }, memberId, now: clock(), runnerId: () => namedRunner(decision) }, input), present, refuse);
  });
}

type DeploymentSummaries = typeof deploymentSummaries;
type SummaryName = keyof DeploymentSummaries;
type SummaryInput<N extends SummaryName> = Parameters<DeploymentSummaries[N]> extends [unknown, infer Input] ? Input : undefined;
type SummaryResult<N extends SummaryName> = Awaited<ReturnType<DeploymentSummaries[N]>>;

const summaryPolicies = {
  projects: dashboardPolicies.summary,
  status: dashboardPolicies.summary,
  setup: dashboardPolicies.setup,
  kpis: dashboardPolicies.measures,
  presence: dashboardPolicies.ownFacts,
  sharing: dashboardPolicies.ownFacts,
  plugins: dashboardPolicies.ownFacts,
  fleet: dashboardPolicies.fleet,
  removedRunners: dashboardPolicies.fleet,
  runnerRuns: dashboardPolicies.fleet,
  settings: dashboardPolicies.settings,
  embeddingSwitch: dashboardPolicies.settings,
  passedOver: dashboardPolicies.settings,
} as const satisfies Record<SummaryName, MemberDeclaration>;

const summaries: { readonly [N in SummaryName]: (viewer: SummaryViewer, input: SummaryInput<N>) => Promise<SummaryResult<N>> } = deploymentSummaries;

/** The route names a summary, which brings its own policy, and only decodes the page asked for and words the answer. */
export function deploymentSummary<const N extends SummaryName>(
  name: N,
  decode: (query: { runnerId: string; searchParams: URLSearchParams }) => SummaryInput<N> | Response,
  present: (result: SummaryResult<N>, facts: { admin: boolean; input: SummaryInput<N> }) => Response = ok,
) {
  const read = summaries[name];
  return memberOperation<(typeof summaryPolicies)[N]>(summaryPolicies[name], async (db, decision, _memberId, { env, now, params, searchParams }) => {
    const { projects, memberId, tokenId } = summaryViewer(decision);
    if (tokenId) throw new Error('Expected a dashboard admission');
    const input = decode({ runnerId: params.runnerId ?? '', searchParams: unselected(searchParams) });
    if (input instanceof Response) return input;
    const admin = dashboardAdmin(decision);
    return present(await read({ env: { ...env, db }, memberId, owner: decision.subject.role === 'owner', admin, admitted: admittedProjects(projects), now }, input), { admin, input });
  });
}

type CredentialSummaries = typeof credentialSummaries;
const credentialPolicies = { projects: dashboardPolicies.summary, status: dashboardPolicies.ownFacts } as const satisfies Record<keyof CredentialSummaries, MemberDeclaration>;
const ownSummaries: { readonly [N in keyof CredentialSummaries]: (viewer: CredentialViewer) => ReturnType<CredentialSummaries[N]> } = credentialSummaries;

/** The same over a member's own credential. `refuse` judges the body before anything is read. */
export function credentialSummary<const N extends keyof CredentialSummaries>(
  name: N, refuse: (body: DecodedBody) => Response | undefined, present: (result: Awaited<ReturnType<CredentialSummaries[N]>>) => Response,
) {
  const read = ownSummaries[name];
  return memberOperation<(typeof credentialPolicies)[N]>(credentialPolicies[name], async (db, decision, _memberId, { env, form, body }) => {
    const { projects, tokenId } = summaryViewer(decision);
    if (!tokenId) throw new Error('Expected a credential admission');
    const refusal = refuse(form === 'object' ? { form, fields: body } : { form });
    if (refusal) return refusal;
    return present(await read({ env: { ...env, db }, tokenId, deploymentId: decision.subject.deploymentId, admin: dashboardAdmin(decision), admitted: admittedProjects(projects) }));
  });
}

type OwnResources = typeof ownResources;
type OwnResource = keyof OwnResources;
type OwnInput<N extends OwnResource> = Parameters<OwnResources[N]> extends [unknown, infer Input] ? Input : undefined;
type OwnResult<N extends OwnResource> = Awaited<ReturnType<OwnResources[N]>>;

const ownPolicies = {
  credentials: dashboardPolicies.credentialList,
  credentialActivity: dashboardPolicies.credentials,
  revokeCredential: dashboardPolicies.credentialStop,
  machines: dashboardPolicies.machineList,
  machine: dashboardPolicies.machineList,
  uncaptured: dashboardPolicies.machineList,
  signals: dashboardPolicies.machineList,
  signalDecisions: dashboardPolicies.machineSettingsRead,
  decideSignal: dashboardPolicies.machineSettings,
  undoDecision: dashboardPolicies.machineSettings,
  machineActivity: dashboardPolicies.machineRead,
  stopMachine: dashboardPolicies.machineStop,
  renameMachine: dashboardPolicies.machines,
  machineSettings: dashboardPolicies.machineSettingsRead,
  setMachineSetting: dashboardPolicies.machineSettings,
} as const satisfies Record<OwnResource, MemberDeclaration>;

const resources: { readonly [N in OwnResource]: (actor: OwnActor, input: OwnInput<N>) => Promise<OwnResult<N>> } = ownResources;

interface OwnQuery extends Pick<CommandRequest, 'form' | 'fields'> {
  searchParams: URLSearchParams;
  leaf: string;
  /** The record of the machine's that the path names, where it names one. */
  id: string;
  /** Named only where the operation searches the member's scope for it. A machine the decision resolved never arrives here. */
  machineId: string;
}

/** The route names an operation on the member's own credentials or machines, which brings its own policy. */
export function ownResource<const N extends OwnResource>(
  name: N, decode: (query: OwnQuery) => OwnInput<N> | Response, present: (result: OwnResult<N>) => Response = ok,
) {
  const run = resources[name], policy = ownPolicies[name];
  return memberOperation<(typeof ownPolicies)[N]>(policy, async (db, decision, _memberId, transport) => {
    const { memberId, target, tokenId, projects } = ownAdmission(decision);
    if (tokenId) throw new Error('Expected a dashboard admission');
    const { form, fields, params: { leaf, id } } = commandRequest(transport);
    const input = decode({ form, fields, leaf, id, searchParams: unselected(transport.searchParams), machineId: policy.resolver === 'deployment' ? transport.params.machineId ?? '' : '' });
    if (input instanceof Response) return input;
    const { subject } = decision;
    return present(await run({
      env: { ...transport.env, db }, memberId, origin: transport.origin, now: transport.now, admitted: admittedProjects(projects),
      machines: dashboardAdmin(decision) ? { all: true } : { all: false, memberId },
      credentials: () => credentialListScope(subject),
      target() {
        if (target === undefined) throw new Error('This operation admits no one resource');
        return target;
      },
      canStop: claimant => projectsAction(subject, dashboardPolicies.machineStop,
        { ownerMemberId: claimant, claimantMemberId: claimant, protectedOwner: claimant === subject.ownerId }),
    }, input));
  });
}

type CredentialOperations = typeof credentialOperations;
type CredentialOperation = keyof CredentialOperations;
type CredentialInput<N extends CredentialOperation> = Parameters<CredentialOperations[N]> extends [unknown, infer Input] ? Input : undefined;
type CredentialResult<N extends CredentialOperation> = Awaited<ReturnType<CredentialOperations[N]>>;

const presentedPolicies = {
  refresh: dashboardPolicies.credentialStop,
  revoke: dashboardPolicies.credentialStop,
  reportRepository: dashboardPolicies.machineReport,
  settleRepository: dashboardPolicies.machineReport,
  reportHarnesses: dashboardPolicies.machineReport,
  settings: dashboardPolicies.memberSettings,
  enableServerUpdates: dashboardPolicies.memberServerUpdates,
  setCaptureFolders: dashboardPolicies.machineSettings,
} as const satisfies Record<CredentialOperation, MemberDeclaration>;

const presentedOperations: { readonly [N in CredentialOperation]: (actor: CredentialActor, input: CredentialInput<N>) => Promise<CredentialResult<N>> } = credentialOperations;

/** The same for what a machine does over the credential it presents. The member, credential and machine are the decision's. */
export function credentialOperation<const N extends CredentialOperation>(
  name: N, decode: (body: DecodedBody) => CredentialInput<N> | Response, present: (result: CredentialResult<N>) => Response,
) {
  const run = presentedOperations[name];
  return memberOperation<(typeof presentedPolicies)[N]>(presentedPolicies[name], async (db, decision, _memberId, { env, now, form, body, credential }, clock) => {
    const { memberId, tokenId, machineId, projects } = ownAdmission(decision);
    if (!tokenId || !machineId || !credential) throw new Error('Expected a credential admission');
    const input = decode(form === 'object' ? { form, fields: body } : { form });
    if (input instanceof Response) return input;
    const { report, ...presented } = credential;
    return present(await run({ env: { ...env, db }, memberId, tokenId, machineId, admin: dashboardAdmin(decision), presented, exchange: machineExchange(db, { memberId, machineId, tokenId, admitted: admittedProjects(projects) }, report, clock), now }, input));
  });
}

type Administration = typeof administrationOperations;
type AdministrationName = keyof Administration;
type AdministrationInput<N extends AdministrationName> = Parameters<Administration[N]> extends [unknown, infer Input] ? Input : undefined;
type AdministrationResult<N extends AdministrationName> = Awaited<ReturnType<Administration[N]>>;

const administrationPolicies = {
  members: dashboardPolicies.directory,
  everyMember: dashboardPolicies.ownership,
  revokeMember: dashboardPolicies.memberRemoval,
  renameMember: dashboardPolicies.people,
  linkMember: dashboardPolicies.people,
  addProjectMember: dashboardPolicies.placeMember,
  removeProjectMember: dashboardPolicies.placeMember,
  leaveProject: dashboardPolicies.leaveProject,
  memberships: dashboardPolicies.placement,
  ownMemberships: dashboardPolicies.ownMemberships,
  projectMembers: dashboardPolicies.projects,
  placement: dashboardPolicies.placement,
  unresolvedPlacements: dashboardPolicies.placement,
  dismissPlacement: dashboardPolicies.placement,
  invitations: dashboardPolicies.invitations,
  invite: dashboardPolicies.invite,
  revokeInvitation: dashboardPolicies.invitations,
  previewDevice: dashboardPolicies.deviceRequest,
  approveDevice: dashboardPolicies.deviceApproval,
  denyDevice: dashboardPolicies.deviceRequest,
  ownership: dashboardPolicies.ownership,
  bootstrapOwner: dashboardPolicies.settings,
  transferOwnership: dashboardPolicies.ownerActs,
  changeRole: dashboardPolicies.roles,
  changeNamedRole: dashboardPolicies.ownerActs,
  rawClaims: dashboardPolicies.rawClaims,
  claimRaw: dashboardPolicies.rawClaims,
} as const satisfies Record<AdministrationName, MemberDeclaration>;

const administrations: { readonly [N in AdministrationName]: (actor: Administrator, input: AdministrationInput<N>) => Promise<AdministrationResult<N>> } = administrationOperations;

interface AdministrationQuery {
  searchParams: URLSearchParams;
  form: BodyForm;
  /** An invitation's recipient and Project are the decision's, so they never arrive here. */
  fields: Readonly<Record<string, unknown>>;
  /** The invitation a path names. */
  id: string;
  /** The member the decision admitted as the target, which a body may only agree with. */
  target?: string;
  /** The body names a recipient in no member's grammar, so the decision looked for none. */
  unreadableRecipient: boolean;
}

const administrationOver = (transport: 'session' | 'credential') => <const N extends AdministrationName>(
  name: N, decode: (query: AdministrationQuery) => AdministrationInput<N> | Response, present: (result: AdministrationResult<N>) => Response = ok,
  refuse?: (error: unknown) => Response,
) => {
  const run = administrations[name], policy = administrationPolicies[name];
  return memberOperation<(typeof administrationPolicies)[N]>(policy, async (db, decision, _memberId, { env, now, params, searchParams, body, form, visitor }) => {
    const { memberId, tokenId, target, projectId } = administrationAdmission(decision);
    if ((transport === 'credential') !== (tokenId !== undefined)) throw new Error(`Expected a ${transport} admission`);
    const { memberId: named, projectId: _project, ...fields } = body;
    const invites = policy.resolver === 'enrollment';
    const input = decode({ searchParams, form, id: params.id ?? '', target: target?.id, fields: invites ? fields : body,
      unreadableRecipient: invites && named !== undefined && target === null });
    if (input instanceof Response) return input;
    return answered(() => run({
      env: { ...env, db }, memberId, role: dashboardAdmin(decision) ? 'admin' : 'member', now, recipient: target, projectId,
      target() {
        if (target === null) throw new Error('This operation admits no one member');
        return target;
      },
      visitor() {
        if (!visitor) throw new Error('Expected a dashboard session');
        return visitor;
      },
    }, input), present, refuse);
  });
};

/** The route names an operation on the Deployment's people, which brings its own policy, over a dashboard session. */
export const administration = administrationOver('session');
/** The same over the credential a member presents. */
export const credentialAdministration = administrationOver('credential');

/** The route names where a person creates a Project from, which brings its own policy. No request chooses its id but an administrator's that moves a 1.4 Project here; a repository's address comes with the name, where its request has one. */
function creationOver(declaration: typeof dashboardPolicies.projectCreate | typeof dashboardPolicies.joinCreate) {
  return (decode: (request: { form: BodyForm; fields: Readonly<Record<string, unknown>> }) => Parameters<typeof createOrJoinProject>[1] | Response,
    present: (result: PlacedProject, now: number) => Response) =>
    memberOperation(declaration, async (db, decision, _memberId, { env, now, form, body }, clock) => {
      const creator = creationAdmission(decision);
      const input = decode({ form, fields: body });
      if (input instanceof Response) return input;
      const result = await createOrJoinProject({ ...creator, db, now }, input);
      if ('refused' in result && result.refused === 'held' && input.remote !== null) noteHeldPerson({ ...env, db }, creator.memberId, { remote: input.remote }, now);
      if (!('refused' in result) && result.created && input.remote !== null) {
        connectAfterBinding({ ...env, db: admittedStore(decision, clock) }, { projectId: result.projectId, remote: input.remote, boundBy: creator.memberId }, clock);
      }
      return present(result, now);
    });
}

/** Creates a Project from the dashboard. */
export const createProjectOperation = creationOver(dashboardPolicies.projectCreate);
/** Creates a Project over a member's credential. */
export const joinProjectOperation = creationOver(dashboardPolicies.joinCreate);

type Placements = typeof placementOperations;
type PlacementName = keyof Placements;
type PlacementInput<N extends PlacementName> = Parameters<Placements[N]> extends [unknown, infer Input] ? Input : undefined;
type PlacementResult<N extends PlacementName> = Awaited<ReturnType<Placements[N]>>;

const placementPolicies = {
  resolve: dashboardPolicies.repositoryResolve,
  connect: dashboardPolicies.repositoryConnect,
  dismiss: dashboardPolicies.repositoryAsking,
  restore: dashboardPolicies.repositoryAsking,
} as const satisfies Record<PlacementName, MemberDeclaration>;

const placements: { readonly [N in PlacementName]: (actor: PlacementActor, input: PlacementInput<N>) => Promise<PlacementResult<N>> } = placementOperations;

/**
 * The route names an operation on one repository of a machine, which brings its own policy. The machine, repository,
 * remote and Project it acts on are the decision's: the route judges the words a request named them in, and the answer
 * may name the machine and repository again.
 */
export function repositoryOperation<const N extends PlacementName>(
  name: N, decode: (request: { form: BodyForm; fields: Readonly<Record<string, unknown>> }) => PlacementInput<N> | Response,
  present: (result: PlacementResult<N>, named: { machineId: string; rootKey: string }) => Response,
) {
  const run = placements[name];
  return memberOperation<(typeof placementPolicies)[N]>(placementPolicies[name], async (db, decision, _memberId, { env, now, form, body }, clock) => {
    const { placed, ...actor } = placementAdmission(decision);
    const input = decode({ form, fields: body });
    if (input instanceof Response) return input;
    if (placed === null) throw new Error('Expected a repository on an admitted machine');
    const connectLater: PlacementActor['connectLater'] = binding => connectAfterBinding({ ...env, db: admittedStore(decision, clock) }, binding, clock);
    const heldLater: PlacementActor['heldLater'] = remote => noteHeldPerson({ ...env, db }, actor.memberId, { remote }, now);
    const { machineId, rootKey } = placed;
    return present(await run({ ...actor, db, now, placed, connectLater, heldLater }, input), { machineId, rootKey });
  });
}

/** Names the Project the decision found behind a remote, while it accepts capture. `refuse` judges a remote nothing was looked up for. */
export function remoteLookupOperation(refuse: () => Response, present: (project: { projectId: string; name: string } | null) => Response) {
  return memberOperation(dashboardPolicies.remoteLookup, async (db, decision) => {
    const key = lookupDestination(decision);
    return key === null ? refuse() : present(await capturingProject(db, key.projectId));
  });
}

/**
 * Stores one event a machine ships. The Project, credential and machine are the decision's, and its store carries every
 * write, from preparing a body to the commit that publishes it. The envelope arrives as sent, since its digest covers it.
 */
export function eventOperation(present: (result: IngestResult) => Response) {
  return memberOperation(dashboardPolicies.events, async (db, decision, _memberId, { env, now, form, body, delivery }) => {
    const { writer, settle } = captureAdmission(decision);
    if (!delivery) throw new Error('Expected a delivered event');
    return present(await captureEvent({ ...env, db, settle }, { ...writer, ...delivery, now }, form === 'object' ? body : form === 'json' ? null : undefined));
  });
}

/**
 * Stores the bytes a machine uploads. It receives their digest, media type, declared length and unread stream, and takes
 * the Project, the credential and the member from the decision. The store guards each step by itself, so bytes the object
 * store already holds are published only under authority that still stands. Null when the upload outlived its reservation.
 */
export function uploadOperation(present: (result: BlobResult | null) => Response) {
  return memberOperation(dashboardPolicies.upload, async (db, decision, _memberId, { env, now, upload }, clock) => {
    const { memberId, writer: { projectId, tokenId }, settle } = captureAdmission(decision);
    if (!upload) throw new Error('Expected an upload');
    return present(await storeUpload({ db, blobs: env.blobs, platform: env.platform, settle }, { projectId, tokenId, memberId, now, clock }, upload));
  });
}

type MachineDeclaration = MemberDeclaration & { source: { kind: 'header' }; resolver: 'project'; subjects: readonly ['member'] };

/** A machine at the Project its request named. The decision supplies all three, and its store carries every write. */
function projectMachine(db: RelationalStore, decision: Authorized, { now }: SessionInput) {
  const { memberId, writer } = machineAdmission(decision);
  const { projectId, machineId } = writer;
  return {
    db, projectId, machineId, memberId, now,
    /** Answers a fault of the request's own making, which sending it again would not mend. `facts` join the answer. */
    refuse: (refusal: Refusal, facts: Readonly<Record<string, unknown>> = {}) => Response.json({ ...refused(writer, refusal), ...facts }),
  };
}
export type ProjectMachine = ReturnType<typeof projectMachine>;

/** The body as the request sent it, without a Project it names: that one is the decision's to admit. */
function machineBody({ form, body: { projectId: _project, ...fields } }: SessionInput): DecodedBody {
  return form === 'object' ? { form, fields } : { form };
}

/** What a machine reads or settles at the Project its request named. */
export function machineOperation<const D extends MachineDeclaration>(declaration: D, serve: (machine: ProjectMachine, body: DecodedBody) => Promise<Response>) {
  return memberOperation<D>(declaration, (db, decision, _memberId, input) => serve(projectMachine(db, decision, input), machineBody(input)));
}

/** The same with the Project's one spore writer, bound to who is writing. A decision that admitted an import admitted an administrator. */
function sporeMachine(db: RelationalStore, decision: Authorized, input: SessionInput) {
  const machine = projectMachine(db, decision, input);
  const { projectId, machineId, memberId, now } = machine;
  return {
    ...machine,
    write: (change: Record<string, unknown>, saveId?: string) => writeSpore(change,
      { env: { ...input.env, db }, projectId, now, saveId, principal: { kind: 'member', memberId, machineId, imports: decision.action === 'admin' } }),
  };
}
export type SporeMachine = ReturnType<typeof sporeMachine>;

export function sporeOperation(serve: (machine: SporeMachine, body: DecodedBody) => Promise<Response>) {
  return memberOperation(dashboardPolicies.machineSporeWrites, (db, decision, _memberId, input) => serve(sporeMachine(db, decision, input), machineBody(input)));
}

/**
 * The same with what composing a block takes. What follows the answer carries the same decision through a store of its
 * own.
 */
function contextMachine(db: RelationalStore, decision: Authorized, input: SessionInput, clock: () => number) {
  const { env, credential, timings } = input;
  const machine = projectMachine(db, decision, input);
  const { memberId, now } = machine;
  const { writer } = machineAdmission(decision);
  const guarded = { ...env, db };
  const later = () => ({ ...env, db: admittedStore(decision, clock) });
  return {
    ...machine, timings,
    classifyError: env.platform?.classifyError,
    mask: () => captureMask(guarded),
    semantic: () => resolveSemanticSearch(guarded),
    notes: promptNotes(later(), { projectId: machine.projectId }, (record, at) => recordDecisionLater(later(), { projectId: machine.projectId }, record, at)),
    stoppedWork: dashboardAdmin(decision) ? () => stoppedWorkLine(guarded, now) : undefined,
    startTurnLater: (sessionId: string, promptId: string | null, askedAt: number | null) => noteTurnStarted(later(), { ...writer, now }, sessionId, promptId, askedAt),
    settings() {
      if (!credential) throw new Error('Expected a credential admission');
      return machineExchange(db, { ...writer, memberId, admitted: admittedProjects(exchangeAdmission(decision).projects) }, credential.report, clock).settings();
    },
  };
}
export type ContextMachine = ReturnType<typeof contextMachine>;

export function contextOperation(serve: (machine: ContextMachine, body: DecodedBody) => Promise<Response>) {
  return memberOperation(dashboardPolicies.machineMemory, (db, decision, _memberId, input, clock) => serve(contextMachine(db, decision, input, clock), machineBody(input)));
}

/** Mints the key that links the first administrator's account. */
export function firstLinkOperation(present: (issued: { key: string; expiresAt: number } | null) => Response) {
  return memberOperation(dashboardPolicies.firstLink, async (db, decision, _memberId, { now }) => {
    const { memberId, tokenId } = bootstrapAdmission(decision);
    const issued = await issueIdentityLinkAuthority(db, memberId, now);
    if (issued === null) emit({ kind: 'ingest_refused', memberId, tokenId, reason: 'link_requires_admin' });
    return present(issued);
  });
}

/** Whether an answer may carry what is an administrator's alone. A credential bound to one Project is answered as a member's, whoever holds it. */
function dashboardAdmin({ subject }: Authorized) {
  return (subject.role === 'admin' || subject.role === 'owner') && !subject.boundProjectId;
}

/** Ends the admitted run. The queue it frees is drained through a store of its own. */
export function cancelOperation(present: (runId: string | null) => Response) {
  return memberOperation(dashboardPolicies.runsCancel, async (db, decision, memberId, { env, now }, clock) => {
    const { runId } = decision.resource;
    if (!runId) return present(null);
    const key = projectKey(dashboardProject(decision).scope);
    const cancelled = await cancelRun(db, key, runId, { memberId, admin: dashboardAdmin(decision) }, now);
    if (!cancelled) return present(null);
    // A later queue refusal cannot change the receipt of the committed cancellation.
    await drainAfterRelease({ ...env, db: admittedStore(decision, clock) }, now);
    return present(runId);
  });
}

type DispatchFields = Record<'task' | 'timeoutSeconds' | 'dryRun' | 'fresh' | 'group' | 'continuation', unknown>;

/** The route decodes every field but the Project and the spending authority, which the decision supplies. */
export function dispatchOperation(decode: (fields: DispatchFields) => MemberDispatch | Response,
  present: (result: Awaited<ReturnType<typeof dispatchForMember>>) => Response) {
  return memberOperation(dashboardPolicies.dispatch, async (db, decision, memberId, transport) => {
    const { env, origin, now, body: { task, timeoutSeconds, dryRun, fresh, group, continuation } } = transport;
    const input = decode({ task, timeoutSeconds, dryRun, fresh, group, continuation });
    if (input instanceof Response) return input;
    const { scope } = dashboardProject(decision);
    return present(await dispatchForMember({ ...env, db }, scope, {
      actor: { memberId, authority: dashboardAdmin(decision) ? 'admin' : 'member' }, origin, now, fresh: decision.action === 'admin',
    }, input));
  });
}
