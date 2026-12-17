import { DocumentFailure } from './document-errors.js';
import { SHA256 } from '@stablelib/sha256';
import type { ContentStore } from './adapters.js';
import { blobObjectKey } from './blob-objects.js';
import { admitDerivedUpload, contentRegistration, durableProofHeld, publishDerivedUpload, recordProofOfRegistered, type DerivedAuthority } from '../db/storage/content-lifecycle.js';
import { uploadSettlement, type UploadSettlement } from '../db/storage/object-lifecycle.js';
import { BLOB_RESERVATION_TTL_MS } from '../constants.js';
import { sourceLiveGuard } from '../db/storage/content-source.js';
import { sha256HexOf, utf8 } from '../hash.js';
import { measuredContentEnv } from './content-budget.js';

export interface DerivedContentSource {
  projectId: string;
  sessionId: string;
  eventId: string;
  tokenId: string;
  envelopeHash: string;
  sourceKind: 'event' | 'tool-input' | 'receipt' | 'transcript' | 'bundle' | 'document';
  resourceId?: string;
  /** Set where a member's own request derives the body. That request's store carries the authority to publish it. */
  memberTokenId?: string;
}

export interface VerifiedContent {
  key: string;
  generation: string | null;
  size: number;
  digest: string;
  preparationCalls?: number;
}
/** Where a body is prepared. `settle` releases an upload whose writer's own store may refuse it by then; absent, that store does. */
export type PreparationStore = Pick<ContentStore, 'db' | 'blobs'> & { settle?: UploadSettlement };
export interface ContentPublicationGuard { sql: string; params: readonly unknown[] | (() => readonly unknown[]) }

/** Verifies a complete stored body in bounded chunks without retaining the body in memory. */
export async function verifyContentObject(env: Pick<ContentStore, 'blobs'>, physical: string, size: number, digest: string): Promise<void> {
  return visitVerifiedContent(env,physical,size,digest);
}

/** A stored body that is not valid UTF-8. */
export class ContentTextInvalid extends DocumentFailure {
  constructor(cause: unknown) { super('content_text_invalid', { cause }); }
}

function decode(decoder: TextDecoder, bytes?: Uint8Array): string {
  try { return decoder.decode(bytes, { stream: bytes !== undefined }); }
  catch (error) {
    if (error instanceof TypeError) throw new ContentTextInvalid(error);
    throw error;
  }
}

/** Inspect the upload as the store verifies its digest. A binary suffix passes through untouched. */
export function inspectUpload(body: ReadableStream<Uint8Array> | null) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let utf8: number | null = null;
  const inspect = (bytes?: Uint8Array) => {
    if (utf8 === 0) return;
    try {
      decode(decoder, bytes);
      if (bytes === undefined) utf8 = 1;
    } catch (error) {
      if (!(error instanceof ContentTextInvalid)) throw error;
      utf8 = 0;
    }
  };
  const stream = body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(bytes, controller) { inspect(bytes); controller.enqueue(bytes); },
    flush() { inspect(); },
  })) ?? null;
  return { stream, verdict: () => utf8 };
}

/** Document failures require verified bytes. A binary probe can stop as soon as UTF-8 fails. */
export async function readVerifiedContentText(
  env: Pick<ContentStore, 'blobs'>, physical: string, size: number, digest: string, mode: 'verify' | 'classify' = 'verify',
): Promise<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true }), parts: string[] = [];
  let invalid: ContentTextInvalid | undefined;
  await visitVerifiedContent(env, physical, size, digest, bytes => {
    if (invalid) return;
    try { parts.push(decode(decoder, bytes)); }
    catch (error) {
      if (mode === 'classify' || !(error instanceof ContentTextInvalid)) throw error;
      invalid = error;
    }
  });
  if (invalid) throw invalid;
  parts.push(decode(decoder));
  return parts.join('');
}

