import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { isProjectId, normalizeRemote } from '@goondocks/myco-shared/member-protocol';
import { MACHINE_UPDATE_HEADER, machineUpdateReport, type MachineUpdateReport } from '@goondocks/myco-shared/member-protocol';
import { SPORE_IMPORT_NOT_ADMIN } from './core/import-policy.js';
import { machineExchange } from './auth/machine-exchange.js';
import { CARD_TASK } from '@goondocks/myco-shared/turn-card';
import { CARD_WRITE_BOUND } from './core/turn-card-prompt.js';
import { AUTH_SETUP_CODES, MEMBER_SENT_AT_HEADER, RUNNER_REMOVED_CODE } from '@goondocks/myco-shared/member-protocol';
import { SIGN_IN_UNCONFIGURED } from '@goondocks/myco-shared/setup-guidance';
import { isOperationHandler, type SessionOperation } from './auth/operation-handler.js';
import { authorizedMemberStore, type Authorized } from './auth/authorization.js';
import { ProjectWriteRefused, ResourceWriteRefused, MemberWriteRefused, type DecisionRefusal } from './auth/member-write-store.js';
import { credentialWriteStore } from './auth/write-authority-store.js';
import { authorizeHttp, sessionRefusal } from './auth/http-authorization.js';
import { deny, type Principal } from './auth/operation-input.js';
import { admitProject } from './db/storage/projects.js';
import { emptyBodyRefusal, LINK_REQUIRES_ADMIN } from './auth/members.js';
import { decodeBody, parseJsonObject, type DecodedBody } from './api/scope.js';
import { RAW_CACHE_HEADERS } from './core/raw-resources.js';
import { ContextTimings, withContextServerTiming } from './core/context-timing.js';
import { githubInstallationReader } from './core/github-app.js';
import { runControlRefusalCode } from '@goondocks/myco-shared/run-control';
import { MACHINE_SETTINGS_FEATURE, MACHINE_SETTINGS_HEADER, MACHINE_SETTINGS_REVISION_HEADER, MACHINE_SETTINGS_ORDER_HEADER, MACHINE_SETTINGS_INVALIDATED_HEADER, isMachineSettingsRevision } from '@goondocks/myco-shared/member-protocol';
import type { ErrorClassifier, OutboundFetch, ServerEnv } from './core/adapters.js';
import { TURN_END_HEADER } from './ingest/turns.js';
import { stampRequest, automaticRequest } from './core/activity.js';
import { isOwnedPath, matchRoute, methodsServing, UNSERVED_PATHS, type MemberHandler, type Route, type Shape } from './routes.js';
import { activateSuccessor, authenticateServerMemberToken, releasedRunCredential, detectLineageReplay, LINEAGE_REPLAY_REVOKER, MEMBER_LINEAGE_IDLE_MS, LINEAGE_REPLAYED_CODE, MEMBER_TOKEN_PATTERN, revokedForReplay, revokeMemberLineage, type ExpiryAdmission, type MemberAuth } from './auth/tokens.js';
import { IN_PROCESS_SCOPE, CONTROL_CAPABILITIES, heldRunOfCredential, runDeadline, runtimeCaller } from './api/run-admission.js';
import { runWriteStore, RunWriteExpired } from './core/run-write-store.js';
import { recordRunCall, runCallResult, RUN_CALL_RESULT_CHARS } from './db/runs/evidence.js';
import { recordRunControlRefusal, type HeldRun } from './db/runs/lifecycle.js';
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
import { PROJECT_ARCHIVED } from './ingest/projects.js';
import { classify, emit, SchemaMismatchError, UNAVAILABLE, WriteFencedError, type Classifier } from './telemetry.js';
import { readDeploymentFence, refuseWhenFenced } from './db/meta/write-fence.js';
import { ownerConfig } from './auth/owner/config.js';
import { readCookie, verifySession } from './auth/owner/cookie.js';
import { memberByGithubId } from './auth/identity-link.js';
import { activateRunnerSuccessor, authenticateRunner, detectRunnerReplay, readRunner, revokeRunnerLineage, RUNNER_LINEAGE_IDLE_MS, RUNNER_TOKEN_PATTERN, runnerWriteStore, RunnerWriteRefused, type RunnerAuth } from './auth/runners.js';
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
const RETIRED_MEMBER_WORKER = 'Workers that sign in as a member are retired. Register a runner with myco runner register <host>.';
/** What a member who does not administer the Deployment is told on an administrator route. */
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
/** The routes a member's capture writes through: refused on an archived Project. Never refused for volume (#1416). */
const captureRoute = (route: MemberRoute): boolean => route.capture !== false;
export { isProjectId } from '@goondocks/myco-shared/member-protocol';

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

