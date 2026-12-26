import { requestProtocolUpdate } from './protocol-update.js';
import { environmentTokenId } from './registry.js';
import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { maskedBytes, memberMask, type CaptureFormat } from './capture-mask.js';
import { blobKeyOf } from './envelope.js';
import { memberServerDialUrl } from '@myco/member/server-url.js';
/**
 * `ServerClient(record, fetch)`: one authenticated request primitive under
 * `postEvent`, `postBlob`, `refresh`, and `health`, with every outcome
 * classified on the status line first and the server's stable `code` second
 * — never on `reason` text. Timeouts come from the caller's budget: the
 * connect timeout bounds the wait for response headers, the request timeout
 * bounds the whole exchange.
 */
import { RUNNER_REMOVED_CODE } from '@goondocks/myco-shared/member-protocol';
import { deploymentScopedHeaders, LINEAGE_REPLAYED_CODE, MEMBER_CODES, MEMBER_PROTOCOL, memberHeaders, PARKED_CODE, PROTOCOL_HEADER, RESLICE_CODES, type MemberCode } from './constants.js';
import type { RequestBudget } from './budget.js';
import type { MemberEnvelope } from './envelope.js';
import { MEMBER_SENT_AT_HEADER, type HeldSegment } from '@goondocks/myco-shared/member-protocol';
import { serverHoldOf, type ServerHold } from './server-hold.js';
import type { Login } from './session-owner.js';
import type { MemberSpool } from './spool.js';
import type { MemberTokenSource } from './token-pairing.js';
import { retryAfterMs } from '@myco/utils/retry-after.js';

export { retryAfterMs };

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class CredentialRedirectError extends Error {
  readonly code = 'redirect';
  constructor() { super('The Deployment redirected a credential-bearing request'); }
}

/** Credential-bearing requests stay at the authority the caller selected. */
export async function credentialFetch(fetchImpl: FetchLike, input: string | URL | Request, init: RequestInit): Promise<Response> {
  const response = await fetchImpl(input, { ...init, redirect: 'manual' });
  if (response.status >= 300 && response.status < 400) throw new CredentialRedirectError();
  return response;
}

/** A credential and the Deployment it is for: all a Deployment-scoped request carries. */
export interface DeploymentRecord {
  serverUrl: string;
  token: string;
}

export interface ClientRecord extends DeploymentRecord, Login {
  projectId: string;
}

/** What the server answered, before classification. */
export type RawAnswer =
  | { kind: 'response'; status: number; protocolHeader: boolean; retryAfterMs?: number; json: Record<string, unknown> | null }
  | { kind: 'transport'; detail: string }
  | { kind: 'deferred'; detail: string }
  | { kind: 'timeout'; phase: TimeoutPhase; elapsedMs: number; capped: boolean };

/**
 * Where a request stood when its deadline fired: still waiting for the response's headers (connecting, the TLS
 * handshake and the server's own work, which fetch does not tell apart), or reading a body that had started.
 */
export type TimeoutPhase = 'headers' | 'body';

export type Outcome =
  | { class: 'acked'; duplicate?: boolean; blobKey?: string; transcript?: { size: number; segmentCount: number }; body: Record<string, unknown> }
  | { class: 'reslice'; code: MemberCode; heldSize: number; lastOffset?: number; held?: HeldSegment[] }
  | { class: 'parked'; code: typeof PARKED_CODE; reason: string }
  /** `final` is what the server said of a refusal whose code this build does not know; `serverCode` is that code. */
  | { class: 'refused'; code: MemberCode; authenticatedMissing?: true; serverCode?: string; final?: boolean; reason: string }
  | { class: 'retry'; status?: number; detail: string; retryAfterMs?: number; anonymousLimited?: boolean; hold?: ServerHold; timedOut?: true }
  | { class: 'deferred'; detail: string }
  /** A capped share ran out before the answer did: the server is slow, not gone. Nothing latches on it. */
  | { class: 'slow'; phase: TimeoutPhase; elapsedMs: number; detail: string }
  | { class: 'route_missing'; status: 401 }
  | { class: 'unauthorized'; status: 401; replayed?: true; runnerRemoved?: { at: number | null } }
  | { class: 'protocol'; serverProtocol?: number; minCompatMemberProtocol?: number };

export type RefreshOutcome =
  | { class: 'refreshed'; token: string; tokenId: string; expiresAt: number; refreshAfter: number }
  | { class: 'refused'; code: MemberCode; reason: string; refreshAfter?: number }
  | Extract<Outcome, { class: 'retry' | 'route_missing' | 'unauthorized' | 'protocol' }>;

