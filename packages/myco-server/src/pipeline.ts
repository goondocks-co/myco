import { MACHINE_UPDATE_HEADER, machineUpdateReport, parseMachineSettingsRevision, type MachineUpdateReport } from '@goondocks/myco-shared/member-protocol';
import { machineBlockFor } from './core/machine-settings.js';
import { CARD_TASK } from '@goondocks/myco-shared/turn-card';
import { CARD_WRITE_BOUND } from './core/turn-card-prompt.js';
import { sessions_projectExists as projectExists } from './read/catalog/sessions.js';
import { AUTH_SETUP_CODES, MEMBER_SENT_AT_HEADER, RUNNER_REMOVED_CODE } from '@goondocks/myco-shared/member-protocol';
import { SIGN_IN_UNCONFIGURED } from '@goondocks/myco-shared/setup-guidance';
import { memberWriteStore, MemberWriteRefused } from './auth/member-write-store.js';
import { credentialWriteStore } from './auth/write-authority-store.js';
import { authorizeDeclaration, deploymentIdentity, type AuthorizationSubject } from './auth/authorization.js';
import { authorizeHttp, httpAuthorizationDecision, type HttpPrincipal } from './auth/http-authorization.js';
import { emptyBodyRefusal, LINK_REQUIRES_ADMIN } from './auth/members.js';
import { parseJsonObject, badRequest } from './api/scope.js';
import { RAW_CACHE_HEADERS } from './core/raw-resources.js';
import { ContextTimings, withContextServerTiming } from './core/context-timing.js';
import { githubInstallationReader } from './core/github-app.js';
import { runControlRefusalCode } from '@goondocks/myco-shared/run-control';
import { MACHINE_SETTINGS_FEATURE, MACHINE_SETTINGS_HEADER, MACHINE_SETTINGS_REVISION_HEADER, MACHINE_SETTINGS_ORDER_HEADER, MACHINE_SETTINGS_INVALIDATED_HEADER, isMachineSettingsRevision } from '@goondocks/myco-shared/member-protocol';
import type { ErrorClassifier, OutboundFetch, ServerEnv } from './core/adapters.js';
import { TURN_END_HEADER } from './ingest/turns.js';
import { stampRequest, automaticRequest } from './core/activity.js';
import { isOwnedPath, matchRoute, methodsServing, UNSERVED_PATHS, type Route, type Shape } from './routes.js';
import { activateSuccessor, authenticateServerMemberToken, releasedRunCredential, detectLineageReplay, LINEAGE_REPLAY_REVOKER, MEMBER_LINEAGE_IDLE_MS, LINEAGE_REPLAYED_CODE, MEMBER_TOKEN_PATTERN, revokedForReplay, revokeMemberLineage, type ExpiryAdmission, type MemberAuth } from './auth/tokens.js';
import { admitRunControl, inProcessCredential, IN_PROCESS_SCOPE, CONTROL_CAPABILITIES, heldRunOfCredential, runDeadline, runtimeCaller } from './api/run-admission.js';
import { runWriteStore, RunWriteExpired } from './core/run-write-store.js';
import { recordRunCall, runCallResult, RUN_CALL_RESULT_CHARS } from './db/runs/evidence.js';
import { recordRunControlRefusal, type HeldRun } from './db/runs/lifecycle.js';
import { dispatchRefusal, isDispatchProjectId } from './api/harness.js';
import {
  HARNESS_MEMBER_ID,
  FEATURES_HEADER,
  HSTS_MAX_AGE_SECONDS,
  LINEAGE_REPLAY_GRACE_MS,
  MIN_COMPAT_MEMBER_PROTOCOL,
  PROJECT_HEADER,
  PROTOCOL_HEADER,
  RETRY_AFTER_SECONDS,
  SERVER_FEATURES,
  SERVER_PROTOCOL,
} from './constants.js';
import { forbiddenToMember } from './auth/roles.js';
import { authenticateGrant, GRANT_KEY_PATTERN, touchGrant } from './auth/grants.js';
import { sha256Hex } from './hash.js';
import { readBoundedBody, blobCapReason, EVENT_BODY_CAP_NEXT_CALL, MAX_BODY_BYTES } from './ingest/body.js';
import { PROJECT_ARCHIVED, resolveProject } from './ingest/projects.js';
import { classify, emit, SchemaMismatchError, UNAVAILABLE, WriteFencedError, type Classifier } from './telemetry.js';
import { readDeploymentFence, refuseWhenFenced } from './db/meta/write-fence.js';
import { ownerConfig } from './auth/owner/config.js';
import { readCookie, verifySession } from './auth/owner/cookie.js';
import { memberByGithubId } from './auth/identity-link.js';
import { activateRunnerSuccessor, authenticateRunner, detectRunnerReplay, readRunner, revokeRunnerLineage, RUNNER_LINEAGE_IDLE_MS, RUNNER_TOKEN_PATTERN, runnerSubject, runnerWriteStore, RunnerWriteRefused, type RunnerAuth } from './auth/runners.js';
import type { WorkerPrincipal } from './core/worker-lease.js';

/**
 * The platform's error recogniser, read defensively.
 *
 * Every use sits on a failure path — including the outermost catch, which exists
 * precisely to handle a world that is already malformed. A last-resort handler
 * that can itself throw converts a handled failure into an unhandled one, so this
 * never assumes the descriptor is present even though `ServerEnv` requires it.
 * A missing descriptor costs only the platform-specific half of the classification;
 * the platform-independent causes are decided without it.
 */
const errorClassifierOf = (env: ServerEnv): ErrorClassifier | undefined => env.platform?.classifyError;

export interface ServerDeps {
  now: () => number;
  sourceOf: (request: Request) => string | null;
  /** Outbound fetch for the OAuth exchange; injected rather than taken from the global so the dance is testable, matching how `now` and `sourceOf` are supplied. */
  fetchImpl: OutboundFetch;
}

const SECURITY_HEADERS: Record<string, string> = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'strict-transport-security': `max-age=${HSTS_MAX_AGE_SECONDS}`,
};

function stamp(res: Response, raw = false): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (k === 'cache-control' && res.headers.has('cache-control')) continue;
    headers.set(k, v);
  }
  if (raw) for (const [key, value] of Object.entries(RAW_CACHE_HEADERS)) headers.set(key, value);
  return new Response(res.body, { status: res.status, headers });
}

/** The server's protocol number and the features it takes beyond it, disclosed only to authenticated members. */
function withProtocol(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.set(PROTOCOL_HEADER, String(SERVER_PROTOCOL));
  headers.set(FEATURES_HEADER, SERVER_FEATURES.join(','));
  return new Response(res.body, { status: res.status, headers });
}

const RETRY_AFTER = { 'retry-after': String(RETRY_AFTER_SECONDS) };
const unauthorized = (details?: { code: typeof RUNNER_REMOVED_CODE; removedAt: number | null }) => Response.json({ error: 'unauthorized', ...details }, { status: 401, headers: { 'www-authenticate': 'Bearer realm="myco"' } });
/** A 401 to a credential a replay revocation ended, naming why. Like every 401 before authentication it carries no protocol header, so a member reads it as a refusal of its credential. */
const replayRevoked = () => Response.json({ error: 'unauthorized', code: LINEAGE_REPLAYED_CODE }, { status: 401, headers: { 'www-authenticate': 'Bearer realm="myco"' } });
const unavailable = () => Response.json({ error: UNAVAILABLE }, { status: 503, headers: RETRY_AFTER });
/** The record of a request refused because the stamp differs from this build's or a maintenance claim fences writes. */
const emitSchemaMismatch = (err: SchemaMismatchError): void =>
  emit({ kind: 'schema_mismatch', expected: err.expected, found: err.found, ...(err instanceof WriteFencedError ? { fence: err.reason } : {}) });