type Presented = { kind: 'member' | 'run'; token: string } | { kind: 'grant'; key: string } | { kind: 'runner'; token: string };

/** The presented credential by its shape — a minted member token, an External Agent grant key or a runner bearer — or null for anything else. The shapes are disjoint. The scheme name is case-insensitive. */
function credential(request: Request): Presented | null {
  const header = request.headers.get('authorization');
  const match = header === null ? null : /^bearer\s+(\S+)$/i.exec(header);
  if (!match) return null;
  if (MEMBER_TOKEN_PATTERN.test(match[1])) return { kind: 'member', token: match[1] };
  if (MYCO_TOKENS.run.pattern.test(match[1])) return { kind: 'run', token: match[1] };
  if (GRANT_KEY_PATTERN.test(match[1])) return { kind: 'grant', key: match[1] };
  if (RUNNER_TOKEN_PATTERN.test(match[1])) return { kind: 'runner', token: match[1] };
  return null;
}

function acceptsCredential(route: Route, kind: Presented['kind']): boolean {
  switch (kind) {
    case 'runner': return admitsRunner(route);
    case 'grant': return admitsGrant(route);
    case 'run': return route.auth === 'member' && (servesRun(route) || route.legacyRunRoute === true);
    case 'member': return route.auth === 'member' && !deploymentScoped(route) && route.legacyRunRoute !== true;
  }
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
async function protocolAdmitted(route: Route, kind: 'public' | 'enrollment' | 'runner-registration', now: number) {
  return (await authorizeHttp(undefined, route.authorization, { kind }, {}, now)).kind === 'authorized';
}

export function createServer(deps: ServerDeps) {
  async function run(request: Request, env: ServerEnv, contextTimings?: ContextTimings): Promise<Response> {
    const url = new URL(request.url);
    const matched = matchRoute(request.method, url.pathname);
    if (matched === null && isOwnedPath(url.pathname, UNSERVED_PATHS)) return Response.json({ error: 'not_found' }, { status: 404 });
    const now = deps.now();

    if (matched?.route.auth === 'public') return (await protocolAdmitted(matched.route, 'public', now)) ? matched.route.handler(request) : unauthorized();

    const source = deps.sourceOf(request);
    if (source === null) {
      emit({ kind: 'no_source_identity', matched: matched !== null });
      return unavailable();
    }
    const anonymous = async () => ((await env.sourceLimit.limit({ key: source })).success ? unauthorized() : limited());

    if (matched?.route.auth === 'telemetry') return matched.route.handler(env, request, now, source, matched.route.authorization);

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
      if (!(await protocolAdmitted(matched.route, matched.route.subject ?? 'enrollment', now))) return unauthorized();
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
      if (matched.route.auth === 'session' && (presented === null || !MYCO_TOKENS.session.pattern.test(presented))) return anonymous();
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
        if (!(await protocolAdmitted(matched.route, 'public', now))) return unauthorized();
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
        const principal: Principal = member === null ? { kind: 'account' } : { kind: 'member', memberId: member.id, githubId: session.sub };
        const decoded = decodeBody(await bounded.clone().text());
        const body = decoded.form === 'object' ? decoded.fields : {};
        const authorization = await authorizeHttp(env, matched.route.authorization, principal, {
          params: matched.params, query: url.searchParams, body, rawKind: 'raw' in matched.route ? matched.route.raw?.resource : undefined,
        }, now);
        if (authorization.kind === 'refused') return sessionRefusal(authorization, member?.id);
        freshDispatch = authorization.resource.kind === 'run' && authorization.action === 'admin' && matched.route.authorization.source.kind === 'body';
        const { subject } = authorization;
        const admittedMember = subject.memberId === undefined ? null : {
          id: subject.memberId, label: subject.label ?? null, role: subject.role === 'member' ? 'member' as const : 'admin' as const,
        };
        if (matched.route.authority === 'account') return await matched.route.handler(env, { ...context, subject, member: admittedMember });
        if (!admittedMember) return forbiddenToMember();
        if (!automaticRequest(bounded)) await stampRequest(env.db, now);
        let writeRefused: DecisionRefusal | undefined;
        const refused = (error: DecisionRefusal) => { writeRefused = error; };
        try {
          let response: Response;
          if (typeof matched.route.handler === 'function') {
            const guarded = { ...env, db: authorizedMemberStore(authorization, deps.now, refused) };
            response = await matched.route.handler(guarded, { ...context, subject, member: admittedMember });
          } else {
            const operation = matched.route.handler;
            if (!isOperationHandler(operation, matched.route.authorization)) return forbiddenToMember();
            response = await operation.invoke(authorization, { env, now, origin: url.origin, params: matched.params, searchParams: url.searchParams, body, form: decoded.form,
              ifMatch: bounded.headers.get('if-match') ?? undefined, visitor: { source, sub: session.sub, login: session.login } }, deps.now, refused);
          }
          if (writeRefused && (response.status < 400 || writeRefused instanceof ProjectWriteRefused)) throw writeRefused;
          return response;
        } catch (error) {
          if (error instanceof ProjectWriteRefused) return sessionRefusal(deny('no_project'));
          if (authorization.resource.kind === 'credential' && authorization.action === 'edit'
            && (error instanceof ResourceWriteRefused || (error instanceof MemberWriteRefused && error.stillMember))) {
            if (matched.route.authorization.resolver === 'credential') return sessionRefusal(deny('credential_edit'), admittedMember.id);
            if (matched.route.authorization.resolver === 'machine') return Response.json({ revoked: 0, revokedBy: admittedMember.id });
          }
          if (error instanceof ResourceWriteRefused) {
            if (authorization.action === 'claimant.edit' && authorization.scope.kind === 'own') return sessionRefusal(deny('not_claimant'));
            return sessionRefusal(deny('not_found'));
          }
          throw error;
        }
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
    if (!credentialPresented || (matched && !acceptsCredential(matched.route, credentialPresented.kind))) {
      if (request.headers.has('authorization')) {
        emit({ kind: 'auth_failed', credential: credentialPresented?.kind ?? 'unknown', matched: matched !== null, source: (await sha256Hex(source)).slice(0, 16) });
      }
      return anonymous();
    }
    if (credentialPresented.kind === 'grant') return grant(request, env, credentialPresented.key, matched, url, now, source, anonymous);
    if (credentialPresented.kind === 'runner') return runner(request, env, credentialPresented.token, matched, url, now, source, anonymous);
    const digest = await sha256Hex(MYCO_TOKENS[credentialPresented.kind].digestInput(credentialPresented.token));

    let auth: MemberAuth | null;
    try {
      auth = await authenticateServerMemberToken(env.db, digest, now, expiryAdmissionOf(matched?.route), credentialPresented.kind);
    } catch (err) {
      if (!(err instanceof SchemaMismatchError)) throw err;
      emitSchemaMismatch(err);
      return matched?.route.auth === 'member' ? unavailableFor(matched.route) : unavailable();
    }
    if (!auth) {
      if (credentialPresented.kind === 'run' && matched?.route.auth === 'member' && matched.route.legacyRunRoute === true && matched.route.path === '/runs/update') {
        const released = await releasedRunCredential(env.db, digest, now);
        if (released !== null) {
          if (!(await env.tokenLimit.limit({ key: released.tokenId })).success) return limited();
          if (!protocolSupported(request)) return unsupportedProtocol();
          const projectId = requestedProject(request);
          const body = await readBoundedBody(request, MAX_BODY_BYTES);
          if (projectId !== null && body.ok) {
            const admission = await authorizeHttp(env, matched.route.authorization, { kind: 'run', tokenId: released.tokenId, released: true },
              { projectId, path: matched.route.path, body: parseJsonObject(body.text) ?? {} }, now);
            if (admission.kind === 'authorized' && admission.settled) return withProtocol(admission.settled);
          }
          return anonymous();
        }
      }
      emit({ kind: 'auth_failed', credential: credentialPresented.kind, matched: matched !== null, source: (await sha256Hex(source)).slice(0, 16) });
      if (credentialPresented.kind === 'run') return anonymous();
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
      const decision = await authorizeHttp(env, route.authorization, { kind: 'grant', projectId: auth.projectId, grantId: auth.grantId }, {}, now);
      if (decision.kind === 'refused') return unauthorized();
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
      const machine = await machineExchange(credentialWrites(env, auth).db, { memberId: auth.memberId, machineId: auth.machineId! }, support, deps.now).changes(held);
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
    if (deploymentScoped(route)) return refuse(auth, shapeOf(route), RETIRED_MEMBER_WORKER, 'not_admin');
    // A credential its issuer minted not to rotate is one an orchestrator hands to every
    // sandbox it starts through the environment. It is refused every route that mints an
    // authority able to outlive it, before its body is read or its role is, whether live or
    // lapsed: the refresh, so no holder of a copy can mint a successor and fork its lineage;
    // and the GitHub link, whose dashboard session reaches invitations and new runtimes.
    // It lives out its TTL or a Stop, and is
    // renewed by minting another.
    if (mintsAuthority(route) && !auth.rotates) return refuse(auth, shapeOf(route), asksToRotate(route) ? NON_ROTATING : NON_ROTATING_AUTHORITY, 'non_rotating');
    if (auth.machineId === null) return refuse(auth, shapeOf(route), NO_MACHINE_IDENTITY, 'no_machine_identity');

    if (credentialScoped(route)) return await asCredential(request, env, auth, auth.machineId, route, now);

    const principal: Principal = { kind: 'member', memberId: auth.memberId, machineId: auth.machineId, tokenId: auth.tokenId };
    const header = request.headers.get(PROJECT_HEADER);
    if (header === null && route.bodyMode === 'json' && route.unbound !== undefined) {
      const body = await readBoundedBody(request, MAX_BODY_BYTES);
      if (!body.ok) return refuse(auth, shapeOf(route), body.reason, 'body_cap');
      const decision = await authorizeHttp(env, route.authorization, principal, {}, now);
      if (decision.kind === 'refused') return refuse(auth, shapeOf(route), NOT_ADMIN, 'not_admin');
      return route.unbound(env, { memberId: auth.memberId, machineId: auth.machineId, tokenId: auth.tokenId, body: body.text, now });
    }
    const projectId = route.bodyMode === 'json' && route.unbound && header && normalizeRemote(header) ? header : requestedProject(request);
    if (projectId === null) return refuse(auth, shapeOf(route), NO_PROJECT, 'no_project');

    const admit = async (body?: string): Promise<Response | Authorized> => {
      const decision = await authorizeHttp(env, route.authorization, principal,
        { projectId, params, capture: captureRoute(route), body: body && route.authorization.resource !== 'protocol' ? parseJsonObject(body) ?? {} : {} }, now);
      if (decision.kind === 'refused') {
        switch (decision.code) {
          case 'no_project': return refuse(auth, shapeOf(route), decision.message, 'no_project');
          case 'spore_import': return refuse(auth, shapeOf(route), SPORE_IMPORT_NOT_ADMIN.reason, SPORE_IMPORT_NOT_ADMIN.classifier);
          case 'project_archived': return refuse(auth, shapeOf(route), PROJECT_ARCHIVED, 'project_archived');
          case 'bootstrap': return refuse(auth, shapeOf(route), LINK_REQUIRES_ADMIN, 'link_requires_admin');
          case 'malformed': case 'no_selector': case 'write_target': case 'lookup_miss':
          case 'not_found': case 'ended': case 'unserved': case 'not_admin':
          case 'fresh_needs_admin': case 'not_owner': case 'owner_pending': case 'member_revoked':
          case 'not_claimant': case 'credential_edit': case 'no_run': case 'run_scope':
          case 'runner_removed':
            return refuse(auth, shapeOf(route), NOT_ADMIN, 'not_admin');
        }
      }
      if (decision.scope.kind !== 'register') return decision;
      const resolution = await admitProject(credentialWrites(env, auth).db, { projectId, name: projectId, now }, { kind: 'member', memberId: auth.memberId });
      if (resolution.resolved) {
        if (captureRoute(route) && resolution.archived) return refuse(auth, shapeOf(route), PROJECT_ARCHIVED, 'project_archived');
        return decision;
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
        const admission = await admit();
        if (admission instanceof Response) return admission;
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
      const admission = await admit(body.text);
      if (admission instanceof Response) return admission;
      if (typeof route.handler !== 'function') return await operated(route.handler, route, admission, request, env, auth, decodeBody(body.text), now);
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

  /** Runs a registered operation over the credential a member presented. It receives the decision and the body, and no Project the request named. */
  async function operated(operation: SessionOperation, route: MemberRoute, decision: Authorized, request: Request, env: ServerEnv, auth: MemberAuth, decoded: DecodedBody, now: number): Promise<Response> {
    if (!isOperationHandler(operation, route.authorization)) return refuse(auth, shapeOf(route), NOT_ADMIN, 'not_admin');
    return operation.invoke(decision, { env, now, origin: new URL(request.url).origin, params: {}, searchParams: new URLSearchParams(),
      body: decoded.form === 'object' ? decoded.fields : {}, form: decoded.form,
      credential: { expiresAt: auth.expiresAt, lineageRoot: auth.lineageRoot, lineageStartedAt: auth.lineageStartedAt, runtime: auth.runtime, report: machineContractHeaders(request) } }, deps.now);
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
      const decoded = decodeBody(body.text);
      const fields = decoded.form === 'object' ? decoded.fields : {};
      const authorization = await authorizeHttp(env, route.authorization,
        { kind: 'member', memberId: auth.memberId, machineId, tokenId: auth.tokenId, lapsed: route.admitsLapsed }, { body: fields }, now);
      if (authorization.kind === 'refused') {
        const { code, message } = authorization;
        if (code === 'lookup_miss') return Response.json({ persisted: true, project: null });
        if (code === 'no_project') return refuse(auth, shapeOf(route), message, code);
        if (code === 'bootstrap') return refuse(auth, shapeOf(route), LINK_REQUIRES_ADMIN, 'link_requires_admin');
        if (code === 'owner_pending' || code === 'not_owner') return Response.json({ persisted: false, code, reason: code });
        return refuse(auth, shapeOf(route), NOT_ADMIN, 'not_admin');
      }
      let answered: Response;
      if (typeof route.credential === 'function') {
        answered = await route.credential(credentialWrites(env, auth), {
          memberId: auth.memberId, machineId, tokenId: auth.tokenId, expiresAt: auth.expiresAt,
          lineageRoot: auth.lineageRoot, lineageStartedAt: auth.lineageStartedAt, runtime: auth.runtime, ...machineContractHeaders(request), body: body.text, now, clock: deps.now,
        });
      } else {
        answered = await operated(route.credential, route, authorization, request, env, auth, decoded, now);
      }
      return await memberMachineSettings(request, env, auth, answered, route);
    } catch (err) {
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
    const decision = await authorizeHttp(env, route.authorization,
      { kind: 'runner', runnerId: auth.runnerId, credentialId: auth.credentialId, expiry }, { params, body: parseJsonObject(body.text) ?? {} }, now);
    const removalRefusal = async (): Promise<Response | null> => {
      const runner = await readRunner(env.db, auth.runnerId);
      return runner?.state === 'removed' ? unauthorized({ code: RUNNER_REMOVED_CODE, removedAt: runner.removedAt }) : null;
    };
    if (decision.kind === 'refused') {
      if (decision.code === 'runner_removed') return unauthorized({ code: RUNNER_REMOVED_CODE, removedAt: decision.removedAt ?? null });
      if (decision.code === 'no_project') return refuseRunner(decision.message, decision.code);
      if (decision.code === 'ended' && route.path.startsWith('/worker/')) return workerLivenessAnswer(route.path);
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
    const decision = await authorizeHttp(env, route.authorization, { kind: 'run', tokenId: auth.tokenId }, { projectId }, now);
    if (decision.kind === 'refused') return decision.code === 'no_project'
      ? refuse(auth, shapeOf(route), decision.message, decision.code) : refuse(auth, shapeOf(route), NO_LIVE_RUN, 'no_run');
    if (decision.scope.kind !== 'heldRun') return refuse(auth, shapeOf(route), RUN_SCOPE, 'run_scope');
    const held = decision.scope.run;
    try {
      const body = await readBoundedBody(request, MAX_BODY_BYTES);
      if (!body.ok) return refuse(auth, shapeOf(route), held.task === CARD_TASK ? `${body.reason}. ${CARD_WRITE_BOUND}` : body.reason, 'body_cap');
      return await route.run(env, { projectId: held.projectId, run: held, tokenId: auth.tokenId, body: body.text, now, clock: deps.now });
    } catch (err) {
      return failed(env, auth, route, err);
    }
  }

  /** The retained runtime channel receives only its credential-bound dispatch and Project. */
  async function asRunControl(request: Request, env: ServerEnv, auth: MemberAuth, route: Extract<MemberRoute, { bodyMode: 'json'; handler: MemberHandler }>, now: number): Promise<Response> {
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
    const decision = await authorizeHttp(env, route.authorization, { kind: 'run', tokenId: auth.tokenId },
      { projectId, path: route.path, body: parseJsonObject(body.text) ?? {} }, now);
    if (decision.kind === 'refused') {
      if (decision.code === 'no_project') return receipt(refuse(auth, shapeOf(route), decision.message, decision.code));
      if (decision.code === 'run_scope') return receipt(refuse(auth, shapeOf(route), IN_PROCESS_SCOPE, 'run_scope'));
      return receipt(refuse(auth, shapeOf(route), NO_LIVE_RUN, 'no_run'));
    }
    if (decision.settled) return decision.settled;
    const admission = decision.scope;
    if (admission.kind !== 'heldRun') return receipt(refuse(auth, shapeOf(route), RUN_SCOPE, 'run_scope'));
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