export type LinkOutcome =
  | { class: 'linked'; key: string; expiresAt: number }
  | { class: 'refused'; code: MemberCode; reason: string }
  | Extract<Outcome, { class: 'retry' | 'route_missing' | 'unauthorized' | 'protocol' }>;

export const RUNNER_ROTATE_PATH = '/runners/rotate';
const EVENTS_PATH = '/events';
const LINK_GITHUB_PATH = '/members/link-github';
const BLOBS_PATH = '/blobs';
const REFRESH_PATH = '/tokens/refresh';
const IMPORT_PLAN_PATH = '/import/plan';
const HEALTH_PATH = '/health';
const JSON_CONTENT_TYPE = 'application/json';
const RETRY_AFTER_HEADER = 'retry-after';
const CODE_SET = new Set<string>(MEMBER_CODES);

const memberCode = (value: unknown): MemberCode | null => (typeof value === 'string' && CODE_SET.has(value) ? (value as MemberCode) : null);
const reasonOf = (body: Record<string, unknown> | null): string => (typeof body?.reason === 'string' ? body.reason : '');

/**
 * Whether `text` is all of the body `res` declared. A body that declares no
 * length — chunked, as a hosted Deployment answers — cannot be shown whole, and
 * neither can an encoded one: its declared length counts the encoded bytes,
 * not the decoded text read here.
 */
function bodyComplete(res: Response, text: string): boolean {
  const encoding = res.headers.get('content-encoding');
  if (encoding !== null && encoding.trim().toLowerCase() !== 'identity') return false;
  const declared = res.headers.get('content-length');
  return declared !== null && /^\d+$/.test(declared) && new TextEncoder().encode(text).byteLength === Number(declared);
}

/**
 * A response read into the shape every classifier decides on: the status line,
 * whether the server disclosed its protocol, the wait it asked for, and its
 * JSON object body where it sent one. Reading it in one place is what keeps a
 * caller from deciding on `res.json()` alone, which makes a 409 refusal and a
 * 200 answer indistinguishable.
 */
/** An answer read from its status line and headers alone, for a response whose body never arrived. */
function statusLineAnswer(res: Response): RawAnswer {
  const retryAfter = res.headers.get(RETRY_AFTER_HEADER);
  return {
    kind: 'response',
    status: res.status,
    protocolHeader: res.headers.get(PROTOCOL_HEADER) !== null,
    retryAfterMs: retryAfterMs(retryAfter),
    json: null,
  };
}

export async function rawAnswerOf(res: Response, signal?: AbortSignal): Promise<Extract<RawAnswer, { kind: 'response' }>> {
  const text = await res.text();
  // A request aborted after its status line arrived and before its body did —
  // its deadline firing as the answer lands — reads under Bun as a body that
  // ended early, often empty, rather than as an abort. That is an answer that
  // did not arrive, and it is raised as the abort it is: read as a 200, it
  // would classify as a Deployment answering in the wrong shape. A body the
  // abort did not cut, all the bytes its length declared, is the answer.
  if (signal?.aborted === true && !bodyComplete(res, text)) {
    throw signal.reason instanceof Error ? signal.reason : new Error('the request was aborted before its answer was read');
  }
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    json = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch { /* a non-JSON body classifies by its status alone */ }
  const retryAfter = res.headers.get(RETRY_AFTER_HEADER);
  return {
    kind: 'response',
    status: res.status,
    protocolHeader: res.headers.get(PROTOCOL_HEADER) !== null,
    retryAfterMs: retryAfterMs(retryAfter),
    json,
  };
}

/**
 * `POST /tokens/refresh` for a credential. The server answers it on the
 * credential alone; a Project is named whenever the caller knows one, since a
 * server that predates that answer refuses a refresh naming none. Only a
 * membership no project is bound to sends none.
 */
export async function refreshCredential(record: DeploymentRecord & { projectId?: string }, fetchImpl: FetchLike, budget: RequestBudget, protocol: number = MEMBER_PROTOCOL, mycoHome?: string): Promise<RefreshOutcome> {
  const client = new ServerClient(record, fetchImpl, { protocol, mycoHome });
  const raw = await client.request('POST', REFRESH_PATH, {
    body: '{}', headers: { 'content-type': JSON_CONTENT_TYPE }, budget, ...(record.projectId === undefined ? { scope: 'deployment' as const } : { sessions: 'none' as const }),
  });
  return classifyRefreshAnswer(raw);
}

