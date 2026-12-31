/**
 * The Cloudflare side of the recovery producer: the provider's export API, the signed download, and the staging
 * store. The account credential reaches exactly one origin, the provider's own API, and is carried by nothing else:
 * a signed download URL is fetched without it, and no caller can name the account, the database or the host, which
 * come from the Deployment's own bindings.
 */
import { withDeadline } from '../../core/deadline.js';
import type {
  AttemptPart, PortFailure, ProducerPorts, RangeAnswer,
} from '../../core/recovery-producer.js';
import { PRODUCER_LIMITS, stagedSqlKey, TransientProducerFailure, type RecoveryAdmission } from '../../core/recovery-producer.js';
import { readHostedRecoveryConfiguration, HOSTED_RECOVERY_CREDENTIAL_NAMES, STAGING_OBJECTS_DIRECTORY, stagingPath, type HostedRecoveryConfiguration } from '../../core/recovery-staging.js';
import { discardStoredBody, hashStoredObject, streamStoredObject } from '../../core/stored-object.js';
import { r2RefusedDigest } from './r2-digest.js';
import { readD1ExportAnswer, transientExportStatus } from '@goondocks/myco-shared/d1-export';

/** The one origin an account credential is sent to. */
export const CLOUDFLARE_API_ORIGIN = 'https://api.cloudflare.com';

/** The name this target writes into a staging manifest; the reader's schema accepts it. */
export const STAGING_TARGET = 'cloudflare';

/** The provider's floor for every multipart part but the last; a smaller one is refused at completion. */
export const R2_MINIMUM_PART_BYTES = 5 * 1024 * 1024;

/** The bindings that name what a hosted recovery records about this Deployment, all rendered from its deployment record. */
interface RecoveryConfigurationBindings {
  MYCO_RECOVERY_CONFIGURATION?: string;
  MYCO_RECOVERY_ACCOUNT_ID?: string;
  MYCO_RECOVERY_DATABASE_ID?: string;
  MYCO_FLEET?: string;
  MYCO_ORIGIN?: string;
}

/**
 * This Deployment's recorded configuration, from its own bindings: the rendered configuration, read by the one
 * recovery configuration reader and held to every setting the runtime binds on its own. Those are the account and
 * database the export names, the fleet dispatch counts against (`MYCO_FLEET`), and the origin runs call back to
 * (`MYCO_ORIGIN`, the recorded URL's origin). All are rendered from one deployment record, so a configuration that
 * disagrees with any of them is stale and records nothing.
 */
export function boundRecoveryConfiguration(bindings: RecoveryConfigurationBindings): { ok: true; configuration: HostedRecoveryConfiguration } | { ok: false; reason: string } {
  const rendered = bindings.MYCO_RECOVERY_CONFIGURATION;
  if (rendered === undefined || rendered === '') {
    return { ok: false, reason: 'this server carries no recovery configuration; update it so its deploy config renders one' };
  }
  let parsed: unknown;
  try { parsed = JSON.parse(rendered); } catch { return { ok: false, reason: 'this server\'s recovery configuration is not readable; update it so its deploy config renders one' }; }
  const read = readHostedRecoveryConfiguration(parsed);
  if (!read.ok) return read;
  if (read.configuration.accountId !== bindings.MYCO_RECOVERY_ACCOUNT_ID || read.configuration.databaseId !== bindings.MYCO_RECOVERY_DATABASE_ID) {
    return { ok: false, reason: 'this server\'s recovery configuration names another account or database than its export target' };
  }
  const recordedFleet = read.configuration.fleet === undefined ? undefined : String(read.configuration.fleet);
  if (recordedFleet !== bindings.MYCO_FLEET) {
    return { ok: false, reason: 'this server\'s recovery configuration names another fleet than the one it runs with' };
  }
  let recordedOrigin: string | undefined;
  try { recordedOrigin = read.configuration.url === undefined ? undefined : new URL(read.configuration.url).origin; } catch {
    return { ok: false, reason: 'this server\'s recovery configuration names an address that is not a URL' };
  }
  if (recordedOrigin !== bindings.MYCO_ORIGIN) {
    return { ok: false, reason: 'this server\'s recovery configuration names another address than the one it runs at' };
  }
  return read;
}