type MemberRoute = Extract<Route, { auth: 'member' }>;
/** A json member route that serves the run principal. */
type RunRoute = Extract<MemberRoute, { bodyMode: 'json' }> & { run: NonNullable<Extract<MemberRoute, { bodyMode: 'json' }>['run']> };
const servesRun = (route: MemberRoute): route is RunRoute => route.bodyMode === 'json' && route.run !== undefined;
/** A route scoped to the whole Deployment rather than to one Project. */
type DeploymentRoute = Extract<MemberRoute, { scope: 'deployment' }>;
const deploymentScoped = (route: MemberRoute): route is DeploymentRoute => 'scope' in route && route.scope === 'deployment';
/** A route answered on the presented credential alone, with no Project read or resolved. */
type CredentialRoute = Extract<MemberRoute, { scope: 'credential' }>;
const credentialScoped = (route: MemberRoute): route is CredentialRoute => 'scope' in route && route.scope === 'credential';
/** A route a runner bearer reaches: a runner's own route, or a Deployment-scoped worker route whose declaration names the runner subject. */
type RunnerRoute = Extract<Route, { auth: 'runner' }>;
const admitsRunner = (route: Route): route is RunnerRoute | DeploymentRoute =>
  route.auth === 'runner' || (route.auth === 'member' && deploymentScoped(route) && route.authorization.subjects.includes('runner'));
/** A server-side failure on a runner-reachable route, in the shape every such route answers. */
const runnerUnavailable = (): Response => refusalResponse('persisted', UNAVAILABLE, UNAVAILABLE, 'retryable');
/** What a runner credential is told when it no longer carries authority for the route it asked. */
const RUNNER_SCOPE_REFUSAL = 'this runner credential carries no authority for that request';
/** A member route that also admits an External Agent grant. */
type GrantRoute = Extract<MemberRoute, { bodyMode: 'json' }> & { grant: NonNullable<Extract<MemberRoute, { bodyMode: 'json' }>['grant']> };
const admitsGrant = (route: Route): route is GrantRoute => route.auth === 'member' && route.bodyMode === 'json' && route.grant !== undefined;
/** How a credential past its expiry is treated on the matched route: admitted only where the route table declares `admitsLapsed`, refused everywhere else, an unmatched path included. */
const expiryAdmissionOf = (route: Route | undefined): ExpiryAdmission =>
  route?.auth === 'member' && credentialScoped(route) && route.admitsLapsed === true ? 'lapsed' : 'live';
/** Whether the matched route asks for the presented credential's successor: the one route on which a superseded credential ends its lineage. */
const asksToRotate = (route: Route | undefined): boolean => route?.auth === 'member' && credentialScoped(route) && route.shape === 'refreshed';
/** Whether the matched route answers with an authority that can outlive the presented credential, as the route table declares it. */
const mintsAuthority = (route: MemberRoute): boolean => 'mintsAuthority' in route && route.mintsAuthority === true;
/** The refusal shape of a member route, as the route table declares it. */
const shapeOf = (route: MemberRoute): Shape => route.shape;
/** A grant authenticated to its Project. */
interface GrantAuth {
  grantId: string;
  projectId: string;
}
/** A server-side failure in the route's refusal shape. Only an authenticated member sees it; before authentication every failure answers the same bare error, so the shape discloses nothing about the route table. */
const unavailableFor = (route: MemberRoute): Response => refusalResponse(shapeOf(route), UNAVAILABLE, UNAVAILABLE, 'retryable');
/**
 * A refusal in the route's shape. An `answered` route speaks JSON-RPC, so its
 * refusals are error envelopes carrying the classifier as `data.code`: 400 for a
 * terminal one, 503 with retry-after for a retryable one — the statuses an MCP
 * client surfaces to its caller as a request it can or cannot repeat.
 */
function refusalResponse(shape: Shape, code: string, reason: string, outcome: 'terminal' | 'retryable'): Response {
  const retryable = outcome === 'retryable';
  if (shape === 'answered') {
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: reason, data: { code } } }, retryable ? { status: 503, headers: RETRY_AFTER } : { status: 400 });
  }
  return Response.json({ [shape]: false, code, reason }, retryable ? { status: 503, headers: RETRY_AFTER } : undefined);
}
const limited = () => Response.json({ error: 'rate limited' }, { status: 429, headers: RETRY_AFTER });
/**
 * 405 for a served path asked with a method it does not serve, naming the
 * methods it does — or null when no route the predicate admits serves the
 * path at all. Answered only to an authenticated principal, and only among
 * the routes that principal could be admitted to, so the route table is
 * disclosed to nobody it is not already open to. An MCP client opens a GET
 * stream on the endpoint it POSTs to and ends it on 405 without complaint.
 */
function wrongMethod(method: string, pathname: string, admitted: (route: Route) => boolean): Response | null {
  const methods = methodsServing(pathname, admitted);
  if (methods.length === 0) return null;
  return Response.json({ error: 'method_not_allowed', method, allow: methods }, { status: 405, headers: { allow: methods.join(', ') } });
}
const forbidden = () => Response.json({ error: 'forbidden' }, { status: 403 });
const refuseOversized = (bound: number) => Response.json({ error: 'bad_request', reason: `body exceeds ${bound} bytes` }, { status: 400 });

/** The request with its body read under the same cap the member path enforces, or null when it exceeds it. A body-less method passes through untouched. */
async function boundedRequest(request: Request, bound: number): Promise<Request | null> {
  if (request.method === 'GET' || request.method === 'HEAD') return request;
  const body = await readBoundedBody(request, bound);
  if (!body.ok) return null;
  return new Request(request.url, { method: request.method, headers: request.headers, body: body.text });
}

/**
 * True when a state-changing owner request came from this origin. `SameSite=Lax` already
 * blocks cross-site POST, but SameSite is evaluated on the registrable domain while the
 * `__Host-` cookie is origin-scoped: on a custom domain any sibling subdomain is same-site
 * and could mint a token with the owner's cookie attached. Safe methods are exempt.
 */
function sameOrigin(request: Request, url: URL): boolean {
  if (request.method === 'GET' || request.method === 'HEAD') return true;
  const site = request.headers.get('sec-fetch-site');
  if (site !== null) return site === 'same-origin';
  return request.headers.get('origin') === url.origin;
}
const unsupportedProtocol = () =>
  Response.json({ error: 'protocol_version_unsupported', server_protocol: SERVER_PROTOCOL, min_compat_member_protocol: MIN_COMPAT_MEMBER_PROTOCOL }, { status: 409 });
const NO_MACHINE_IDENTITY = 'token has no machine identity';
const NO_PROJECT = 'project header required';
/** What a member who does not administer the Deployment is told on a Deployment-scoped route. */
const NOT_ADMIN = 'this route serves an administrator of the Deployment';
/** What a run's credential is told on a member route that is not its run's surface. */
export const RUN_SCOPE = 'a run credential reaches only its run\'s surface';
/** What a credential its issuer minted not to rotate is told on the refresh route. */
export const NON_ROTATING = 'this credential does not rotate; mint another when it expires';
/** What a credential its issuer minted not to rotate is told on any other route that mints an authority able to outlive it. */
export const NON_ROTATING_AUTHORITY = 'a credential that does not rotate mints no authority that outlives it';
/** What a run's credential is told when no live run names it. */
export const NO_LIVE_RUN = 'credential holds no live run';
/** What a run's credential is told when the Project header names a Project other than the run's. */
export const RUN_PROJECT_MISMATCH = 'project header names a Project other than the run\'s';
/** The routes a member's capture writes through: refused on an archived Project. Never refused for volume (#1416). */
const captureRoute = (route: MemberRoute): boolean => route.capture !== false;
/** What may be presented as a Project id on the wire. Exported so the member can be pinned against it: the member decides a Project id at `myco member join` and the server never sees it until the first capture, so a member that admits more than this prints "joined" and is then refused every request. */
export const PROJECT_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** The two names the grammar admits but a Project may not carry. */
const RESERVED_PROJECT_IDS: readonly string[] = ['.', '..'];

/** Whether `value` may be a Project id: in grammar and not reserved. The one predicate both the wire check and the member's own validation answer to. */
export const isProjectId = (value: string): boolean => PROJECT_ID.test(value) && !RESERVED_PROJECT_IDS.includes(value);

/**
 * The Project this request acts on, named by the member in a header.
 *
 * A credential is Deployment-wide, so the Project cannot come from the
 * credential. It is a per-request assertion, admitted on the strength of
 * Deployment-wide Member Access — never on the caller's say-so. The grammar is
 * checked here so nothing downstream sees caller text it did not validate.
 */
function requestedProject(request: Request): string | null {
  const value = request.headers.get(PROJECT_HEADER);
  if (value === null || !isProjectId(value)) return null;
  return value;
}
const PROTOCOL_VALUE = /^[0-9]+$/;