/** One request's deadline, disposed when its awaited work ends. */
export async function withinRequestDeadline<T>(budget: RequestBudget, work: (deadline: { signal: AbortSignal; expired: () => boolean }) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const signal = budget.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, budget.signal]);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, budget.requestTimeoutMs);
  try { return await work({ signal, expired: () => timedOut }); }
  finally { clearTimeout(timer); }
}

/**
 * The sessions a Project request names, in its body or by the bytes it carries, and the spool that knows who captured
 * them; `none` where it names no session.
 */
export type NamedSessions = 'none' | { spool: MemberSpool; ids: readonly string[] };

/** A Project request always says which sessions it names: they are checked against its credential as it is sent. */
type RequestOptions = { headers?: Record<string, string>; budget: RequestBudget }
  & ({ scope: 'deployment' } | { scope?: 'project'; sessions: NamedSessions });

/** What a plan is asked of: the transcripts offered, and the sessions asked after. */
export interface ImportPlanRequest { candidates: ReadonlyArray<{ sessionId: string } & Record<string, unknown>>; sessions?: readonly string[]; [field: string]: unknown }

export class ServerClient {
  private readonly base: string;
  private readonly protocol: number;

  constructor(private readonly record: DeploymentRecord & { projectId?: string; root?: string; tokenId?: string; joinedAt?: number; memberId?: string }, private readonly fetchImpl: FetchLike = globalThis.fetch, private readonly opts: { protocol?: number; credentialSource?: MemberTokenSource; mycoHome?: string } = {}) {
    this.record = { ...record };
    this.base = record.serverUrl.replace(/\/+$/, '');
    this.protocol = opts.protocol ?? MEMBER_PROTOCOL;
  }

  get serverUrl(): string {
    return this.base;
  }

  get projectId(): string | undefined {
    return this.record.projectId;
  }

  get credentialSource(): MemberTokenSource {
    return this.opts.credentialSource ?? 'registry';
  }

  /** Who this client's own credential says it is. */
  get login(): Login {
    return this.credentialSource === 'env' ? {} : { memberId: this.record.memberId };
  }

  get captureIdentity() {
    return { root: this.record.root, joinedAt: this.record.joinedAt, tokenId: this.credentialSource === 'env' ? environmentTokenId(this.record) : this.record.tokenId ?? null };
  }

  tokenMatches(token: string): boolean {
    return this.record.token === token;
  }

  /** The headers a request in `scope` carries; a Project-scoped request from a client that names no Project is a caller's bug. */
  private headersFor(scope: 'project' | 'deployment'): Record<string, string> {
    if (scope === 'deployment') return deploymentScopedHeaders(this.record, this.protocol);
    const { projectId } = this.record;
    if (projectId === undefined) throw new Error('ServerClient needs a Project');
    return memberHeaders({ token: this.record.token, projectId }, this.protocol);
  }

  /** Only a rotation's single, typed successor is itself a credential exchange. */
  async request(method: string, path: string, init: RequestOptions & { body?: string }): Promise<RawAnswer> {
    const { body } = init;
    if (body === undefined) return this.send(method, path, init);
    if (path === RUNNER_ROTATE_PATH && init.scope === 'deployment' && method === 'POST') {
      const candidate: unknown = JSON.parse(body)?.candidate;
      if (typeof candidate === 'string' && MYCO_TOKENS.runner.pattern.test(candidate) && body === JSON.stringify({ candidate })) {
        return this.send(method, path, init);
      }
    }
    return this.send(method, path, { ...init, body: memberMask(this.opts.mycoHome, this.record.token)(body) });
  }

