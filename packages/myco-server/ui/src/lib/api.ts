import type { contactOutcome } from '@goondocks/myco-shared/vocabulary';
import type { BudgetStatus } from '@goondocks/myco-shared/budget-status';
import type { FleetQueue, RunnerFleetRecord } from '@goondocks/myco-shared/runner-fleet';
import { AUTOMATIC_HEADER, PRESENCE_PATH, SERVER_UPDATING } from '@goondocks/myco-shared/live-marks';
import { serverTarget } from '@goondocks/myco-shared/server-update-words';
import { PROBE_MS, waitForUpdate } from './update-wait';

/** A machine's reported harness wiring on Health. */
export interface MachineHarnessHealth {
  id: string;
  provisioned: true;
  state: 'ready' | 'held_elsewhere' | 'binary_missing' | 'unwritable' | 'trust_required' | 'repair_failed';
  ranAt?: number;
  hookRepairAt?: number;
  action?: string;
  toolsDeployment?: string;
  machineId: string;
  machineName: string | null;
}

/** One machine and agent: when it last sent anything, and the Project that capture landed in. */
export interface CaptureRow {
  machineId: string;
  /** The machine's name, served to the member it belongs to alone; null to anyone else, and while it has none. */
  machineName: string | null;
  /** The member the machine belongs to, served to every viewer; Myco's own runtime is named Myco. */
  member: { id: string; label: string | null } | null;
  agent: string | null;
  lastEventAt: number;
  projectId: string;
}

/**
 * A refusal or failure answered by the server, carrying the status, the
 * server's error and reason codes when it sent them, and the parsed body. The dashboard
 * words known refusals by code and can show the server’s message for an unknown code.
 */
export class ApiError extends Error {
  readonly code: string | undefined;
  /** What was refused, where `code` names only the kind of refusal, as `bad_request` does. */
  readonly reasonCode: string | undefined;

  /** `retryAfterMs` is how long the server asks to be left alone, or null when it does not say; `read` is whether nothing but a read was asked for. */
  constructor(public readonly status: number, public readonly body: unknown, public readonly retryAfterMs: number | null = null, public readonly read = false) {
    super(`server answered ${status}`);
    const named = (field: string): string | undefined => {
      const value: unknown = typeof body === 'object' && body !== null ? Reflect.get(body, field) : undefined;
      return typeof value === 'string' && value.trim() !== '' ? value : undefined;
    };
    this.code = named('error');
    this.reasonCode = named('reasonCode');
    this.name = 'ApiError';
  }
}

/** Whether the server refused because an update holds its writes. No other failure says this, a 503 included. */
export const isServerUpdating = (error: unknown): boolean =>
  error instanceof ApiError && error.status === 503 && error.reasonCode === SERVER_UPDATING;

/** What a change an update refused says: it was not made, and nothing sends it again. That the server is updating is the page's own notice to say. */
export const NOT_SAVED = 'That wasn’t saved. You can try it again.';

/** The refusals whose `reason` is a sentence the server wrote for the person; every other one is written for an operator. */
const SAID_FOR_A_PERSON: ReadonlySet<string | undefined> = new Set(['github_access', 'project_limit']);

/** What a refusal no page has better words for says: the server's own sentence where it wrote one for a person, else what became of the change. */
export function refusedWords(error: ApiError): string {
  if (isServerUpdating(error)) return NOT_SAVED;
  const reason: unknown = SAID_FOR_A_PERSON.has(error.code) ? Reflect.get(Object(error.body), 'reason') : undefined;
  if (typeof reason === 'string' && reason.trim() !== '') return reason;
  if (error.read) return error.status >= 500 ? 'The server had a problem. Try again.' : 'The server did not answer that.';
  if (error.status >= 500) return 'The server had a problem, and the change may not have been saved. Check before you try again.';
  if (error.status === 409) return 'Something changed meanwhile, so nothing was saved. Reload the page and try again.';
  return 'The server did not accept that. Nothing was changed.';
}

/** The server answered 401: there is no dashboard session. */
export class SignedOutError extends ApiError {
  constructor(body: unknown = null) {
    super(401, body);
    this.name = 'SignedOutError';
  }
}

