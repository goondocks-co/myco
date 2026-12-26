import { refusalFinal } from '@goondocks/myco-shared/refusal-subject';
import { inspectUpload } from '../core/registered-content.js';
import { admitBlobUpload, reconcileBlobUpload } from '../db/storage/blob-admission.js';
import { beginUploadIntent, type UploadSettlement } from '../db/storage/object-lifecycle.js';
import { contentRegistration, publishMemberUpload } from '../db/storage/content-lifecycle.js';
import type { ServerEnv } from '../core/adapters.js';
import { memberAdmitted } from '../db/raw/resources.js';
import { BLOB_RESERVATION_TTL_MS, MAX_BLOB_BYTES } from '../constants.js';
import { blobCapReason } from './body.js';
import { classifyBlobStore, emit, type Classifier } from '../telemetry.js';

export const MAX_MEDIA_TYPE_CHARS = 128;
const TOKEN = String.raw`[A-Za-z0-9!#$%&'*+.^_\`|~-]+`;
/** RFC 7231 media type: type "/" subtype followed by zero or more `; name=value` parameters, values as tokens or quoted strings. */
/** A quoted parameter value: RFC 7230 qdtext without the separators a canonical form would re-parse as further parameters. */
const QUOTED = String.raw`"[^"\\;=\x00-\x1F\x7F]*"`;
const MEDIA_TYPE = new RegExp(String.raw`^(${TOKEN})/(${TOKEN})((?:\s*;\s*${TOKEN}=(?:${QUOTED}|${TOKEN}))*)\s*$`);

/** Stored — `mediaType` is the blob row's, the first uploader's, so a duplicate upload with another type sees the stored one — or refused with its stable `code`: a refusal without a `code` cannot be built. */
export type BlobResult =
  | { stored: true; duplicate: boolean; key: string; size: number; mediaType: string }
  | { stored: false; code: Classifier; final: boolean; reason: string };

const TEXT_PLAIN = 'text/plain';
const TEXT_PLAIN_UTF8 = 'text/plain; charset=utf-8';

/** Each `name=value` parameter of a media type's tail, taken whole: a quoted value keeps its separators. */
const PARAMETER = new RegExp(String.raw`;\s*(${TOKEN})=(${QUOTED}|${TOKEN})`, 'g');

/** The canonical form of a media type: lowercase type/subtype, parameters lowercased and joined as `; name=value`; a bare `text/plain` is `text/plain; charset=utf-8`. Null when the header does not parse or is too long. */
export function canonicalMediaType(header: string | null): string | null {
  if (header === null || header.length > MAX_MEDIA_TYPE_CHARS) return null;
  const m = MEDIA_TYPE.exec(header);
  if (!m) return null;
  const params = [...m[3].matchAll(PARAMETER)].map(([, name, value]) => `${name.toLowerCase()}=${value.replace(/"/g, '').toLowerCase()}`);
  const canonical = [`${m[1].toLowerCase()}/${m[2].toLowerCase()}`, ...params].join('; ');
  return canonical === TEXT_PLAIN ? TEXT_PLAIN_UTF8 : canonical;
}

/** Bytes on their way in: the digest they must have, their declared type and length, and the stream nothing has read yet. */
export interface Upload { key: string; mediaType: string | null; contentLength: number; body: ReadableStream<Uint8Array> | null }

/** Whose upload it is. `now` is the request's admission; `clock` reads the moment of each later step. */
export interface Uploader { projectId: string; tokenId: string; memberId: string; now: number; clock: () => number }

/** The store holds the uploader's authority to each commit. `settle` releases what this upload took once that authority has ended. */
export type UploadEnv = Pick<ServerEnv, 'db' | 'blobs'> & Partial<Pick<ServerEnv, 'platform'>> & { settle: UploadSettlement };

/** A terminal refusal. An unread request body needs no handling: the platform rejects a body that never completes before the Worker is invoked, and absorbs one that did. */
function refuse({ projectId, tokenId }: Uploader, reason: string, classifier: Classifier): BlobResult {
  emit({ kind: 'blob_refused', projectId, tokenId, reason: classifier });
  return { stored: false, code: classifier, final: refusalFinal(classifier), reason };
}