/** What a hosted recovery records about an attempt: the Deployment's bound configuration with who started it, and every recovery credential name. */
export function recordedAdmission(configuration: HostedRecoveryConfiguration, startedBy: string): { configuration: Record<string, unknown>; credentialsRequired: string[] } {
  return { configuration: { ...configuration, startedBy }, credentialsRequired: [...HOSTED_RECOVERY_CREDENTIAL_NAMES] };
}

/**
 * An admission as it travels to the producer object. Worker and producer object code do not change together, so the
 * wire carries both shapes: who started the attempt, which a producer object of this release reads, and the recorded
 * configuration and credential names, which a producer object of the previous release reads.
 */
export type RecoveryAdmissionWire = Omit<RecoveryAdmission, 'startedBy'> & {
  startedBy?: string;
  configuration?: Record<string, unknown>;
  credentialsRequired?: readonly string[];
  /** Why the sending Worker could not record its configuration; a producer object admits no new attempt from such a wire. */
  unrecordable?: string;
};

/**
 * The wire for one admission, from the Worker's own bound configuration. A Worker that cannot read it still sends the
 * admission, carrying no recorded fields and why, so a token an attempt already carries or one already retired
 * is answered by the producer object, and a fresh one is refused there before anything is staged.
 */
export function recoveryAdmissionWire(admission: RecoveryAdmission, bindings: RecoveryConfigurationBindings): RecoveryAdmissionWire {
  const bound = boundRecoveryConfiguration(bindings);
  if (!bound.ok) return { ...admission, unrecordable: bound.reason };
  return { ...admission, ...recordedAdmission(bound.configuration, admission.startedBy) };
}

/** Who started an admitted attempt, from either wire shape: its own field, or the recorded configuration a previous Worker sends. */
export function admittedStarter(wire: RecoveryAdmissionWire): string {
  if (typeof wire.startedBy === 'string' && wire.startedBy !== '') return wire.startedBy;
  const recorded = wire.configuration?.startedBy;
  if (typeof recorded === 'string' && recorded !== '') return recorded;
  throw new Error('a recovery admission names no member who started it');
}

interface ExportTarget {
  accountId: string;
  databaseId: string;
  tables: readonly string[];
  /** The credential, held only here and sent only to `CLOUDFLARE_API_ORIGIN`. */
  token: string;
  /** Stand-in for the provider API, refused outside a loopback recording runtime. */
  apiOrigin?: string;
}

export interface StagingBucket {
  put(key: string, body: ReadableStream<Uint8Array> | Uint8Array, options?: { httpMetadata?: { contentType?: string }; sha256?: string }): Promise<{ size: number } | null>;
  /** Releases one staged file owned by a failed preparation or retention; an absent key is not an error. */
  delete(key: string): Promise<void>;
  get(key: string, options?: { range?: { offset: number; length: number } }): Promise<{ body: ReadableStream<Uint8Array>; size: number } | null>;
  head(key: string): Promise<{ size: number } | null>;
  createMultipartUpload(key: string): Promise<{ uploadId: string }>;
  resumeMultipartUpload(key: string, uploadId: string): {
    uploadPart(part: number, body: ReadableStream<Uint8Array> | Uint8Array): Promise<{ etag: string }>;
    complete(parts: Array<{ partNumber: number; etag: string }>): Promise<{ size: number }>;
    abort(): Promise<void>;
  };
}

/**
 * Only a recording runtime may name an export origin of its own, and only over loopback. An operator's Deployment
 * records no runtime of that kind, so no configuration, request or caller can send the account credential anywhere
 * but the provider.
 */
