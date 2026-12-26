import { sessions_sessionInScope as coreSessionInScope } from '../read/catalog/sessions.js';

/** True when the session exists inside the already-resolved scope. Sessions are addressed with their project (`sessions` is keyed `(project_id, session_id)`, so a session id alone is not unique), which is what makes this a containment check rather than a lookup that could pick the wrong project's row. */
export const sessionInScope = coreSessionInScope;

/** An instant query parameter in epoch milliseconds: absent, or a refusal naming the parameter when it is not one. */
export function instantParam(url: Pick<URL, 'searchParams'>, name: string): number | undefined | Response {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === '') return undefined;
  if (!/^[0-9]{1,16}$/.test(raw)) return badRequest(`${name} must be an instant in epoch milliseconds`);
  return Number(raw);
}

/** The longest id a record's path segment names. */
const MAX_ID_CHARS = 192;

/**
 * The id a path segment names, or null where it names none. Ingest and the claim route admit any non-empty id within
 * their bound, so one may carry spaces, `+`, `~`, `#` or non-ASCII: the segment arrives percent-encoded, and it is
 * decoded and bounded rather than matched against a narrower grammar that would list a record and then never open it.
 */
export function idParam(raw: string | undefined, max = MAX_ID_CHARS): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw ?? '');
  } catch {
    return null;
  }
  return decoded.length > 0 && decoded.length <= max ? decoded : null;
}

/** An absent or out-of-scope entity. Never 403: a 403 confirms the thing exists. */
export const notFound = (): Response => Response.json({ error: 'not_found' }, { status: 404 });

/** A malformed request of the caller's own making — terminal, named, never retried. */
export const badRequest = (reason: string): Response => Response.json({ error: 'bad_request', reasonCode: 'invalid_request', reason }, { status: 400 });

export const ok = (body: unknown): Response => Response.json(body);

/**
 * The request body as a JSON object, or null for anything else — malformed text,
 * `null`, an array, a scalar. A caller dereferencing a body that is not an object
 * would throw, and the owner branch answers a throw as a retryable 503; a body of
 * the caller's own making is refused as terminal instead.
 */
export function parseJsonObject(body: string): Record<string, unknown> | null {
  const decoded = decodeBody(body);
  return decoded.form === 'object' ? decoded.fields : null;
}

/** A request body read once: an object with its fields, other JSON, text that is not JSON, or none. */
export type DecodedBody = { form: 'object'; fields: Record<string, unknown> } | { form: 'json' | 'text' | 'none' };
export type BodyForm = DecodedBody['form'];

export function decodeBody(body: string): DecodedBody {
  if (body.trim() === '') return { form: 'none' };
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return { form: 'text' }; }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? { form: 'object', fields: parsed as Record<string, unknown> } : { form: 'json' };
}

/** Decodes a runner's body that is a JSON object, and answers any other in the shape its routes share. */
export const objectBody = <Ask>(decode: (fields: Record<string, unknown>) => Ask) => (body: DecodedBody): Ask | Response =>
  body.form === 'object' ? decode(body.fields) : ok({ persisted: false, code: 'parse', reason: 'body must be a JSON object' });