  /** Authenticated fetch bounded across upload, response headers and response body by the request deadline. A `deployment` request names no Project. */
  private async send(method: string, path: string, init: RequestOptions & { body?: BodyInit }): Promise<RawAnswer> {
    if (init.scope !== 'deployment' && init.sessions !== 'none' && !init.sessions.spool.carries(this, init.sessions.ids)) {
      return { kind: 'deferred', detail: 'a session waits for the member who captured it' };
    }
    const started = Date.now();
    const headers = { ...this.headersFor(init.scope ?? 'project'), ...init.headers, [MEMBER_SENT_AT_HEADER]: String(started) };
    const progress: { phase: TimeoutPhase; head?: Response } = { phase: 'headers' };
    return withinRequestDeadline(init.budget, async ({ signal, expired }) => {
      let removeCancellation: (() => void) | undefined;
      try {
        const request = async () => {
          const res = await credentialFetch(this.fetchImpl, memberServerDialUrl(`${this.base}${path}`), {
            method,
            headers,
            body: init.body,
            signal,
          });
          progress.phase = 'body';
          progress.head = res;
          const answer = await rawAnswerOf(res, signal);
          if (answer.status === 409 && answer.json?.error === 'protocol_version_unsupported' && this.opts.mycoHome) {
            requestProtocolUpdate(this.opts.mycoHome);
          }
          return answer;
        };
        if (!init.budget.capped) return await request();
        return await new Promise<Extract<RawAnswer, { kind: 'response' }>>((resolve, reject) => {
          const abort = () => reject(new Error('the capped request was cancelled'));
          if (signal.aborted) { abort(); return; }
          signal.addEventListener('abort', abort, { once: true });
          removeCancellation = () => signal.removeEventListener('abort', abort);
          void request().then(resolve, reject);
        });
      } catch (err) {
        // A status line that already says busy or failing is the answer, whatever became of its body: a stalled 5xx or
        // 429 classifies as the retry its status is, never as a slow answer that latches nothing.
        if ((expired() || init.budget.signal?.aborted) && progress.head !== undefined && (progress.head.status >= 500 || progress.head.status === 429)) return statusLineAnswer(progress.head);
        if (init.budget.signal?.aborted || (expired() && init.budget.deferOnTimeout)) return { kind: 'deferred', detail: 'delivery deferred by the caller' };
        if (expired()) return { kind: 'timeout', phase: progress.phase, elapsedMs: Date.now() - started, capped: init.budget.capped === true };
        return { kind: 'transport', detail: err instanceof Error ? err.message : String(err) };
      } finally {
        removeCancellation?.();
      }
    });
  }

  async postEvent(envelope: MemberEnvelope, budget: RequestBudget, spool: MemberSpool): Promise<Outcome> {
    const raw = await this.request('POST', EVENTS_PATH, { body: JSON.stringify(envelope), headers: { 'content-type': JSON_CONTENT_TYPE }, budget, sessions: { spool, ids: [envelope.sessionId] } });
    return classifyEventAnswer(raw);
  }

  /** What `postBlob` sends of some bytes, under the credentials held now. */
  outgoing(mediaType: string, format: CaptureFormat = 'field'): (bytes: Uint8Array) => Uint8Array {
    const mask = memberMask(this.opts.mycoHome, this.record.token);
    return (bytes) => maskedBytes(bytes, mediaType, mask, format);
  }

  async postBlob(bytes: Uint8Array, sha256: string, mediaType: string, budget: RequestBudget, sessions: NamedSessions, format: CaptureFormat = 'field'): Promise<Outcome> {
    const masked = this.outgoing(mediaType, format)(bytes);
    const key = masked === bytes ? sha256 : blobKeyOf(masked);
    const result = await this.sendBlob(masked, key, mediaType, budget, sessions);
    return result.class === 'acked' && key !== sha256 ? { ...result, blobKey: key } : result;
  }

  private async sendBlob(bytes: Uint8Array, sha256: string, mediaType: string, budget: RequestBudget, sessions: NamedSessions): Promise<Outcome> {
    const raw = await this.send('POST', `${BLOBS_PATH}/${sha256}`, {
      body: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      headers: { 'content-type': mediaType, 'content-length': String(bytes.byteLength) },
      budget, sessions,
    });
    return classifyBlobAnswer(raw);
  }

  /** POST a JSON body to a Project route that answers `persisted`, classified like an event answer. */
  async postPersisted(routePath: string, request: unknown, budget: RequestBudget, sessions: NamedSessions): Promise<Outcome> {
    const raw = await this.request('POST', routePath, { body: JSON.stringify(request), headers: { 'content-type': JSON_CONTENT_TYPE }, budget, sessions });
    return classifyEventAnswer(raw);
  }

  async refresh(budget: RequestBudget): Promise<RefreshOutcome> {
    return refreshCredential(this.record, this.fetchImpl, budget, this.protocol, this.opts.mycoHome);
  }