/** A terminal refusal of the caller's own request: 200, never retried, in the route's refusal shape, carrying the classifier as its `code` beside the `reason`; telemetry carries the classifier only. */
/**
 * Record one run route a container drove, against the run its credential holds.
 *
 * Both doors a run calls through record on one rule: a call the Deployment
 * ADMITTED and answered. A refused route answers `persisted: false` and writes
 * nothing at all, which is what keeps a credential from turning calls it may not
 * make into rows — the same rule the MCP door applies to a call off a run's
 * surface.
 *
 * The run is normally the one resolved before the handler ran. A claim is the
 * exception: it is the call that MAKES a run held, so nothing held it beforehand
 * and the run is resolved again once the claim has been answered. A container
 * that claims and then dies is then a run with one call against it rather than a
 * run that reads as never having reached this Deployment at all.
 */
async function recordRunRoute(
  env: ServerEnv,
  auth: MemberAuth,
  call: { path: string; answered: Response; heldBefore: HeldRun | null; now: number; durationMs: number | null },
): Promise<void> {
  const { path, answered, heldBefore, now, durationMs } = call;
  let persisted = false;
  let answer: Record<string, unknown> = {};
  try {
    const result = await answered.clone().json() as Record<string, unknown>;
    answer = typeof result === 'object' && result !== null ? result : {};
    persisted = result.persisted === true && result.claimed !== false && !(result.applied === false && result.changed === 0);
  } catch {
    persisted = false;
  }
  if (!persisted) return;
  const held = heldBefore ?? await heldRunOfCredential(env, auth, now);
  if (held === null) return;
  // A step route names the step it took in `phase`; that is the call's operation, and the rest of its answer its result.
  const op = typeof answer.phase === 'string' && answer.phase.length > 0 ? answer.phase.slice(0, RUN_CALL_RESULT_CHARS) : null;
  await recordRunCall(env.db, { projectId: held.projectId }, { runId: held.id, toolName: path, op, durationMs, recordedAt: now, result: runCallResult(answer, ROUTE_ANSWER_ENVELOPE) });
}

/** The fields of a run route's answer that say whether it was admitted, never what it did. */
const ROUTE_ANSWER_ENVELOPE: ReadonlySet<string> = new Set(['persisted', 'held', 'claimed', 'applied', 'phase']);

/** Every worker route reports a subject that lost authority as an unheld lease. */
function workerLivenessAnswer(path: string): Response {
  return Response.json({ persisted: true, [path === '/worker/end' ? 'ended' : 'held']: false, reason: 'the lease is no longer held' });
}

function refuse(auth: MemberAuth, shape: Shape, reason: string, classifier: Classifier, named: Record<string, string> = {}): Response {
  emit({ kind: shape === 'stored' ? 'blob_refused' : shape === 'answered' ? 'mcp_refused' : 'ingest_refused', memberId: auth.memberId, tokenId: auth.tokenId, reason: classifier, ...named });
  return refusalResponse(shape, classifier, reason, 'terminal');
}

/** A terminal refusal of a grant's own request, in the route's shape; telemetry carries the classifier only. */
function refuseGrant(auth: GrantAuth, route: MemberRoute, reason: string, classifier: Classifier): Response {
  emit({ kind: 'mcp_refused', grantId: auth.grantId, reason: classifier });
  return refusalResponse(shapeOf(route), classifier, reason, 'terminal');
}

type Presented = { kind: 'member'; token: string } | { kind: 'grant'; key: string } | { kind: 'runner'; token: string };

/** The presented credential by its shape — a minted member token, an External Agent grant key or a runner bearer — or null for anything else. The three shapes are disjoint. The scheme name is case-insensitive. */
function credential(request: Request): Presented | null {
  const header = request.headers.get('authorization');
  const match = header === null ? null : /^bearer\s+(\S+)$/i.exec(header);
  if (!match) return null;
  if (MEMBER_TOKEN_PATTERN.test(match[1])) return { kind: 'member', token: match[1] };
  if (GRANT_KEY_PATTERN.test(match[1])) return { kind: 'grant', key: match[1] };
  if (RUNNER_TOKEN_PATTERN.test(match[1])) return { kind: 'runner', token: match[1] };
  return null;
}

/** True when the member's declared protocol is an integer inside the server's inclusive window. */
function protocolSupported(request: Request): boolean {
  const value = request.headers.get(PROTOCOL_HEADER);
  if (value === null || !PROTOCOL_VALUE.test(value)) return false;
  const n = Number(value);
  return n >= MIN_COMPAT_MEMBER_PROTOCOL && n <= SERVER_PROTOCOL;
}

/** A handler failure on any member route, classified once for all: it answers 503 in the route's shape and is retried — a token revoked between its authentication and a write that requires it live included; the retry meets the token's new state at authentication. */
function failed(env: ServerEnv, auth: MemberAuth, route: MemberRoute, err: unknown): Response {
  const shape = shapeOf(route);
  const errorClass = classify(err, errorClassifierOf(env));
  emit({ kind: shape === 'stored' ? 'blob_error' : shape === 'refreshed' ? 'refresh_error' : shape === 'answered' ? 'mcp_error' : 'ingest_error', memberId: auth.memberId, tokenId: auth.tokenId, error_class: errorClass });
  return unavailableFor(route);
}

