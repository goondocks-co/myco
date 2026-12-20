/**
 * The connection hint `POST /mcp` issues at a successful `initialize`.
 *
 * The value is a version, a random UUID and a short digest of the tool
 * definitions this process offers that kind of caller. The digest is worked
 * out once, from the catalogues alone: nothing is stored, and a later call
 * reads no database for it. The hint decides nothing about who is calling,
 * what they may do, or which session is captured.
 */
import { sha256Hex } from '../hash.js';
import { TASK_TOOLS } from '../core/task-catalogue.js';
import { TOOL_DEFINITIONS, type ToolDefinition } from './definitions.js';
import { externalDefinitions } from './external.js';
import { runAllowlist } from './run-allowlist.js';
import { runDefinitions } from './run-surface.js';

export const SESSION_HINT_HEADER = 'mcp-session-id';
/** Bound on a presented hint: version, UUID, digest, and the separators. */
export const SESSION_HINT_MAX_CHARS = 80;
const HINT_VERSION = '1';
const DIGEST_CHARS = 16;
const HINT = new RegExp(`^${HINT_VERSION}\\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.[0-9a-f]{${DIGEST_CHARS}}$`);

export type OfferKind = 'member' | 'run' | 'grant';

const listed = (definitions: readonly ToolDefinition[]) =>
  definitions.map((definition) => ({
    name: definition.name,
    description: definition.description,
    inputSchema: definition.inputSchema,
    annotations: definition.annotations ?? null,
  }));

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
}

function runOffers(): unknown {
  return Object.entries(TASK_TOOLS).flatMap(([task, tools]) => [
    listed(runDefinitions(runAllowlist(tools, { dryRun: false }), task)),
    listed(runDefinitions(runAllowlist(tools, { dryRun: true }), task)),
  ]);
}

async function digestOf(offer: unknown): Promise<string> {
  return (await sha256Hex(canonical(offer))).slice(0, DIGEST_CHARS);
}

const ready: Promise<Readonly<Record<OfferKind, string>>> = Promise.all([
  digestOf(listed(TOOL_DEFINITIONS)),
  digestOf(runOffers()),
  digestOf(listed(externalDefinitions())),
]).then(([member, run, grant]) => ({ member, run, grant }));

/** Digests of the three caller kinds, computed once for this process. */
export function offerDigests(): Promise<Readonly<Record<OfferKind, string>>> {
  return ready;
}

/** A fresh hint for one successful initialization of this caller kind. */
export async function mintSessionHint(kind: OfferKind): Promise<string> {
  return `${HINT_VERSION}.${crypto.randomUUID()}.${(await offerDigests())[kind]}`;
}

export type PresentedHint =
  | { kind: 'absent' }
  | { kind: 'unreadable' }
  | { kind: 'readable'; digest: string };

/** Absent and unreadable stay distinct; neither is authority. */
export function readSessionHint(value: string | null): PresentedHint {
  if (value === null || value === '') return { kind: 'absent' };
  if (value.length > SESSION_HINT_MAX_CHARS || !HINT.test(value)) return { kind: 'unreadable' };
  return { kind: 'readable', digest: value.slice(-DIGEST_CHARS) };
}

/** True when Accept names `text/event-stream` with a positive quality. */
export function acceptsEventStream(accept: string | null): boolean {
  if (accept === null || accept.trim() === '') return false;
  for (const part of accept.split(',')) {
    const [rawType, ...params] = part.split(';');
    if (rawType?.trim().toLowerCase() !== 'text/event-stream') continue;
    const quality = params.map((param) => param.trim()).find((param) => param.toLowerCase().startsWith('q='));
    const weight = quality === undefined ? 1 : Number(quality.slice(2));
    if (Number.isFinite(weight) && weight > 0) return true;
  }
  return false;
}

const NOTICE = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });

/** The finished JSON-RPC answer, preceded by the tool-list notice, as one finite event stream. */
export async function noticeThenAnswer(response: Response): Promise<Response> {
  const payload = await response.text();
  const headers = new Headers(response.headers);
  headers.set('content-type', 'text/event-stream');
  headers.delete('content-length');
  return new Response(`event: message\ndata: ${NOTICE}\n\nevent: message\ndata: ${payload}\n\n`, {
    status: response.status,
    headers,
  });
}

/** The single JSON-RPC method of a parsed body, or undefined for a batch or a non-request. */
export function singleMethod(body: unknown): string | undefined {
  if (Array.isArray(body) || typeof body !== 'object' || body === null) return undefined;
  const method = (body as { method?: unknown }).method;
  return typeof method === 'string' ? method : undefined;
}
