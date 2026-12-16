import { agentSignInRefusal } from '@goondocks/myco-shared/vocabulary';
import { RunnerSignInUnavailable } from '../auth/runners.js';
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

/** A request body read once: an object with its fields, other JSON, or text that is not JSON. */
export type DecodedBody = { form: 'object'; fields: Record<string, unknown> } | { form: 'json' | 'text' };
export type BodyForm = DecodedBody['form'];

export function decodeBody(body: string): DecodedBody {
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return { form: 'text' }; }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? { form: 'object', fields: parsed as Record<string, unknown> } : { form: 'json' };
}

export async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try { return parseJsonObject(await request.text()); } catch { return null; }
}

/** Every runner sign-in surface reports an unavailable chosen key as the same actionable refusal. */
export const withRunnerSignInRefusal = <A extends unknown[]>(handler: (...args: A) => Promise<Response>) => async (...args: A): Promise<Response> => {
  try { return await handler(...args); }
  catch (error) {
    if (error instanceof RunnerSignInUnavailable) return Response.json({ error: agentSignInRefusal.key.credential_unavailable }, { status: 409 });
    throw error;
  }
};