/**
 * Content-addressed upload under its own authority.
 *
 * - **Authority first.** One commit writes the reservation row, whose id is this upload's generation. Nothing touches the
 *   object store before it. The same batch consumes the credential's expired authorities, journaling their bytes
 *   (`core/object-release.ts`).
 * - **Bytes under the generation.** A registered row decides a duplicate before any byte moves, for a member whose own
 *   upload it was. With none, the body is stored at `<project>/<key>~<generation>` (`core/blob-objects.ts`), a name no
 *   other write uses. Bytes already in the store under another name are never taken as this upload's.
 * - **Reconcile.** The reservation moves to the size the store recorded.
 * - **Registration consumes the authority.** One batch registers the row only while the reservation stands for exactly
 *   these bytes, counts them on the credential, records who uploaded them, removes the reservation and resolves the
 *   settlement intent; the same batch journals this upload's bytes when a row already registers the content or the
 *   authority expired.
 * - **Every other exit consumes it too.** A refusal, a failed or unknown store write, or an error journals the
 *   generation's bytes and removes the reservation in one batch (`settle`). An unresolved PUT retains a durable
 *   settlement intent; the wake job revisits its exact key after authority is consumed, including after an acknowledged
 *   delete, and the walk over the store finds anything else that lands with no owner.
 *
 * Each of those commits stands on its own: the store it goes through refuses it once the credential, the member or the
 * Project no longer holds, so bytes the object store took are never an entitlement to register them. Null answers an
 * upload whose reservation expired, or another consumer took first, also when another upload registered the content
 * meanwhile: a retry stores under a fresh generation.
 */
export async function storeUpload(env: UploadEnv, uploader: Uploader, upload: Upload): Promise<BlobResult | null> {
  const { db } = env;
  const { projectId, tokenId, memberId, now, clock } = uploader;
  const { key, contentLength: size } = upload;
  const mediaType = canonicalMediaType(upload.mediaType);
  if (mediaType === null) return refuse(uploader, 'invalid content-type', 'media_type');
  if (size === 0) return refuse(uploader, 'empty body', 'empty_body');

  // No volume is an admission: capture is never refused for the bytes a credential has stored (#1416). The sweep beside it
  // is keyed on the credential alone, so a credential whose requests keep dying accumulates rows no faster than it makes
  // them, and the drain consumes what a credential that never uploads again leaves.
  const reservation = crypto.randomUUID();
  await admitBlobUpload(db, reservation, projectId, key, tokenId, size, now + BLOB_RESERVATION_TTL_MS, now);
  const expired = (): null => { emit({ kind: 'blob_upload_expired', projectId, tokenId }); return null; };
  const duplicate = (row: { size: number; media_type: string }): BlobResult => ({ stored: true, duplicate: true, key, size: row.size, mediaType: row.media_type });

  let settled = false;
  let consumed = false;
  let physical: string | undefined;
  let stored = false;
  try {
    const existing = await contentRegistration(db, projectId, key);
    if (existing && await memberAdmitted(db, projectId, 'blob', key, memberId)) return duplicate(existing);

    let storedSize: number;
    let utf8: number | null;
    try {
      physical = await beginUploadIntent(db, reservation, clock());
      const inspected = inspectUpload(upload.body);
      const object = await env.blobs.put(physical, inspected.stream, { size, sha256: key, httpMetadata: { contentType: mediaType } });
      stored = true;
      storedSize = object.size;
      utf8 = inspected.verdict();
    } catch (err) {
      if (classifyBlobStore(err, env.platform?.classifyBlobFailure) === 'digest') return refuse(uploader, 'digest mismatch', 'digest_mismatch');
      throw err;
    }
    // The ceiling holds against the size the store recorded, not only against the length the caller declared.
    if (storedSize > MAX_BLOB_BYTES) return refuse(uploader, blobCapReason(storedSize, MAX_BLOB_BYTES), 'blob_cap');
    if (!await reconcileBlobUpload(db, storedSize, clock() + BLOB_RESERVATION_TTL_MS, reservation)) {
      consumed = true;
      return expired();
    }

    const row = await publishMemberUpload(db, { utf8, physical, reservation, projectId, key, size: storedSize, mediaType, tokenId, at: clock() });
    settled = true;
    if (row?.generation === reservation) return { stored: true, duplicate: false, key, size: storedSize, mediaType };
    // Another upload holds the content. Once this one's authority has ended nothing recorded it as this member's, so it is sent again.
    return row !== null && await memberAdmitted(db, projectId, 'blob', key, memberId) ? duplicate(row) : expired();
  } finally {
    if (!settled) await env.settle({ reservation, ...(physical === undefined ? {} : { physical }), authorityConsumed: consumed, stored }, clock());
  }
}