async function visitVerifiedContent(env:Pick<ContentStore,'blobs'>,physical:string,size:number,digest:string,chunk?:(bytes:Uint8Array)=>void):Promise<void>{
  const object = await env.blobs.get(physical);
  if (object === null) throw new DocumentFailure('content_archive_missing');
  if (object.size !== size) { await object.body.cancel(); throw new DocumentFailure('content_archive_size_mismatch'); }
  const hash = new SHA256();
  let bytes = 0;
  const reader = object.body.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > size) throw new DocumentFailure('content_archive_size_mismatch');
      chunk?.(next.value);
      hash.update(next.value);
    }
    const actual = [...hash.digest()].map(value => value.toString(16).padStart(2, '0')).join('');
    if (bytes !== size || actual !== digest) throw new DocumentFailure('content_archive_digest_mismatch');
  } finally {
    try { await reader.cancel(); } finally { reader.releaseLock(); hash.clean(); }
  }
}

/** Registered generation publication under immutable internal source authority. */
export async function prepareDerivedStream(
  env: PreparationStore, source: DerivedContentSource,
  body: { size: number; digest: string; stream(): ReadableStream<Uint8Array> }, now: number,
  publicationGuard?: ContentPublicationGuard,
): Promise<VerifiedContent> {
  const db = env.db;
  const publicationStarted=Date.now();
  const sourceAuthority = sourceLiveGuard(source);
  const live = () => publicationGuard === undefined ? sourceAuthority : {
    sql: `(${sourceAuthority.sql}) AND (${publicationGuard.sql})`,
    params: [...sourceAuthority.params, ...(typeof publicationGuard.params === 'function'
      ? publicationGuard.params() : publicationGuard.params)],
  };
  const authority: DerivedAuthority = { projectId: source.projectId, key: body.digest, size: body.size, tokenId: source.tokenId, sessionId: source.sessionId,
    eventId: source.eventId, envelopeHash: source.envelopeHash, sourceKind: source.sourceKind, sourceId: source.resourceId ?? source.eventId };
  const guards = () => [live()];
  const existing = await contentRegistration(db, source.projectId, body.digest);
  if (existing !== null) {
    if (existing.size !== body.size) throw new DocumentFailure('content_registration_unverified');
    const physical = blobObjectKey(source.projectId, body.digest, existing.generation);
    if (!await durableProofHeld(db, source.projectId, body.digest, existing.generation, body.size)
      && await env.blobs.ensureDurable?.(physical) !== true) throw new DocumentFailure('content_durability_unavailable');
    await verifyContentObject(env, physical, body.size, body.digest);
    await recordProofOfRegistered(db, guards(), authority, existing.generation, now);
    return { key: body.digest, digest: body.digest, size: body.size, generation: existing.generation };
  }
  const generation = crypto.randomUUID();
  const physical = await admitDerivedUpload(db, guards(), generation, authority, now + BLOB_RESERVATION_TTL_MS, now);
  let published = false;
  let stored = false;
  try {
    const object = await env.blobs.put(physical, body.stream(), { size:body.size,sha256: body.digest, httpMetadata: { contentType: 'application/json' } });
    stored = true;
    if (object.durable !== true) throw new DocumentFailure('content_durability_unavailable');
    if (object.size !== body.size) throw new DocumentFailure('content_archive_size_mismatch');
    await verifyContentObject(env, physical, body.size, body.digest);
    await publishDerivedUpload(db, guards(), { generation, physical, authority, now, liveAt: now + Math.max(0, Date.now() - publicationStarted) });
    published = true;
    return { key: body.digest, digest: body.digest, size: body.size, generation };
  } finally {
    if (!published) await (env.settle ?? uploadSettlement(db))({ reservation: generation, physical, authorityConsumed: false, stored }, now);
  }
}

/** Prepares complete admitted logical bytes before their projection publishes a display prefix. */
export async function prepareDerivedContent(env: PreparationStore, source: DerivedContentSource, text: string, now: number,
  publicationGuard?: ContentPublicationGuard): Promise<VerifiedContent> {
  const bytes = utf8(text);
  const digest = await sha256HexOf(bytes);
  const measured=measuredContentEnv(env);
  const content=await prepareDerivedStream(measured.env, source, { size: bytes.byteLength, digest,
    stream: () => new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }) }, now, publicationGuard);
  return { ...content,preparationCalls:measured.usage.statements+measured.usage.blobCalls };
}