async function bodyOf(res: Response): Promise<unknown> {
  if (res.status === 204) return null;
  const text = await res.text();
  if (text.length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** The server's answer, or the refusal it is. */
async function answered(path: string, init: RequestInit): Promise<Response> {
  const res = await fetch(path, { ...init, credentials: 'same-origin' });
  if (res.status === 401) throw new SignedOutError(await bodyOf(res));
  if (!res.ok) {
    const after = Number(res.headers.get('retry-after') ?? Number.NaN);
    const error = new ApiError(res.status, await bodyOf(res), Number.isFinite(after) ? after * 1_000 : null, (init.method ?? 'GET') === 'GET');
    if (isServerUpdating(error)) void waitForUpdate(error.retryAfterMs ?? PROBE_MS, stillUpdating, serverTarget(Reflect.get(Object(error.body), 'target')));
    throw error;
  }
  return res;
}

const request = async <T>(path: string, init: RequestInit): Promise<T> => await bodyOf(await answered(path, init)) as T;

const READ = { method: 'GET', headers: { accept: 'application/json', [AUTOMATIC_HEADER]: '1' } } as const;

/** Asks the smallest read a session has whether the server is still updating. */
async function stillUpdating(): Promise<number | null> {
  try {
    await request('/auth/me', READ);
    return null;
  } catch (error) {
    return error instanceof ApiError && isServerUpdating(error) ? error.retryAfterMs ?? PROBE_MS : null;
  }
}

/** `wait`, or a rejection as soon as the read that waits is no longer wanted. */
function unlessAborted(wait: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return wait;
  return new Promise((resolve, reject) => {
    const stop = () => { reject(signal.reason as Error); };
    if (signal.aborted) { stop(); return; }
    signal.addEventListener('abort', stop, { once: true });
    void wait.then(() => { signal.removeEventListener('abort', stop); resolve(); });
  });
}

/**
 * Tell the server a person is using the dashboard. Nothing waits on the answer, and a failure changes nothing. The
 * answer is read through to its end: a browser holds a request open until its body is read, which would leave the
 * page never idle.
 */
export function reportPresence(): void {
  void fetch(PRESENCE_PATH, { credentials: 'same-origin', headers: { accept: 'application/json' } })
    .then((res) => res.arrayBuffer())
    .catch(() => undefined);
}

/** A read that meets an update waits with every other and asks again when the server answers, so no page's own retry rule decides it. */
async function pastUpdate<T>(read: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  for (;;) {
    try {
      return await read();
    } catch (error) {
      if (!isServerUpdating(error)) throw error;
      await unlessAborted(waitForUpdate(PROBE_MS, stillUpdating), signal);
    }
  }
}

/** A read the dashboard makes on its own: it never counts as someone using the server. */
export const fetchJson = <T>(path: string, signal?: AbortSignal): Promise<T> => pastUpdate(() => request<T>(path, { ...READ, signal }), signal);

/** One stored text a person opened, as it is. */
export const fetchText = (path: string, signal?: AbortSignal): Promise<string> => pastUpdate(async () => (await answered(path, { signal })).text(), signal);

/** The largest page the server answers, and the most pages one list follows before answering what it has. */
const FOLLOWED_PAGE_SIZE = 200;
const MAX_FOLLOWED_PAGES = 100;

/** Every page of a cursor-paged list, its rows gathered under `key`. A non-null `cursor` in the answer says the list has more rows than were followed. */
export async function fetchEveryPage<Answer extends { cursor?: string | null }>(path: string, key: keyof Answer & string, signal?: AbortSignal): Promise<Answer> {
  const sized = `${path}${path.includes('?') ? '&' : '?'}limit=${FOLLOWED_PAGE_SIZE}`;
  const first = await fetchJson<Answer>(sized, signal);
  const rows = [...(first[key] as unknown[])];
  let cursor = first.cursor ?? null;
  for (let followed = 1; cursor !== null && followed < MAX_FOLLOWED_PAGES; followed += 1) {
    const next: Answer = await fetchJson<Answer>(`${sized}&cursor=${encodeURIComponent(cursor)}`, signal);
    rows.push(...(next[key] as unknown[]));
    cursor = next.cursor ?? null;
  }
  return { ...first, [key]: rows, cursor };
}

/** A write with a JSON body. */
export function putJson<T>(path: string, body: unknown, headers: Record<string, string> = {}): Promise<T> {
  return request<T>(path, { method: 'PUT', headers: { accept: 'application/json', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}

export function patchJson<T>(path: string, body: unknown, headers: Record<string, string> = {}): Promise<T> {
  return request<T>(path, { method: 'PATCH', headers: { accept: 'application/json', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}

export function deleteJson<T>(path: string, headers: Record<string, string> = {}, body?: unknown): Promise<T> {
  return request<T>(path, { method: 'DELETE', headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
}

export function postJson<T>(path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  return request<T>(path, {
    method: 'POST',
    headers: body === undefined ? { accept: 'application/json', ...headers } : { accept: 'application/json', 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** `GET /api/status`. What the server spends, learns, queues and stores (`learning`, `budget`, `workers`, `transcriptBacklog`) is sent to an administrator alone. */
export interface StatusResponse {
  /** Learning's status line, and its last completion as an instant this screen words; null when nothing has completed, absent when unread. */
  learning?: {
    line: string; lastCompleted?: { at: number; reason: string } | null;
    /** Sessions ready to learn from and turns waiting for a summary; `building` while the counts catch up, when each is a lower bound. */
    dueSessions?: number; turnsAwaitingCards?: number; readyProjects?: number; state?: 'ready' | 'building';
    /** Sessions closed without being learned: a record of the past, not work waiting. */
    agedOutSessions?: number;
    /** Whether Myco learns by itself, and whether something holds what waits now; `line` says which. */
    automatic?: boolean; held?: boolean;
  } | null;
  budget?: BudgetStatus;
  /** How far the move of existing sessions to the current view format has come. */
  harnesses?: MachineHarnessHealth[];
  database?: { readable: boolean };
  /** The Myco release this server runs, or `source` for a development build. */
  release?: string;
  schema: { expected: number; found: number | null; matches: boolean };
  /** The target this Deployment runs on, as it names itself (`cloudflare`, `bun`), or null when it has no platform descriptor. */
  target: string | null;
  capabilities: Capability[];
  workers?: WorkerStatus;
  /** Transcripts stored and not yet read into sessions, or null where the store could not be read. */
  transcriptBacklog?: { state: 'building' } | { state?: 'ready'; limited?: true; transcripts: number; bytes: number; imported: { transcripts: number; bytes: number } } | null;
  projects: ProjectReceipt[];
  /** When each machine's agents last sent anything, most recent first. */
  capture?: CaptureRow[];
  /** The facts above that could not be read, so their absence says nothing. */
  unavailable?: string[];
}

/** A harness a worker reported offering, and whether the worker reported it logged in. Its own probe, not a provider check. */
export interface ReportedHarness {
  id: string;
  authenticated: boolean;
}

/** One worker, as the Deployment last heard from it and as its leases stand now. */
export interface WorkerRow {
  runner?: { id: string; name: string; state: 'enabled' | 'paused' | 'removed' } | null;
  credentialId: string;
  machineId: string | null;
  /** Null when the stored report could not be read; an empty list is a worker reporting none. */
  offers: ReportedHarness[] | null;
  capabilities: string[] | null;
  lastReason: typeof contactOutcome.values[number] | null;
  runnerDetails?: RunnerFleetRecord;
  /** 0 when this worker has never been recorded — a lease holder from before contacts were kept. */
  lastSeenAt: number;
  busy: { runId: string; projectId: string; task: string | null; leaseExpiresAt: number } | true | null;
  eligible: boolean;
  recent: boolean;
}

/**
 * `available` is read before any number here: a Deployment whose store could
 * not be questioned answers zeros, and those zeros mean "not known" rather than
 * "none attached".
 */
export interface WorkerStatus {
  queue?: FleetQueue;
  observedAt?: number;
  available: boolean;
  workersBusy: number | null;
  runsQueued: number | null;
  recentWithinMs: number;
  fleet: WorkerRow[] | null;
}

export interface Capability {
  capability: string;
  label: string;
  present: boolean;
  operatorNames: string[];
}

export interface ProjectReceipt {
  projectId: string;
  lastActivityAt: number | null;
  sessionCount: number;
  archivedAt: number | null;
}

/** `GET /api/projects`. */
export interface ProjectSummary {
  projectId: string;
  name: string;
  createdAt: number;
  sessionCount: number;
  lastActivityAt: number | null;
  archivedAt: number | null;
  /** Who archived it; sent to an administrator alone. */
  archivedBy?: string | null;
}

/** An archived project refuses capture and stays readable. A row from an older fixture without the field reads as live. */
export const isArchived = (p: Pick<ProjectSummary, 'archivedAt'>): boolean => p.archivedAt != null;

export interface ProjectsResponse {
  projects: ProjectSummary[];
}

/** One registered runner, its reported update state, and its pending command. */
export type RunnerRow = RunnerFleetRecord;