  /** `GET /health` answers 200 on the public route; no credential is consulted there. */
  async health(budget: RequestBudget): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budget.requestTimeoutMs);
    try {
      const res = await this.fetchImpl(memberServerDialUrl(`${this.base}${HEALTH_PATH}`), { method: 'GET', redirect: 'error', signal: controller.signal });
      return res.status === 200;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** A 401 the Deployment answered after authenticating the credential, which it stamps with its protocol: the path is not a route it serves. */
export const routeMissing = (raw: RawAnswer): boolean => raw.kind === 'response' && raw.status === 401 && raw.protocolHeader;

/** What a timeout says of itself: the step it stopped in and how long it waited. */
export const timeoutWords = (raw: Extract<RawAnswer, { kind: 'timeout' }>): string =>
  `timed out waiting for the ${raw.phase === 'headers' ? 'answer to start' : 'answer to finish'} after ${raw.elapsedMs} ms`;

/**
 * The classes every route shares, decided on the status line: 401 by the protocol header, 409 as protocol,
 * 429/503/5xx/transport as retry, and a timeout as retry, or as slow when it was a capped share's. Null when the
 * answer is a 200 the route classifies itself.
 */
function classifyCommon(raw: RawAnswer): Outcome | null {
  if (raw.kind === 'deferred') return { class: 'deferred', detail: raw.detail };
  const hold = serverHoldOf(raw);
  if (raw.kind === 'transport') return { class: 'retry', detail: raw.detail, hold };
  if (raw.kind === 'timeout') {
    return raw.capped
      ? { class: 'slow', phase: raw.phase, elapsedMs: raw.elapsedMs, detail: timeoutWords(raw) }
      : { class: 'retry', detail: timeoutWords(raw), hold, timedOut: true };
  }
  const { status } = raw;
  if (status === 200) return null;
  if (status === 401) {
    if (routeMissing(raw)) return { class: 'route_missing', status };
    if (raw.json?.code === RUNNER_REMOVED_CODE) {
      const at = raw.json.removedAt;
      return { class: 'unauthorized', status, runnerRemoved: { at: typeof at === 'number' && Number.isFinite(new Date(at).getTime()) ? at : null } };
    }
    return raw.json?.code === LINEAGE_REPLAYED_CODE ? { class: 'unauthorized', status, replayed: true } : { class: 'unauthorized', status };
  }
  if (status === 409) {
    return {
      class: 'protocol',
      serverProtocol: typeof raw.json?.server_protocol === 'number' ? raw.json.server_protocol : undefined,
      minCompatMemberProtocol: typeof raw.json?.min_compat_member_protocol === 'number' ? raw.json.min_compat_member_protocol : undefined,
    };
  }
  if (status === 429) return { class: 'retry', status, detail: 'rate limited', retryAfterMs: raw.retryAfterMs, anonymousLimited: !raw.protocolHeader, hold };
  return { class: 'retry', status, detail: `http ${status}`, retryAfterMs: raw.retryAfterMs, hold };
}

const isHeldSegment = (value: unknown): value is HeldSegment => {
  const { baseOffset, length, digestPrefix } = (value ?? {}) as Record<string, unknown>;
  return Number.isSafeInteger(baseOffset) && Number.isSafeInteger(length) && (length as number) > 0 && typeof digestPrefix === 'string';
};

/** A 200 on a persisted/stored route: acked, reslice, parked, or refused by code. */
function classifyShape(raw: Extract<RawAnswer, { kind: 'response' }>, shape: 'persisted' | 'stored'): Outcome {
  const body = raw.json;
  if (body === null) return { class: 'retry', status: 200, detail: 'malformed 200 body' };
  if (body[shape] === true) {
    const transcript = body.transcript as { size?: unknown; segmentCount?: unknown } | undefined;
    return {
      class: 'acked',
      duplicate: body.duplicate === true || undefined,
      transcript: transcript && typeof transcript.size === 'number' && typeof transcript.segmentCount === 'number'
        ? { size: transcript.size, segmentCount: transcript.segmentCount }
        : undefined,
      body,
    };
  }
  const code = memberCode(body.code);
  // Only the Deployment's own refusal says whether a record is refused for good; a proxy's answer has the shape of any JSON.
  const refusedByServer = raw.protocolHeader && body[shape] === false;
  if (code === null) return { class: 'refused', code: 'refused', serverCode: typeof body.code === 'string' ? body.code : undefined, ...(refusedByServer && typeof body.final === 'boolean' ? { final: body.final } : {}), reason: reasonOf(body) || 'unclassified refusal' };
  if (RESLICE_CODES.includes(code)) {
    const transcript = body.transcript as { size?: unknown; lastOffset?: unknown; held?: unknown } | undefined;
    return {
      class: 'reslice', code, heldSize: typeof transcript?.size === 'number' ? transcript.size : 0,
      ...(typeof transcript?.lastOffset === 'number' && { lastOffset: transcript.lastOffset }),
      ...(Array.isArray(transcript?.held) && transcript.held.every(isHeldSegment) && { held: transcript.held }),
    };
  }
  if (code === PARKED_CODE) return { class: 'parked', code, reason: reasonOf(body) };
  if (code === 'no_project' && refusedByServer) return { class: 'refused', code, authenticatedMissing: true, reason: reasonOf(body) };
  return { class: 'refused', code, reason: reasonOf(body) };
}

export function classifyEventAnswer(raw: Exclude<RawAnswer, { kind: 'deferred' }>): Exclude<Outcome, { class: 'deferred' }>;
export function classifyEventAnswer(raw: RawAnswer): Outcome;
export function classifyEventAnswer(raw: RawAnswer): Outcome {
  return classifyCommon(raw) ?? classifyShape(raw as Extract<RawAnswer, { kind: 'response' }>, 'persisted');
}

export function classifyBlobAnswer(raw: RawAnswer): Outcome {
  return classifyCommon(raw) ?? classifyShape(raw as Extract<RawAnswer, { kind: 'response' }>, 'stored');
}

/** Ask what to ship for an import. The answer is advice — every rule it applies the write path applies again — so it is classified like any other answer and a refusal ends the pass. */
export function importPlan(client: ServerClient, request: ImportPlanRequest, budget: RequestBudget, spool: MemberSpool): Promise<Outcome> {
  return client.postPersisted(IMPORT_PLAN_PATH, request, budget, { spool, ids: [...request.candidates.map((candidate) => candidate.sessionId), ...request.sessions ?? []] });
}

export async function linkGithub(client: ServerClient, budget: RequestBudget): Promise<LinkOutcome> {
  return classifyLinkAnswer(await client.request('POST', LINK_GITHUB_PATH, { body: '{}', headers: { 'content-type': JSON_CONTENT_TYPE }, budget, scope: 'deployment' }));
}

/** `POST /members/link-github`: a one-time key the member opens in a browser to connect a GitHub account. */
export function classifyLinkAnswer(raw: RawAnswer): LinkOutcome {
  const common = classifyCommon(raw);
  if (common !== null) {
    if (common.class === 'retry' || common.class === 'route_missing' || common.class === 'unauthorized' || common.class === 'protocol') return common;
    // These routes never run on a capped share; a slow answer here is retried like any other timeout.
    if (common.class === 'slow') return { class: 'retry', detail: common.detail };
    return { class: 'retry', detail: 'unexpected answer on the link route' };
  }
  const body = (raw as Extract<RawAnswer, { kind: 'response' }>).json;
  if (body === null) return { class: 'retry', status: 200, detail: 'malformed 200 body' };
  if (body.persisted === true && typeof body.key === 'string' && MYCO_TOKENS.link.pattern.test(body.key) && typeof body.expiresAt === 'number') {
    return { class: 'linked', key: body.key, expiresAt: body.expiresAt };
  }
  return { class: 'refused', code: memberCode(body.code) ?? 'refused', reason: reasonOf(body) };
}

export function classifyRefreshAnswer(raw: RawAnswer): RefreshOutcome {
  const common = classifyCommon(raw);
  if (common !== null) {
    if (common.class === 'retry' || common.class === 'route_missing' || common.class === 'unauthorized' || common.class === 'protocol') return common;
    if (common.class === 'slow') return { class: 'retry', detail: common.detail };
    return { class: 'retry', detail: 'unexpected answer on the refresh route' };
  }
  const body = (raw as Extract<RawAnswer, { kind: 'response' }>).json;
  if (body === null) return { class: 'retry', status: 200, detail: 'malformed 200 body' };
  if (body.refreshed === true && typeof body.token === 'string' && MYCO_TOKENS.member.pattern.test(body.token) && typeof body.tokenId === 'string' && typeof body.expiresAt === 'number' && typeof body.refreshAfter === 'number') {
    return { class: 'refreshed', token: body.token, tokenId: body.tokenId, expiresAt: body.expiresAt, refreshAfter: body.refreshAfter };
  }
  const code = memberCode(body.code) ?? 'refused';
  return { class: 'refused', code, reason: reasonOf(body), refreshAfter: typeof body.refreshAfter === 'number' ? body.refreshAfter : undefined };
}