export function exportApiOrigin(target: ExportTarget, testRoutesEnabled: boolean): string {
  if (target.apiOrigin === undefined || target.apiOrigin === '') return CLOUDFLARE_API_ORIGIN;
  const origin = new URL(target.apiOrigin);
  const loopback = origin.hostname === '127.0.0.1' || origin.hostname === 'localhost' || origin.hostname === '[::1]';
  if (!testRoutesEnabled || !loopback) throw new Error('a recovery export origin other than the provider API is refused');
  return origin.origin;
}

const digestOf = async (bytes: Uint8Array): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
};

/** Whether a provider failure is worth another attempt rather than ending this one: the export API's own rule. */
export const transientStatus = transientExportStatus;

/**
 * A failure as facts alone. The producer is told what kind of failure happened and with what status, and never a
 * message: a provider's text, an exception and a signed URL all reach this boundary and none of them may pass it.
 */
const failure = (cause: PortFailure['cause'], status: number | null, transient: boolean): PortFailure => ({ cause, status, transient });

/** A request or an answer that did not arrive whole is worth another attempt. */
const TRANSPORT = failure('transport', null, true);

/**
 * How the provider and its stores name a failure that is worth another attempt: a request that did not land, a body
 * that stopped mid-answer, a store answering its own overload. Their wording is matched here and nowhere else, and a
 * failure this does not recognise ends the attempt rather than being retried without end.
 */
const WORTH_ANOTHER = /\b(408|429|500|502|503|504)\b|internal error|service unavailable|too many requests|slow down|timeout|timed out|connection|reset|disconnect|aborted|network|stream/i;

/** True for a failure reading an answer that had already begun; a malformed body is the provider's answer, not a fault. */
const interrupted = (error: unknown): boolean => !(error instanceof SyntaxError);

/**
 * Runs one call to the staging store, spending a transient attempt on a failure worth another rather than ending the
 * attempt. A refusal this does not recognise, and every deterministic refusal of its own, still ends it.
 */
async function stored<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (error instanceof TransientProducerFailure) throw error;
    if (WORTH_ANOTHER.test(detail)) throw new TransientProducerFailure(failure('storage', null, true));
    throw error;
  }
}

/**
 * Where a staged object's bytes are read from: the Deployment's own object store, which a recovery copies out of and
 * never writes to.
 */
interface SourceObjects {
  get(key: string): Promise<{ body: ReadableStream<Uint8Array>; size: number } | null>;
}

/** Failure cleanup needs only the staging store, independently of export credentials. */
export function cloudflareFailurePorts(bucket: StagingBucket, now = Date.now) {
  return { now, async abortUpload(prefix: string, uploadId: string) {
    await stored(() => bucket.resumeMultipartUpload(stagedSqlKey(prefix), uploadId).abort());
  } };
}

