import { projectRead } from '../auth/operation-handler.js';
import { dashboardPolicies } from '../auth/http-authorization.js';
import { processedAttachment, processedBody } from '../read/processed.js';
import { processed_isProcessedBodyKind as isProcessedBodyKind } from '../read/catalog/processed.js';
import { bundleContentEnv } from '../core/archive-bundle.js';
import { notFound, sessionInScope } from './scope.js';
import { documentBody, isDocumentBodyKind } from '../content/session-pages.js';

const ATTACHMENT_IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const PROCESSED_SECURITY = {
  'content-security-policy': "default-src 'none'; sandbox",
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'cache-control': 'private, no-store',
};

/**
 * A typed projected field or attachment, served with current Project admission. A prompt's or reply's text and a tool's
 * input or output are read from the session's document at the locator the row carried: `session`, `generation`,
 * `owner` and `page`.
 */
export const handleProcessedBody = projectRead(dashboardPolicies.processed, ({ params, searchParams }) => {
  const { kind } = params;
  if (!isProcessedBodyKind(kind)) return notFound();
  let id: string;
  try { id = decodeURIComponent(params.id); } catch { return notFound(); }
  if (!isDocumentBodyKind(kind)) return { kind, id } as const;
  const sessionId = searchParams.get('session'), owner = searchParams.get('owner');
  const generation = Number(searchParams.get('generation')), page = Number(searchParams.get('page'));
  if (sessionId === null || owner === null || !Number.isSafeInteger(generation) || !Number.isSafeInteger(page)) return notFound();
  return { kind, id, sessionId, locator: { generation, owner, page, revision: searchParams.get('revision') ?? undefined } } as const;
}, ({ content, db, key }) => async input => {
  if (input.kind === 'attachment') return processedAttachment(content, key, input.id);
  if (input.locator) {
    if (!(await sessionInScope(db, key, input.sessionId))) return notFound();
    const text = await documentBody(content, key.projectId, input.sessionId, input.kind, input.id, input.locator);
    return text === 'stale' ? Response.json({ error: 'stale_cursor' }, { status: 409 }) : text;
  }
  return processedBody(bundleContentEnv(content), key, input.kind, input.id);
}, (body, { id }) => {
  if (body === null) return notFound();
  if (typeof body === 'string') return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8', ...PROCESSED_SECURITY } });
  const image = ATTACHMENT_IMAGES.has(body.mediaType);
  return new Response(body.body, { headers: {
    ...PROCESSED_SECURITY,
    'content-type': image ? body.mediaType : 'application/octet-stream',
    'content-length': String(body.size),
    ...(image ? {} : { 'content-disposition': `attachment; filename="${encodeURIComponent(id)}"` }),
  } });
});