function machineContractHeaders(request: Request): { machineSettingsFeature?: true; machineSettingsRevision?: string; machineSettingsOrder?: number; machineSettingsInvalidated?: true; machineUpdateReport?: MachineUpdateReport } {
  if (request.headers.get(MACHINE_SETTINGS_HEADER) !== MACHINE_SETTINGS_FEATURE) return {};
  const revision = request.headers.get(MACHINE_SETTINGS_REVISION_HEADER);
  const order = request.headers.get(MACHINE_SETTINGS_ORDER_HEADER);
  let updateReport: MachineUpdateReport | null = null;
  const updateHeader = request.headers.get(MACHINE_UPDATE_HEADER);
  if (updateHeader !== null) {
    try { updateReport = machineUpdateReport(JSON.parse(updateHeader)); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  return {
    ...(updateReport === null ? {} : { machineUpdateReport: updateReport }),
    machineSettingsFeature: true,
    ...(isMachineSettingsRevision(revision) ? { machineSettingsRevision: revision } : {}),
    ...(order !== null && /^[0-9]+$/.test(order) && Number.isSafeInteger(Number(order)) ? { machineSettingsOrder: Number(order) } : {}),
    ...(request.headers.get(MACHINE_SETTINGS_INVALIDATED_HEADER) === '1' ? { machineSettingsInvalidated: true } : {}),
  };
}

/** Order: route → public → source identity → credential shape → authenticate → successor activation (a successor's first authenticated use takes over its predecessor's held bytes and revokes it, once) → token limit → protocol window → route kind → machine identity (a token without one is refused every write, on every member route, in the route's shape) → project header (a request naming no Project in grammar is refused before its body is read) → body (json routes: bounded read; stream routes: content-length required and capped, body left to the handler) → project resolution (the first write on the path, so it runs after every refusal the caller cannot retry into success; a Deployment at its Project ceiling answers 503 with retry-after rather than a refusal: nothing the caller sends differs next time) → handler. The source bucket is charged only when a request ends without a member identity: that refusal answers 429 once the bucket is exhausted and 401 before. An authenticated member never charges the source bucket and is never refused by source, on matched and unmatched routes alike. After authentication, a failure of the caller's own request answers 200 with a reason and is never retried; a failure on the server's side — a limiter, a handler, or the storage behind it — answers 503 with retry-after and is retried, in the route's own refusal shape once the route is known. Every response after authentication carries the server's protocol number; responses before it do not. */
function protocolAdmitted(route: Route, kind: 'public' | 'enrollment' | 'runner-registration'): boolean {
  return authorizeDeclaration({ kind, deploymentId: 'protocol', transport: 'http', live: true }, route.authorization, {}, { kind: 'protocol', deploymentId: 'protocol', exists: true });
}

async function runSubject(env: ServerEnv, run: HeldRun, tokenId: string): Promise<AuthorizationSubject> {
  return { kind: 'run', deploymentId: await deploymentIdentity(env.db), transport: 'http', live: true, projectId: run.projectId, runId: run.id, tokenId, attempt: run.resumedAt ?? run.startedAt ?? 0 };
}

export function createServer(deps: ServerDeps) {
  async function run(request: Request, env: ServerEnv, contextTimings?: ContextTimings): Promise<Response> {
    const url = new URL(request.url);
    const matched = matchRoute(request.method, url.pathname);
    if (matched === null && isOwnedPath(url.pathname, UNSERVED_PATHS)) return Response.json({ error: 'not_found' }, { status: 404 });
    const now = deps.now();

    if (matched?.route.auth === 'public') return protocolAdmitted(matched.route, 'public') ? matched.route.handler(request) : unauthorized();

    const source = deps.sourceOf(request);
    if (source === null) {
      emit({ kind: 'no_source_identity', matched: matched !== null });
      return unavailable();
    }
    const anonymous = async () => ((await env.sourceLimit.limit({ key: source })).success ? unauthorized() : limited());

    if (matched?.route.auth === 'telemetry') return matched.route.handler(env, request, now, source);

    // The human surface sits BELOW source identity so it is metered like any other
    // credential-free traffic: an auth route makes an outbound call to GitHub, and a
    // session route without a valid cookie is as cheap to send as an anonymous member
    // request. Above this point neither would charge the bucket at all.
    // Enrollment sits with the other credential-free surfaces and is metered like them.
    // It is the one route that reaches storage without an authenticated member, and it
    // mints a credential — so the source bucket is charged BEFORE the key is looked at,
    // and a guesser is answered 429 rather than being allowed to keep guessing at the
    // cost of one conditional update each time.
    if (matched?.route.auth === 'enroll') {
      if (!(await env.sourceLimit.limit({ key: source })).success) return limited();
      if (!protocolAdmitted(matched.route, matched.route.subject ?? 'enrollment')) return unauthorized();
      const bodyBound = (matched.route as { maxBodyBytes?: number }).maxBodyBytes ?? MAX_BODY_BYTES;
      const bounded = await boundedRequest(request, bodyBound);
      if (bounded === null) return refuseOversized(bodyBound);
      try {
        return await matched.route.handler(env, bounded, now, source);
      } catch (err) {
        emit({ kind: 'request_error', error_class: classify(err, errorClassifierOf(env)) });
        return unavailable();
      }
    }

    if (matched?.route.auth === 'auth' || matched?.route.auth === 'session') {
      const config = ownerConfig(env);
      if (config === null) {
        if ('unconfiguredSignIn' in matched.route && matched.route.unconfiguredSignIn !== undefined) {
          if (!(await env.sourceLimit.limit({ key: source })).success) return limited();
          if (matched.route.unconfiguredSignIn === 'browser' && request.headers.get('accept')?.includes('text/html')) {
            return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Set up GitHub sign-in</title><style>:root{color-scheme:light dark}body{font:1.1rem system-ui;max-width:40rem;margin:15vh auto;padding:1.5rem}</style><main><h1>Set up GitHub sign-in</h1><p>${SIGN_IN_UNCONFIGURED(url.origin)}</p><a href="/">Return to Myco</a></main></html>`, { status: 401, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
          }
          return Response.json({ error: AUTH_SETUP_CODES.signInUnconfigured, reason: SIGN_IN_UNCONFIGURED(url.origin) }, { status: 401 });
        }
        return anonymous();
      }
      if (matched.route.auth === 'auth' && !(await env.sourceLimit.limit({ key: source })).success) return limited();
      const presented = readCookie(request.headers.get('cookie'));
      if (matched.route.auth === 'session' && presented === null) return anonymous();
      // One read answers both the Deployment's identity and its write fence: a sign-in or dashboard request while the
      // stamp differs or an operator holds a claim is refused up front, as a credential is, and retried.
      let deploymentId: string;
      try {
        const held = await readDeploymentFence(env.db);
        refuseWhenFenced(held.fence);
        if (held.deploymentId === null) throw new Error('Deployment identity is missing');
        deploymentId = held.deploymentId;
      } catch (err) {
        if (err instanceof SchemaMismatchError) emitSchemaMismatch(err);
        else emit({ kind: 'request_error', error_class: classify(err, errorClassifierOf(env)) });
        return unavailable();
      }
      if (matched.route.auth === 'auth') {
        if (!protocolAdmitted(matched.route, 'public')) return unauthorized();
        return matched.route.handler(request, { config, fetchImpl: deps.fetchImpl, now, origin: url.origin, deploymentId, githubInstallation: githubInstallationReader(env, () => now) });
      }
      const session = presented === null ? null : await verifySession(config.sessionSecret, presented, now, deploymentId);
      if (session === null) return anonymous();
      if (!sameOrigin(request, url)) return forbidden();
      let freshDispatch = false;
      try {
        // Membership is decided per request: a session names a GitHub account, and
        // the account is a member only while a live member row is linked to it.
        const member = await memberByGithubId(env.db, session.sub);
        if (member !== null && matched.route.path.startsWith('/api/device/') && !(await env.tokenLimit.limit({ key: `device-member:${member.id}` })).success) return limited();
        if (matched.route.authority === 'account') {
          // The routes that serve an account ahead of membership meter a non-member
          // like credential-free traffic: a valid session is free to mint.
          if (member === null && !(await env.sourceLimit.limit({ key: source })).success) return limited();
        } else {
          if (member === null) return anonymous();
          if (matched.route.authorization === undefined) return forbiddenToMember();
        }
        const bodyBound = (matched.route as { maxBodyBytes?: number }).maxBodyBytes ?? MAX_BODY_BYTES;
        const bounded = await boundedRequest(request, bodyBound);
        if (bounded === null) return refuseOversized(bodyBound);
        const context = { request: bounded, session, config, params: matched.params, url, now, source };
        const principal: HttpPrincipal = member === null ? { kind: 'account', deploymentId, transport: 'http', live: true } : { memberId: member.id };
        const body = await bounded.clone().text();
        freshDispatch = matched.route.path === '/api/harness/dispatch' && parseJsonObject(body)?.fresh === true;
        const authorization = await httpAuthorizationDecision(env, matched.route.authorization, principal, { params: matched.params, body, rawKind: 'raw' in matched.route ? matched.route.raw?.resource : undefined });
        if (!authorization.allowed) {
          if (matched.route.authority === 'admin' && authorization.subject?.role === 'member') return forbiddenToMember();
          if (matched.route.path === '/api/enrollment' && authorization.action === null) return badRequest('role must be admin or member');
          if (authorization.resource?.kind === 'enrollment' && authorization.resource.targetRevoked === true) return Response.json({ error: 'member_revoked' }, { status: 409 });
          if (matched.route.path === '/api/harness/dispatch') {
            if (authorization.action === 'admin' && authorization.subject?.role === 'member') return Response.json({ error: 'fresh_needs_admin' }, { status: 403 });
            const projectId = parseJsonObject(body)?.projectId;
            return isDispatchProjectId(projectId)
              ? dispatchRefusal('unknown_project')
              : badRequest('the project is not on this server');
          }
          if (authorization.resource?.exists === false && (matched.route.authorization?.resource !== 'credential' || matched.route.authorization.resolver === 'machine')) return Response.json({ error: 'not_found' }, { status: 404 });
          // Another member's uncaptured repository answers as an unknown one does, for a connect and a dismissal alike.
          if (matched.route.path.startsWith('/api/uncaptured/')) return Response.json({ error: 'not_found' }, { status: 404 });
          if (matched.route.authorization?.resource === 'machine-settings') return Response.json({ applied: false, reason: 'forbidden', detail: 'only the member this machine belongs to reaches its settings' }, { status: 403 });
          if (matched.route.authorization?.resource === 'credential' && matched.route.authorization.resolver === 'machine') return Response.json({ error: 'not_found' }, { status: 404 });
          if (matched.route.authorization?.resource === 'credential' && matched.route.authorization.action === 'edit') return Response.json({ revoked: matched.route.authorization.resolver === 'machine' ? 0 : false, revokedBy: member?.id });
          if (authorization.action === 'owner') return Response.json({ error: authorization.resource?.ownerPending ? 'owner_pending' : 'not_owner' }, { status: authorization.resource?.ownerPending ? 409 : 403 });
          if (matched.route.authority === 'admin') return forbiddenToMember();
          return Response.json({ error: 'not_found' }, { status: 404 });
        }
        if (matched.route.authority === 'account') return await matched.route.handler(env, { ...context, member });
        if (!automaticRequest(bounded)) await stampRequest(env.db, now);
        // A device decision asserts live authority in its own SQL and answers a lost race as 409.
        const writeAuthority = matched.route.authority === 'admin' && authorization.action !== 'owner' ? 'admin'
          : matched.route.authority === 'member' && !matched.route.path.startsWith('/api/device/') ? 'member' : null;
        let writeRefused = false;
        const guarded = writeAuthority !== null
          ? { ...env, db: memberWriteStore(env.db, member!.id, writeAuthority, () => { writeRefused = true; }) }
          : env;
        const response = await matched.route.handler(guarded, { ...context, member: member! });
        if (writeRefused && response.status < 400) throw new MemberWriteRefused();
        return response;
      } catch (err) {
        if (err instanceof MemberWriteRefused) {
          if (freshDispatch) {
            return Response.json({ error: 'fresh_needs_admin' }, { status: 403 });
          }
          return forbiddenToMember();
        }
        emit({ kind: 'request_error', error_class: classify(err, errorClassifierOf(env)) });
        return unavailable();
      }
    }

    const credentialPresented = credential(request);
    if (!credentialPresented) return anonymous();
    if (credentialPresented.kind === 'grant') return grant(request, env, credentialPresented.key, matched, url, now, source, anonymous);
    if (credentialPresented.kind === 'runner') return runner(request, env, credentialPresented.token, matched, url, now, source, anonymous);
    const presented = credentialPresented.token;

    let auth: MemberAuth | null;
    try {
      auth = await authenticateServerMemberToken(env.db, await sha256Hex(presented), now, expiryAdmissionOf(matched?.route));
    } catch (err) {
      if (!(err instanceof SchemaMismatchError)) throw err;
      emitSchemaMismatch(err);
      return matched?.route.auth === 'member' ? unavailableFor(matched.route) : unavailable();
    }
    if (!auth) {
      const digest = await sha256Hex(presented);
      if (matched?.route.auth === 'member' && matched.route.legacyRunRoute === true && matched.route.path === '/runs/update') {
        const released = await releasedRunCredential(env.db, digest, now);
        if (released !== null) {
          if (!(await env.tokenLimit.limit({ key: released.tokenId })).success) return limited();
          if (!protocolSupported(request)) return unsupportedProtocol();
          const projectId = requestedProject(request);
          const body = await readBoundedBody(request, MAX_BODY_BYTES);
          if (projectId !== null && body.ok) {
            const admission = await admitRunControl(env, released, projectId, matched.route.path, body.text, now);
            if (admission.held && admission.settled !== undefined && await authorizeHttp(env, matched.route.authorization, await runSubject(env, admission.run, released.tokenId), { projectId, run: admission.run, body: body.text })) return withProtocol(admission.settled);
          }
          return anonymous();
        }
      }
      emit({ kind: 'auth_failed', credential: 'member', matched: matched !== null, source: (await sha256Hex(source)).slice(0, 16) });
      // A superseded credential presented anywhere but the refresh route is recorded and
      // answered 401 like any other: a hook that lost a rotation race, or a bridge that
      // built its headers before the rotation, re-reads the registry and carries on. A
      // member asks to rotate only the token its registry holds, under the registry lock,
      // so a superseded one on the refresh route means a second holder rotated the
      // lineage: every live row of it is revoked, the second holder's included — while the
      // presented row's issue falls inside the idle window. One issued earlier, from a backup or
      // a log, is refused like any other and ends nothing.
      const replay = await detectLineageReplay(env.db, digest, now);
      const rotating = replay !== null && asksToRotate(matched?.route) && replay.issuedAt + MEMBER_LINEAGE_IDLE_MS > now;
      if (replay !== null) {
        const revoked = rotating ? (await revokeMemberLineage(env.db, replay.tokenId, now, LINEAGE_REPLAY_REVOKER)).revoked : 0;
        emit({
          kind: 'lineage_replayed', memberId: replay.memberId, tokenId: replay.tokenId,
          lineageRoot: replay.lineageRoot, successorId: replay.successorId,
          sinceActivationMs: now - replay.activatedAt,
          withinHookRace: now - replay.activatedAt <= LINEAGE_REPLAY_GRACE_MS,
          revoked,
        });
      }
      if (rotating || await revokedForReplay(env.db, digest)) return (await env.sourceLimit.limit({ key: source })).success ? replayRevoked() : limited();
      return anonymous();
    }
    return withProtocol(await member(request, env, auth, matched, url, now, contextTimings));
  }

  /**
   * An External Agent grant: authenticated by its key's digest to the one
   * Project its row names, admitted to the one route that declares a grant
   * handler, and refused everywhere else exactly as an authenticated member on
   * a path it cannot reach. None of the member concepts apply — no protocol
   * window, no machine identity, no Project header, no protocol disclosure on
   * the response. Every failure after authentication answers in the route's
   * shape once a grant route is known, as the member path does.
   */
  async function grant(
    request: Request, env: ServerEnv, key: string, matched: ReturnType<typeof matchRoute>, url: URL, now: number, source: string,
    anonymous: () => Promise<Response>,
  ): Promise<Response> {
    let auth: GrantAuth | null;
    try {
      auth = await authenticateGrant(env.db, await sha256Hex(key), now);
    } catch (err) {
      if (!(err instanceof SchemaMismatchError)) throw err;
      emitSchemaMismatch(err);
      return matched && admitsGrant(matched.route) ? unavailableFor(matched.route) : unavailable();
    }
    if (!auth) {
      emit({ kind: 'auth_failed', credential: 'grant', matched: matched !== null, source: (await sha256Hex(source)).slice(0, 16) });
      return anonymous();
    }
    try {
      return await admittedGrant(request, env, auth, matched, url, now);
    } catch (err) {
      emit({ kind: 'request_error', error_class: classify(err, errorClassifierOf(env)), grantId: auth.grantId });
      return matched && admitsGrant(matched.route) ? unavailableFor(matched.route) : unavailable();
    }
  }

  /** Order: grant limit → route (a served path asked with the wrong method is told so; anything else a grant cannot reach answers 401) → body → use recorded → handler. The Project is the row's; the request names none. */
  async function admittedGrant(request: Request, env: ServerEnv, auth: GrantAuth, matched: ReturnType<typeof matchRoute>, url: URL, now: number): Promise<Response> {
    if (!(await env.tokenLimit.limit({ key: auth.grantId })).success) return limited();
    if (!matched) return wrongMethod(request.method, url.pathname, admitsGrant) ?? unauthorized();
    const { route } = matched;
    if (!admitsGrant(route)) return unauthorized();
    try {
      const body = await readBoundedBody(request, MAX_BODY_BYTES);
      if (!body.ok) return refuseGrant(auth, route, body.reason, 'body_cap');
      const subject: AuthorizationSubject = { kind: 'grant', deploymentId: await deploymentIdentity(env.db), transport: 'http', live: true, projectId: auth.projectId };
      if (!await authorizeHttp(env, route.authorization, subject, { projectId: auth.projectId, body: body.text })) return unauthorized();
      await touchGrant(env.db, auth.grantId, now);
      return await route.grant(env, { projectId: auth.projectId, grantId: auth.grantId, body: body.text, now });
    } catch (err) {
      emit({ kind: 'mcp_error', grantId: auth.grantId, error_class: classify(err, errorClassifierOf(env)) });
      return unavailableFor(route);
    }
  }

  /** A member request's store: each write commits only while the credential and member behind it still hold. A refusal raises `TokenRevokedError`, which answers retryable, and the retry meets the revocation at authentication. */
  const credentialWrites = (env: ServerEnv, auth: MemberAuth): ServerEnv => ({ ...env, db: credentialWriteStore(env.db, { tokenId: auth.tokenId, memberId: auth.memberId, clock: deps.now }) });

  /** Capture answers carry settings without making their committed delivery depend on the exchange. */
  async function memberMachineSettings(request: Request, env: ServerEnv, auth: MemberAuth, response: Response, route: MemberRoute): Promise<Response> {
    if ((!captureRoute(route) && route.path !== '/members/harnesses/report') || response.status !== 200) return response;
    try {
      const support = machineContractHeaders(request);
      const held = auth.machineSettings;
      if (support.machineSettingsFeature !== true || held === undefined) return response;
      const needed = !held.supported || parseMachineSettingsRevision(support.machineSettingsRevision)?.counter !== held.revision
        || (support.machineSettingsOrder ?? -1) > held.order || (support.machineUpdateReport?.order ?? -1) > held.updateOrder || held.pending;
      const machine = needed ? await machineBlockFor(credentialWrites(env, auth).db, auth.memberId, auth.machineId!, { ...support, clock: deps.now, answer: 'changes' }) : null;
      const headers = new Headers(response.headers);
      if (support.machineUpdateReport !== undefined) headers.set(MACHINE_UPDATE_HEADER, String(support.machineUpdateReport.order));
      if (machine === null) return new Response(response.body, { status: response.status, headers });
      const body = await response.clone().json() as Record<string, unknown>;
      headers.set(MACHINE_SETTINGS_HEADER, MACHINE_SETTINGS_FEATURE);
      return Response.json({ ...body, machine }, { status: response.status, headers });
    } catch (error) {
      try { emit({ kind: 'machine_settings_exchange_failed', memberId: auth.memberId, machineId: auth.machineId, error_class: classify(error, errorClassifierOf(env)) }); }
      catch { /* A stored delivery also survives unavailable telemetry. */ }
      return response;
    }
  }

  /** Every failure after authentication answers in the route's shape once the route is known, and carries the protocol number; only what `admitted` returns leaves here. */
  async function member(request: Request, env: ServerEnv, auth: MemberAuth, matched: ReturnType<typeof matchRoute>, url: URL, now: number, contextTimings?: ContextTimings): Promise<Response> {
    try {
      const answered = await admitted(request, env, auth, matched, url, now, contextTimings);
      return answered;
    } catch (err) {
      emit({ kind: 'request_error', error_class: classify(err, errorClassifierOf(env)), memberId: auth.memberId, tokenId: auth.tokenId });
      return matched && matched.route.auth === 'member' ? unavailableFor(matched.route) : unavailable();
    }
  }

  async function admitted(request: Request, env: ServerEnv, auth: MemberAuth, matched: ReturnType<typeof matchRoute>, url: URL, now: number, contextTimings?: ContextTimings): Promise<Response> {
    if (auth.predecessorId !== null && auth.firstUsedAt === null) {
      if (await activateSuccessor(env.db, { tokenId: auth.tokenId, predecessorId: auth.predecessorId }, now)) {
        emit({ kind: 'successor_activated', memberId: auth.memberId, tokenId: auth.tokenId, predecessorId: auth.predecessorId });
      }
    }
    if (!(await env.tokenLimit.limit({ key: auth.tokenId })).success) return limited();
    if (!protocolSupported(request)) {
      emit({ kind: 'protocol_unsupported', memberId: auth.memberId, tokenId: auth.tokenId });
      return unsupportedProtocol();
    }
    if (!matched) return wrongMethod(request.method, url.pathname, (r) => r.auth === 'member') ?? unauthorized();
    const { route, params } = matched;
    if (route.auth === 'public') return route.handler(request);
    if (route.auth !== 'member') return unauthorized();
    // Run control resolves its dispatch principal before member Project resolution.
    if (route.legacyRunRoute === true) {
      if (auth.memberId !== HARNESS_MEMBER_ID) return refuse(auth, shapeOf(route), RUN_SCOPE, 'run_scope');
      if (route.bodyMode !== 'json') return refuse(auth, shapeOf(route), RUN_SCOPE, 'run_scope');
      return asRunControl(request, env, auth, route, now);
    }
    // A run credential reaches only a declared run surface and cannot refresh.
    if (auth.memberId === HARNESS_MEMBER_ID) {
      if (servesRun(route)) return asRun(request, env, auth, route, now);
      return refuse(auth, shapeOf(route), RUN_SCOPE, 'run_scope');
    }
    // A credential its issuer minted not to rotate is one an orchestrator hands to every
    // sandbox it starts through the environment. It is refused every route that mints an
    // authority able to outlive it, before its body is read or its role is, whether live or
    // lapsed: the refresh, so no holder of a copy can mint a successor and fork its lineage;
    // the GitHub link, whose dashboard session reaches invitations and new runtimes; and the
    // worker's claim and repository, which answer a run credential, the provider key its
    // harness reads, and a repository credential. It lives out its TTL or a Stop, and is
    // renewed by minting another.
    if (mintsAuthority(route) && !auth.rotates) return refuse(auth, shapeOf(route), asksToRotate(route) ? NON_ROTATING : NON_ROTATING_AUTHORITY, 'non_rotating');
    if (auth.machineId === null) return refuse(auth, shapeOf(route), NO_MACHINE_IDENTITY, 'no_machine_identity');

    // #1151 — worker mode. A Deployment-scoped route names no Project, so it is
    // answered ahead of the Project header the rest of this function requires.
    // Who may reach it is decided here rather than in a handler: the answer to a
    // claim carries a minted run credential and a Deployment credential opened
    // for the harness, so a fourth route added later cannot forget the check.
    if (deploymentScoped(route)) return await asDeployment(request, env, auth, auth.machineId, route, now);
    if (credentialScoped(route)) return await asCredential(request, env, auth, auth.machineId, route, now);

    // Only a declared protocol handler can receive a request without a default Project.
    const projectId = requestedProject(request);
    if (!request.headers.has(PROJECT_HEADER) && route.bodyMode === 'json' && route.unbound !== undefined) {
      const body = await readBoundedBody(request, MAX_BODY_BYTES);
      if (!body.ok) return refuse(auth, shapeOf(route), body.reason, 'body_cap');
      if (!await authorizeHttp(env, route.authorization, { memberId: auth.memberId }, { body: body.text })) return refuse(auth, shapeOf(route), NOT_ADMIN, 'not_admin');
      return route.unbound(env, { memberId: auth.memberId, machineId: auth.machineId, tokenId: auth.tokenId, body: body.text, now });
    }
    if (projectId === null) return refuse(auth, shapeOf(route), NO_PROJECT, 'no_project');

    /**
     * Member Access spans the Deployment, so a Project the server has not seen is
     * resolved into existence rather than refused. The bound is the Deployment's, not
     * this member's: a credential naming fresh Projects fills a table no per-member
     * bound covers.
     *
     * This runs last among the checks, immediately before the handler. It is the first
     * thing on this path that can WRITE, and every refusal above it is one the caller
     * can never retry into success — running it earlier lets a storage fault during
     * resolution answer a terminal refusal as a retryable 503, and spends a Project
     * seat on a request that is never going to be admitted.
     */
    const resolved = async (): Promise<Response | null> => {
      if ('createProject' in route && route.createProject === false) return null;
      const resolution = await resolveProject(credentialWrites(env, auth).db, projectId, now, { kind: 'member', memberId: auth.memberId });
      if (resolution.resolved) {
        if (captureRoute(route) && resolution.archived) return refuse(auth, shapeOf(route), PROJECT_ARCHIVED, 'project_archived');
        return null;
      }
      const kind = resolution.reason === 'auto_create_off' ? 'project_creation_disabled' : 'project_limit_reached';
      emit({ kind, memberId: auth.memberId, tokenId: auth.tokenId });
      // 503 with retry-after, NOT a terminal refusal. The ceiling is the Deployment's
      // and only an operator can clear it — nothing the member sends differs next time,
      // which is the definition of the retryable side of this route's contract. A
      // terminal answer here is read by the member as its own request being wrong: the
      // spool drops the event for good, and a refusal carrying no `refreshAfter` marks
      // the credential's rotation terminal, so the machine never rotates again either.
      return unavailableFor(route);
    };

    if (route.bodyMode === 'stream') {
      const declared = request.headers.get('content-length');
      if (declared === null || !PROTOCOL_VALUE.test(declared)) return refuse(auth, shapeOf(route), 'content-length required', 'content_length');
      const contentLength = Number(declared);
      if (contentLength > route.maxBodyBytes) return refuse(auth, shapeOf(route), blobCapReason(contentLength, route.maxBodyBytes), 'blob_cap');
      try {
        if (!await authorizeHttp(env, route.authorization, { memberId: auth.memberId }, { projectId, machineId: auth.machineId, tokenId: auth.tokenId, params })) return refuse(auth, shapeOf(route), NOT_ADMIN, 'not_admin');
        const limit = await resolved();
        if (limit !== null) return limit;
        const answered = await route.handler(env, request, { projectId, machineId: auth.machineId, tokenId: auth.tokenId, now, clock: deps.now, contentLength, params });
        return await memberMachineSettings(request, env, auth, answered, route);
      } catch (err) {
        return failed(env, auth, route, err);
      }
    }

    try {
      const body = await readBoundedBody(request, MAX_BODY_BYTES);
      if (!body.ok) return refuse(auth, shapeOf(route), route.path === '/events' ? `${body.reason} ${EVENT_BODY_CAP_NEXT_CALL}` : body.reason, 'body_cap');
      const sentAt = request.headers.get(MEMBER_SENT_AT_HEADER);
      if (sentAt !== null && (!/^\d+$/.test(sentAt) || !Number.isSafeInteger(Number(sentAt)))) {
        return refuse(auth, shapeOf(route), `${MEMBER_SENT_AT_HEADER} must be a non-negative safe integer in epoch milliseconds`, 'invalid_field');
      }
      if (route.authorization.action === 'bootstrap') {
        const malformed = emptyBodyRefusal(body.text);
        if (malformed !== null) return refuse(auth, shapeOf(route), malformed.reason, malformed.classifier);
      }
      if ('createProject' in route && route.createProject === false && !await projectExists(env.db, projectId)) return refuse(auth, shapeOf(route), 'Project is no longer on this Deployment', 'no_project');
      if (!await authorizeHttp(env, route.authorization, { memberId: auth.memberId }, { projectId, machineId: auth.machineId, tokenId: auth.tokenId, body: body.text, params })) return route.authorization.action === 'bootstrap' ? refuse(auth, shapeOf(route), LINK_REQUIRES_ADMIN, 'link_requires_admin') : refuse(auth, shapeOf(route), NOT_ADMIN, 'not_admin');
      const limit = await resolved();
      if (limit !== null) return limit;
      // Capture carries `TOKEN_LIVE` in its own writes, and the tool surface guards at `toolContext` and `grantToolContext`.
      const answered = await route.handler(captureRoute(route) || admitsGrant(route) ? env : credentialWrites(env, auth), {
        contextTimings,
        projectId, memberId: auth.memberId, machineId: auth.machineId, tokenId: auth.tokenId,
        expiresAt: auth.expiresAt, lineageRoot: auth.lineageRoot, lineageStartedAt: auth.lineageStartedAt, runtime: auth.runtime,
        ...machineContractHeaders(request), body: body.text, bodyBytes: body.bytes, now, ...(sentAt === null ? {} : { sentAt: Number(sentAt) }), clock: deps.now, origin: url.origin, turnEnd: request.headers.get(TURN_END_HEADER) === '1',
      });
      return await memberMachineSettings(request, env, auth, answered, route);
    } catch (err) {
      return failed(env, auth, route, err);
    }
  }

  /** A request answered on the presented credential alone — its refresh. It names no Project and creates none, whatever header it carries. */
  async function asCredential(request: Request, env: ServerEnv, auth: MemberAuth, machineId: string, route: CredentialRoute, now: number): Promise<Response> {
    try {
      const body = await readBoundedBody(request, MAX_BODY_BYTES);
      if (!body.ok) return refuse(auth, shapeOf(route), body.reason, 'body_cap');
      if (route.authorization.action === 'bootstrap') {
        const malformed = emptyBodyRefusal(body.text);
        if (malformed !== null) return refuse(auth, shapeOf(route), malformed.reason, malformed.classifier);
      }
      const authorization = await httpAuthorizationDecision(env, route.authorization, { memberId: auth.memberId }, { machineId, tokenId: auth.tokenId, body: body.text });
      if (!authorization.allowed) {
        if (route.authorization.action === 'bootstrap') return refuse(auth, shapeOf(route), LINK_REQUIRES_ADMIN, 'link_requires_admin');
        if (route.authorization.action === 'owner') {
          const code = authorization.resource?.ownerPending ? 'owner_pending' : 'not_owner';
          return Response.json({ persisted: false, code, reason: code });
        }
        return refuse(auth, shapeOf(route), NOT_ADMIN, 'not_admin');
      }
      // The two routes that admit a lapsed credential act on it directly: a refresh is fenced by `TOKEN_LIVE`, and a self-revocation is the ending itself.
      const answered = await route.credential(route.admitsLapsed === true ? env : credentialWrites(env, auth), {
        memberId: auth.memberId, machineId, tokenId: auth.tokenId, expiresAt: auth.expiresAt,
        lineageRoot: auth.lineageRoot, lineageStartedAt: auth.lineageStartedAt, runtime: auth.runtime, ...machineContractHeaders(request), body: body.text, now, clock: deps.now,
      });
      return await memberMachineSettings(request, env, auth, answered, route);
    } catch (err) {
      return failed(env, auth, route, err);
    }
  }

  /**
   * A Deployment-scoped request: a worker's claim, lease or end.
   *
   * The declaration admits a live administrator after bounded parsing. Lease
   * and end refusals tell an authenticated worker that its authority has ended.
   */
  async function asDeployment(request: Request, env: ServerEnv, auth: MemberAuth, machineId: string, route: DeploymentRoute, now: number): Promise<Response> {
    try {
      const body = await readBoundedBody(request, route.maxBodyBytes ?? MAX_BODY_BYTES);
      if (!body.ok) return refuse(auth, shapeOf(route), body.reason, 'body_cap');
      const decision = await httpAuthorizationDecision(env, route.authorization, { memberId: auth.memberId }, { machineId, tokenId: auth.tokenId, body: body.text });
      if (!decision.allowed) {
        if (!decision.subject?.live && route.path.startsWith('/worker/')) return workerLivenessAnswer(route.path);
        return refuse(auth, shapeOf(route), NOT_ADMIN, 'not_admin');
      }
      const worker: WorkerPrincipal = { kind: 'member', tokenId: auth.tokenId, machineId };
      // A worker's lease writes answer to its lease identity, which a first-use rotation carries to the successor, and a claim asserts its own credential in its commit. Step and model reports confer no authority.
      return await route.deployment({ ...env, db: memberWriteStore(env.db, auth.memberId, 'admin') }, { worker, body: body.text, now, clock: deps.now });
    } catch (err) {
      if (err instanceof MemberWriteRefused) return refuse(auth, shapeOf(route), NOT_ADMIN, 'not_admin');
      return failed(env, auth, route, err);
    }
  }

  /**
   * A runner bearer: authenticated against runner credentials alone, admitted only to a route only a runner reaches
   * or a Deployment-scoped worker route whose declaration names the runner subject, and refused everywhere else as
   * an unknown credential. A superseded credential presented to the rotation route inside its idle bound ends every
   * credential of its runner.
   */
  async function runner(
    request: Request, env: ServerEnv, token: string, matched: ReturnType<typeof matchRoute>, url: URL, now: number, source: string,
    anonymous: () => Promise<Response>,
  ): Promise<Response> {
    const digest = await sha256Hex(token);
    const rotation = matched?.route.auth === 'runner' && matched.route.admitsLapsed === true;
    let auth: Awaited<ReturnType<typeof authenticateRunner>>;
    try {
      auth = await authenticateRunner(env.db, digest, now, rotation ? 'lapsed' : 'live');
    } catch (err) {
      if (!(err instanceof SchemaMismatchError)) throw err;
      emitSchemaMismatch(err);
      return matched && admitsRunner(matched.route) ? runnerUnavailable() : unavailable();
    }
    if (auth?.state === 'removed') {
      if (matched === null || !admitsRunner(matched.route)) return anonymous();
      if (!(await env.sourceLimit.limit({ key: source })).success) return limited();
      return unauthorized({ code: RUNNER_REMOVED_CODE, removedAt: auth.removedAt });
    }
    if (auth === null) {
      emit({ kind: 'auth_failed', credential: 'runner', matched: matched !== null, source: (await sha256Hex(source)).slice(0, 16) });
      const replay = await detectRunnerReplay(env.db, digest);
      if (replay !== null && rotation && replay.issuedAt + RUNNER_LINEAGE_IDLE_MS > now) {
        const revoked = await revokeRunnerLineage(env.db, replay, now);
        emit({ kind: 'runner_lineage_replayed', runnerId: replay.runnerId, tokenId: replay.credentialId, revoked });
        return (await env.sourceLimit.limit({ key: source })).success ? replayRevoked() : limited();
      }
      return anonymous();
    }
    try {
      return withProtocol(await admittedRunner(request, env, auth, matched, url, now));
    } catch (err) {
      emit({ kind: 'request_error', error_class: classify(err, errorClassifierOf(env)), runnerId: auth.runnerId, tokenId: auth.credentialId });
      return withProtocol(matched && admitsRunner(matched.route) ? runnerUnavailable() : unavailable());
    }
  }

  /** Order: successor activation → token limit → protocol window → route admission → body → declared authorization → handler under the runner write guard. */
  async function admittedRunner(request: Request, env: ServerEnv, auth: RunnerAuth, matched: ReturnType<typeof matchRoute>, url: URL, now: number): Promise<Response> {
    if (auth.predecessorId !== null && auth.firstUsedAt === null) {
      await activateRunnerSuccessor(env.db, { ...auth, predecessorId: auth.predecessorId }, now);
      emit({ kind: 'successor_activated', runnerId: auth.runnerId, tokenId: auth.credentialId, predecessorId: auth.predecessorId });
    }
    if (!(await env.tokenLimit.limit({ key: auth.credentialId })).success) return limited();
    if (!protocolSupported(request)) return unsupportedProtocol();
    if (!matched) return wrongMethod(request.method, url.pathname, admitsRunner) ?? unauthorized();
    const { route, params } = matched;
    if (!admitsRunner(route)) return unauthorized();
    const refuseRunner = (reason: string, classifier: Classifier): Response => {
      emit({ kind: 'ingest_refused', runnerId: auth.runnerId, tokenId: auth.credentialId, reason: classifier });
      return refusalResponse('persisted', classifier, reason, 'terminal');
    };
    const body = await readBoundedBody(request, 'maxBodyBytes' in route ? route.maxBodyBytes ?? MAX_BODY_BYTES : MAX_BODY_BYTES);
    if (!body.ok) return refuseRunner(body.reason, 'body_cap');
    const expiry = route.auth === 'runner' && route.admitsLapsed === true ? 'lapsed' : 'live';
    const subject = await runnerSubject(env.db, auth, now, expiry);
    const removalRefusal = async (): Promise<Response | null> => {
      const runner = await readRunner(env.db, auth.runnerId);
      return runner?.state === 'removed' ? unauthorized({ code: RUNNER_REMOVED_CODE, removedAt: runner.removedAt }) : null;
    };
    if (!await authorizeHttp(env, route.authorization, subject, { body: body.text, params })) {
      if (!subject.live) {
        const removed = await removalRefusal();
        if (removed !== null) return removed;
      }
      if (!subject.live && route.path.startsWith('/worker/')) return workerLivenessAnswer(route.path);
      return refuseRunner(RUNNER_SCOPE_REFUSAL, 'refused');
    }
    const guarded = { ...env, db: runnerWriteStore(env.db, auth.credentialId, expiry) };
    const worker: WorkerPrincipal = { kind: 'runner', runnerId: auth.runnerId, credentialId: auth.credentialId, machineId: null };
    try {
      if (route.auth === 'runner') return await route.runner(guarded, { auth, body: body.text, now, origin: url.origin });
      return await route.deployment(guarded, { worker, body: body.text, now, clock: deps.now });
    } catch (err) {
      if (err instanceof RunnerWriteRefused) return (await removalRefusal()) ?? refuseRunner(RUNNER_SCOPE_REFUSAL, 'refused');
      throw err;
    }
  }

  /**
   * The run principal: the one live run this credential dispatched, in the run's
   * own Project. The header must name that Project — one Project per request is
   * an invariant every principal obeys — and nothing resolves a Project into
   * existence here: the run row's key already guarantees it exists, and a run
   * never spends a Project seat. The body is read as on every json route.
   */
  async function asRun(request: Request, env: ServerEnv, auth: MemberAuth, route: RunRoute, now: number): Promise<Response> {
    const projectId = requestedProject(request);
    if (projectId === null) return refuse(auth, shapeOf(route), NO_PROJECT, 'no_project');
    const held = await heldRunOfCredential(env, auth, now);
    if (held === null) return refuse(auth, shapeOf(route), NO_LIVE_RUN, 'no_run');
    if (projectId !== held.projectId) return refuse(auth, shapeOf(route), RUN_PROJECT_MISMATCH, 'project_mismatch', { runId: held.id });
    try {
      const body = await readBoundedBody(request, MAX_BODY_BYTES);
      if (!body.ok) return refuse(auth, shapeOf(route), held.task === CARD_TASK ? `${body.reason}. ${CARD_WRITE_BOUND}` : body.reason, 'body_cap');
      const subject = await runSubject(env, held, auth.tokenId);
      if (!await authorizeHttp(env, route.authorization, subject, { projectId, run: held, body: body.text })) return refuse(auth, shapeOf(route), RUN_SCOPE, 'run_scope');
      return await route.run(env, { projectId: held.projectId, run: held, tokenId: auth.tokenId, body: body.text, now, clock: deps.now });
    } catch (err) {
      return failed(env, auth, route, err);
    }
  }

  /** The retained runtime channel receives only its credential-bound dispatch and Project. */
  async function asRunControl(request: Request, env: ServerEnv, auth: MemberAuth, route: Extract<MemberRoute, { bodyMode: 'json'; handler: unknown }>, now: number): Promise<Response> {
    const receipt = async (response: Response): Promise<Response> => {
      const result = await response.clone().json() as Record<string, unknown>;
      const code = runControlRefusalCode(result.code);
      if (result.persisted !== false || code === null) return response;
      const refusalId = await recordRunControlRefusal(env.db, auth.tokenId, code);
      return refusalId === null ? response : Response.json({ ...result, refusalId }, { status: response.status, headers: response.headers });
    };
    const projectId = requestedProject(request);
    if (projectId === null) return receipt(refuse(auth, shapeOf(route), NO_PROJECT, 'no_project'));
    const body = await readBoundedBody(request, MAX_BODY_BYTES);
    if (!body.ok) return receipt(refuse(auth, shapeOf(route), body.reason, 'body_cap'));
    if (auth.machineId === null) return receipt(refuse(auth, shapeOf(route), NO_MACHINE_IDENTITY, 'no_machine_identity'));
    const context = { projectId, memberId: auth.memberId, machineId: auth.machineId,
      tokenId: auth.tokenId, expiresAt: auth.expiresAt, lineageRoot: auth.lineageRoot, lineageStartedAt: auth.lineageStartedAt,
      runtime: auth.runtime, body: body.text, bodyBytes: body.bytes, now, clock: deps.now, origin: new URL(request.url).origin };
    if (!await inProcessCredential(env, auth.tokenId)) return receipt(refuse(auth, shapeOf(route), IN_PROCESS_SCOPE, 'run_scope'));
    const admission = await admitRunControl(env, auth, projectId, route.path, body.text, now);
    if (!admission.held) return receipt(refuse(auth, shapeOf(route), NO_LIVE_RUN, 'no_run'));
    if (!await authorizeHttp(env, route.authorization, await runSubject(env, admission.run, auth.tokenId), { projectId, run: admission.run, body: body.text })) return receipt(refuse(auth, shapeOf(route), RUN_SCOPE, 'run_scope'));
    if (admission.settled !== undefined) return admission.settled;
    const principal = { ...context, runDeadline: runDeadline(admission.run) };
    const guarded = CONTROL_CAPABILITIES[route.path]?.writeGuard === 'batch'
      ? { ...env, db: runWriteStore(env.db, projectId, admission.run.id, runtimeCaller(principal)) } : env;
    let answered: Response;
    const started = deps.now();
    try { answered = await route.handler(guarded, principal); }
    catch (error) {
      if (!(error instanceof RunWriteExpired)) throw error;
      answered = refuse(auth, shapeOf(route), NO_LIVE_RUN, 'no_run');
    }
    await recordRunRoute(env, auth, { path: route.path, answered, heldBefore: admission.run, now, durationMs: Math.max(0, deps.now() - started) });
    return receipt(answered);
  }

  async function handleRequest(request: Request, env: ServerEnv): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    const route = matchRoute(request.method, pathname)?.route;
    const raw = route?.auth === 'session' && 'raw' in route && route.raw !== undefined;
    const timing = pathname.startsWith('/context/') ? { startedAt: performance.now(), stages: new ContextTimings() } : null;
    const answer = (response: Response): Response => stamp(timing === null ? response : withContextServerTiming(response, timing.startedAt, timing.stages), raw);
    try {
      const response = await run(request, env, timing?.stages);
      return answer(response);
    } catch (err) {
      emit({ kind: 'request_error', error_class: classify(err, errorClassifierOf(env)) });
      return answer(unavailable());
    }
  }

  return { handleRequest };
}