/** The producer's ports over one Deployment's own bindings. */
export function cloudflareProducerPorts(
  target: ExportTarget, bucket: StagingBucket, source: SourceObjects,
  options: { testRoutes?: boolean; now?: () => number; requestMs?: number } = {},
): ProducerPorts {
  const origin = exportApiOrigin(target, options.testRoutes === true);
  const endpoint = `${origin}/client/v4/accounts/${target.accountId}/d1/database/${target.databaseId}/export`;
  const now = options.now ?? (() => Date.now());
  /** The export API's answer ends by this deadline, so a request that never answers ends as a transient failure. The producer times every other call. */
  const requestMs = options.requestMs ?? PRODUCER_LIMITS.requestMs;
  return {
    ...cloudflareFailurePorts(bucket, now),
    pollExport: (bookmark) => withDeadline(requestMs, async (signal) => {
      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: 'POST',
          signal,
          headers: { authorization: `Bearer ${target.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            output_format: 'polling',
            dump_options: { tables: [...target.tables] },
            ...(bookmark === null ? {} : { current_bookmark: bookmark }),
          }),
        });
      } catch {
        return { status: 'error', bookmark, failure: TRANSPORT };
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch (error) {
        // An answer that stopped mid-body never arrived; a body that is not JSON is an answer of the provider's own.
        if (interrupted(error)) return { status: 'error', bookmark, failure: TRANSPORT };
        body = undefined;
      }
      // The one reading of an export answer (`readD1ExportAnswer`), put in the producer's words. Its wording is never
      // read or carried.
      const read = readD1ExportAnswer(response.status, body, bookmark);
      switch (read.kind) {
        case 'running': return { status: 'running', bookmark: read.bookmark };
        case 'complete':
          if (read.bookmark === null) return { status: 'error', bookmark: null, failure: failure('protocol', null, false) };
          return { status: 'complete', bookmark: read.bookmark, signedUrl: read.signedUrl };
        case 'ended': return { status: 'ended', bookmark: read.bookmark, ...(read.absent === true ? { absent: true as const } : {}) };
        case 'refused-login': return { status: 'refused', failure: failure('http', read.status, false) };
        case 'unknown': return { status: 'error', bookmark: read.bookmark, failure: failure(read.cause, read.status, read.transient) };
      }
    }),
    async readRange(url, offset, length, signal) {
      // The signed URL is a capability of its own: it is fetched with no Authorization header.
      let response: Response;
      try {
        response = await fetch(url, { signal, headers: { range: `bytes=${offset}-${offset + length - 1}`, 'accept-encoding': 'identity' } });
      } catch {
        return { status: 'error', failure: TRANSPORT };
      }
      let handedOff = false;
      try {
        if ([401, 403, 404, 410].includes(response.status)) return { status: 'gone' };
        if (response.status === 200) return { status: 'unranged' };
        if (response.status !== 206) {
          return { status: 'error', failure: failure('http', response.status, transientStatus(response.status)) };
        }
        const encoding = (response.headers.get('content-encoding') ?? '').trim().toLowerCase();
        if (encoding !== '' && encoding !== 'identity') {
          return { status: 'error', failure: failure('encoding', response.status, true) };
        }
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
        const start = Number(range?.[1]);
        const end = Number(range?.[2]);
        const total = Number(range?.[3]);
        const requestedEnd = offset + length - 1;
        if (range === null || ![start, end, total, requestedEnd].every(Number.isSafeInteger) || start !== offset
          || end < start || end >= total || end !== Math.min(requestedEnd, total - 1) || response.body === null) {
          return { status: 'error', failure: failure('protocol', response.status, false) };
        }
        const answer: RangeAnswer = {
          status: 'part',
          bytes: response.body!,
          length: end - start + 1,
          total,
          etag: response.headers.get('etag'),
        };
        handedOff = true;
        return answer;
      } finally {
        if (!handedOff && response.body !== null) await discardStoredBody(response.body);
      }
    },
    async beginUpload(prefix, signal) {
      const upload = await stored(() => bucket.createMultipartUpload(stagedSqlKey(prefix)));
      if (signal?.aborted) {
        await stored(() => bucket.resumeMultipartUpload(stagedSqlKey(prefix), upload.uploadId).abort());
        signal.throwIfAborted();
      }
      return upload.uploadId;
    },
    async writePart(prefix, uploadId, part, body, length, signal) {
      const stream = body instanceof Uint8Array
        ? new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(body); controller.close(); } })
        : body;
      const metered = streamStoredObject(stream, length, signal, true);
      const declared = typeof FixedLengthStream === 'function' ? metered.stream.pipeThrough(new FixedLengthStream(length), { signal }) : metered.stream;
      try {
        const written = await stored(() => bucket.resumeMultipartUpload(stagedSqlKey(prefix), uploadId).uploadPart(part, declared));
        signal.throwIfAborted();
        const held = metered.result();
        if (held.overrun || !held.finished || held.bytes !== length) throw new Error('a staged part is not the length its range answered');
        return { sha256: held.sha256!, etag: written.etag };
      } finally {
        await metered.release();
      }
    },
    async completeUpload(prefix, uploadId, parts: AttemptPart[]) {
      try {
        const object = await bucket.resumeMultipartUpload(stagedSqlKey(prefix), uploadId)
          .complete(parts.map((part) => ({ partNumber: part.part, etag: part.etag })));
        return { bytes: object.size };
      } catch (error) {
        // An upload the provider no longer holds is the interrupted-completion case, and the caller reconciles the
        // stored bytes against the recorded digests. Any other refusal is classified like every other store call.
        const detail = error instanceof Error ? error.message : String(error);
        if (/does not exist|NoSuchUpload|10024/i.test(detail)) return null;
        return stored(() => Promise.reject(error));
      }
    },
    async readStoredRange(prefix, offset, length, signal) {
      return stored(async () => {
        const object = await bucket.get(stagedSqlKey(prefix), { range: { offset, length } });
        if (object === null) return null;
        return hashStoredObject(object.body, length, signal);
      });
    },
    async storedSize(prefix) {
      return stored(async () => (await bucket.head(stagedSqlKey(prefix)))?.size ?? null);
    },
    async writeStagingFile(prefix, name, body) {
      const key = `${prefix.replace(/\/$/, '')}/${name}`;
      await stored(() => bucket.put(key, new TextEncoder().encode(body), { httpMetadata: { contentType: 'application/json' } }));
    },
    async readStagingFile(prefix, name, signal) {
      return stored(async () => {
        const object = await bucket.get(`${prefix.replace(/\/$/, '')}/${name}`);
        if (object === null) return null;
        // A read the caller has stopped waiting for is released unread.
        if (signal?.aborted === true) {
          await discardStoredBody(object.body);
          return null;
        }
        return await new Response(object.body).text();
      });
    },
    async readStagedPart(prefix, offset, bytes, signal) {
      return stored(async () => {
        // A range read cannot be cancelled here, so a read the caller has stopped waiting for is released unread.
        const object = await bucket.get(stagedSqlKey(prefix), { range: { offset, length: bytes } });
        if (object === null) return null;
        if (signal.aborted) {
          await discardStoredBody(object.body);
          return null;
        }
        return new Uint8Array(await new Response(object.body).arrayBuffer());
      });
    },
    digest: (bytes) => digestOf(bytes),
    async copyObject(prefix, { key, source: sourceKey }, expected, signal) {
      return stored(async () => {
        const object = await source.get(sourceKey);
        if (object === null) return { status: 'missing' as const };
        // A source whose size is not the size its row records is refused before a byte of it is written.
        if (signal.aborted || (expected.bytes !== null && object.size !== expected.bytes)) {
          await discardStoredBody(object.body);
          if (signal.aborted) return { status: 'error' as const, failure: failure('transport', null, true) };
          return { status: 'error' as const, failure: failure('provider', null, false) };
        }
        const metered = streamStoredObject(object.body, object.size, signal, expected.sha256 === null);
        // R2 takes a stream only of a declared length, so on the Worker runtime the copy is declared at its size.
        const body = typeof FixedLengthStream === 'function' ? metered.stream.pipeThrough(new FixedLengthStream(object.size)) : metered.stream;
        try {
          const options = expected.sha256 === null
            ? { httpMetadata: { contentType: 'application/octet-stream' } }
            // The store holds the copy to the digest the source recorded, so a changed byte is refused at the write.
            : { httpMetadata: { contentType: 'application/octet-stream' }, sha256: expected.sha256 };
          const written = await bucket.put(stagingPath(prefix, STAGING_OBJECTS_DIRECTORY, key), body, options);
          const held = metered.result();
          if (held.overrun || !held.finished || held.bytes !== object.size || written === null || written.size !== object.size) {
            return { status: 'error' as const, failure: failure('provider', null, false) };
          }
          return { status: 'copied' as const, sha256: expected.sha256 ?? held.sha256!, bytes: held.bytes };
        } catch (error) {
          if (metered.result().overrun || r2RefusedDigest(error)) return { status: 'error' as const, failure: failure('provider', null, false) };
          throw error;
        } finally {
          await metered.release();
        }
      });
    },
  };
}
