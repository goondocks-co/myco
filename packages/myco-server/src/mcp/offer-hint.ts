/**
 * The connection hint `POST /mcp` issues at a successful `initialize`.
 *
 * The value is a version, a random UUID and a short digest of the listing
 * this process offers that kind of caller, after the registry and policy
 * filters. The digest is worked out once, from the catalogues alone: nothing
 * is stored, and a later call reads no database for it. The hint decides
 * nothing about who is calling, what they may do, or which session is captured.
 */
import { sha256Hex } from '../hash.js';
import { listedOfferForKind } from './server.js';

export const SESSION_HINT_HEADER = 'mcp-session-id';
/** Bound on a presented hint: version, UUID, digest, and the separators. */
export const SESSION_HINT_MAX_CHARS = 80;
const HINT_VERSION = '1';
const DIGEST_CHARS = 16;
const HINT = new RegExp(`^${HINT_VERSION}\\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.[0-9a-f]{${DIGEST_CHARS}}$`);

export type OfferKind = 'member' | 'run' | 'grant';

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
}

/** Digest of one listing, the same function the startup cache uses. */
export async function digestOfOffer(offer: unknown): Promise<string> {
  return (await sha256Hex(canonical(offer))).slice(0, DIGEST_CHARS);
}

const ready: Promise<Readonly<Record<OfferKind, string>>> = Promise.all([
  digestOfOffer(listedOfferForKind('member')),
  digestOfOffer(listedOfferForKind('run')),
  digestOfOffer(listedOfferForKind('grant')),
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

/** Split `value` on `delimiter` outside quoted strings. */
function splitOutsideQuotes(value: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!;
    if (char === '"' && value[index - 1] !== '\\') quoted = !quoted;
    if (char === delimiter && !quoted) { parts.push(current); current = ''; continue; }
    current += char;
  }
  parts.push(current);
  return parts;
}

/** Quality of one media range, or null when the weight is missing as a number or out of range. */
function qualityOf(params: readonly string[]): number | null {
  for (const param of params) {
    const trimmed = param.trim();
    const eq = trimmed.indexOf('=');
    if (eq < 0 || trimmed.slice(0, eq).trim().toLowerCase() !== 'q') continue;
    const weight = Number(trimmed.slice(eq + 1).trim());
    if (!Number.isFinite(weight) || weight < 0 || weight > 1) return null;
    return weight;
  }
  return 1;
}

/** True when Accept names `text/event-stream` with a positive quality. */
export function acceptsEventStream(accept: string | null): boolean {
  if (accept === null || accept.trim() === '') return false;
  for (const part of splitOutsideQuotes(accept, ',')) {
    const [rawType, ...params] = splitOutsideQuotes(part, ';');
    if (rawType?.trim().toLowerCase() !== 'text/event-stream') continue;
    const weight = qualityOf(params);
    if (weight !== null && weight > 0) return true;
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
