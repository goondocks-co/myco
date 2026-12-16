import { projectRead, uploadOperation } from '../auth/operation-handler.js';
import { dashboardPolicies } from '../auth/http-authorization.js';
import { RAW_CACHE_HEADERS } from '../core/raw-resources.js';
import { RETRY_AFTER_SECONDS } from '../constants.js';
import { UNAVAILABLE } from '../telemetry.js';
import { notFound } from './scope.js';

/** `POST /blobs/{sha256}`: what became of the uploaded bytes, or retryable where the upload outlived its reservation. */
export const handleBlobUpload = uploadOperation(result => result === null
  ? Response.json({ stored: false, code: UNAVAILABLE, reason: UNAVAILABLE }, { status: 503, headers: { 'retry-after': String(RETRY_AFTER_SECONDS) } })
  : Response.json(result));

/**
 * Media types served with their stored type. Everything else is served as an opaque
 * download.
 *
 * A member token is a write-only machine credential, and `canonicalMediaType`
 * (`ingest/blobs.ts`) accepts any well-formed `token/token`, so an uploader chooses the
 * type. Reflecting `text/html` onto the owner origin is script execution under the owner's
 * session on a top-level navigation — the way the transcript and spilled-text links are
 * meant to be followed.
 */
const RENDERABLE = new Set([
  'text/plain; charset=utf-8',
  'application/json',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

/** Headers that hold whether or not the type is renderable: no scripts, no framing, no plugins. */
const BLOB_SECURITY: Record<string, string> = {
  'content-security-policy': "default-src 'none'; sandbox",
  'x-frame-options': 'DENY',
};

/**
 * Blob bytes inside the resolved scope.
 *
 * Blobs are content-addressed and project-prefixed in the blob store, and the `blobs` row is keyed
 * `(project_id, key)`, so the project is in the path and the row is read before the object.
 */
export const handleBlobRead = projectRead(dashboardPolicies.raw, () => undefined, ({ blob }) => blob, result => {
  if (result === null) {
    const response = notFound();
    for (const [name, value] of Object.entries(RAW_CACHE_HEADERS)) response.headers.set(name, value);
    return response;
  }
  const { body, mediaType, size, key } = result;
  const renderable = RENDERABLE.has(mediaType);
  return new Response(body, {
    headers: {
      ...BLOB_SECURITY,
      'content-type': renderable ? mediaType : 'application/octet-stream',
      'content-length': String(size),
      ...(renderable ? {} : { 'content-disposition': `attachment; filename="${key}"` }),
      ...RAW_CACHE_HEADERS,
    },
  });
});
