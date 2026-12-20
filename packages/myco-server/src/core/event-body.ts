import { DocumentFailure, type DocumentFailureCode } from './document-errors.js';
import { blobObjectKey } from './blob-objects.js';
import { admitDerivedUpload, contentRegistration, durableProofHeld, type ContentRegistration, type DerivedAuthority } from '../db/storage/content-lifecycle.js';
import { uploadSettlement, type UploadSettlement } from '../db/storage/object-lifecycle.js';
import { type EventBody } from '../db/events/body.js';
import { BLOB_RESERVATION_TTL_MS } from '../constants.js';
import { sha256HexOf } from '../hash.js';
import { emit } from '../telemetry.js';
import { verifyContentObject, type PreparationStore } from './registered-content.js';

interface BodySource {
  source: EventBody['source']; projectId: string; sessionId: string; eventId: string; tokenId: string; envelopeHash: string; nonce: string;
  payload: Uint8Array<ArrayBuffer>;
}

/** Definite answers that a registered object can never serve this payload; any other failure may pass on a retry. */
const UNREADABLE_REGISTRATION: ReadonlySet<DocumentFailureCode> = new Set<DocumentFailureCode>([
  'content_registration_unverified', 'content_archive_missing', 'content_archive_size_mismatch', 'content_archive_digest_mismatch',
]);

type BodyIdentity = Omit<EventBody, 'generation' | 'upload'>;

async function identify({ payload, ...source }: BodySource): Promise<BodyIdentity> {
  return { ...source, key: await sha256HexOf(payload), size: payload.byteLength };
}

/** The body under its standing registration, once the stored object proves it can serve these bytes. */
async function standing(env: PreparationStore, body: BodyIdentity, registered: ContentRegistration): Promise<EventBody> {
  const { projectId, key, size } = body;
  if (registered.size !== size) throw new DocumentFailure('content_registration_unverified');
  const physical = blobObjectKey(projectId, key, registered.generation);
  if (!await durableProofHeld(env.db, projectId, key, registered.generation, size) && await env.blobs.ensureDurable?.(physical) !== true) throw new DocumentFailure('content_durability_unavailable');
  await verifyContentObject(env, physical, size, key);
  return { ...body, generation: registered.generation };
}

/** Stores and verifies the body under a reservation, which every exit leaves with an owner for the bytes. */
async function upload(env: PreparationStore, body: BodyIdentity, payload: BodySource['payload'], now: number): Promise<EventBody> {
  const { projectId, sessionId, eventId, tokenId, envelopeHash, key, size, source } = body;
  const reservation = crypto.randomUUID();
  const authority: DerivedAuthority = { projectId, key, size, tokenId, sessionId, eventId, envelopeHash, sourceKind: source.kind, sourceId: source.id };
  const physical = await admitDerivedUpload(env.db, [], reservation, authority, now + BLOB_RESERVATION_TTL_MS, now);
  let stored = false;
  try {
    const object = await env.blobs.put(physical, new ReadableStream({ start(controller) { controller.enqueue(payload); controller.close(); } }),
      { size, sha256: key, httpMetadata: { contentType: 'application/json' } });
    stored = true;
    if (object.durable !== true) throw new DocumentFailure('content_durability_unavailable');
    if (object.size !== size) throw new DocumentFailure('content_archive_size_mismatch');
    await verifyContentObject(env, physical, size, key);
  } catch (error) {
    await (env.settle ?? uploadSettlement(env.db))({ reservation, physical, authorityConsumed: false, stored }, now);
    throw error;
  }
  return { ...body, generation: reservation, upload: { reservation, physical } };
}

/**
 * Makes one body of an event durable in the object store and verifies it, without registering it: the event's commit
 * registers it, or the settlement after that commit's failure consumes the authority.
 */
export async function prepareBody(env: PreparationStore, source: BodySource, now: number): Promise<EventBody> {
  const body = await identify(source);
  const registered = await contentRegistration(env.db, body.projectId, body.key);
  return registered === null ? upload(env, body, source.payload, now) : standing(env, body, registered);
}

/**
 * `prepareBody` for an event's own payload. Answers null when these bytes are registered but the stored object definitely
 * cannot serve them: the event then stores inline, so it never retries against an object that stays lost.
 */
export async function prepareEventPayload(env: PreparationStore, source: Omit<BodySource, 'source'>, now: number): Promise<EventBody | null> {
  const payload: BodySource = { ...source, source: { kind: 'event', id: source.eventId } };
  const body = await identify(payload);
  const registered = await contentRegistration(env.db, body.projectId, body.key);
  if (registered === null) return upload(env, body, source.payload, now);
  try { return await standing(env, body, registered); }
  catch (error) {
    if (!(error instanceof DocumentFailure) || !UNREADABLE_REGISTRATION.has(error.code)) throw error;
    emit({ kind: 'event_body_registration_unreadable', projectId: body.projectId });
    return null;
  }
}

/**
 * Consumes the authority of a body whose event did not store it. A failure here leaves the reservation and intent
 * standing for the drain, so it never changes the answer to the caller.
 */
export async function settleUnstoredEventBody(settle: UploadSettlement, body: EventBody, now: number): Promise<void> {
  if (body.upload === undefined) return;
  try {
    await settle({ reservation: body.upload.reservation, physical: body.upload.physical, authorityConsumed: false, stored: true }, now);
  } catch {
    emit({ kind: 'event_body_settlement_failed', projectId: body.projectId });
  }
}
