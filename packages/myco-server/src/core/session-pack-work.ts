import type { ServerEnv } from './adapters.js';
import { blobObjectKey } from './blob-objects.js';
import { prepareDerivedStream, readVerifiedContentBytes } from './registered-content.js';
import {
  decodePart, encodePart, invalidPackRow, manifestDigest, packHeaderBytes, packRowBytes, packRowsDigest,
  type SessionPackBinding, type SessionPackRow,
} from './session-pack-codec.js';
import { packDirectory, packIdentity, packPartAt, packParts, packPartSource, packPartSourceId, packUploadGuard } from '../db/sessions/session-pack-parts.js';
import { packCursor, packRowsBetween, readPackKey } from '../db/sessions/session-pack-rows.js';
import { refused } from '../db/index.js';
import { contentRegistration, contentRegistrationGone } from '../db/storage/content-lifecycle.js';
import type { SessionPack } from '../db/sessions/session-packs.js';

interface Work {
  env: ServerEnv;
  now: number;
  admitted: () => boolean;
  partBytes: number;
}
interface Mismatch {
  part: number | null;
  expectedDigest: string | null;
  storedDigest: string | null;
  liveDigest: string | null;
}
type Step =
  | { kind: 'progress' | 'produced'; pack: SessionPack }
  | { kind: 'verified' }
  | { kind: 'paused' }
  | { kind: 'mismatch'; mismatch: Mismatch };

// A part's full source range must fit a fresh verification pass as well as production.
const SOURCE_PAGES_PER_PART = 8;

type RowKey = ReturnType<typeof readPackKey>;
const bodyOf = (bytes: Uint8Array<ArrayBuffer>) => new Blob([bytes]).stream();

async function sourceRows(work: Work, pack: SessionPack, after: RowKey | null, options: {
  binding: SessionPackBinding;
  cap?: number;
  through?: RowKey;
  maxRows?: number;
}) {
  const { binding, cap, through, maxRows } = options;
  const rows: SessionPackRow[] = [];
  let bytes = packHeaderBytes(binding);
  for (let pages = 0; ; pages++) {
    if (!work.admitted()) return null;
    if (cap !== undefined && pages === SOURCE_PAGES_PER_PART) return rows;
    const page = await packRowsBetween(work.env.db, pack, after, through);
    for (const row of page.rows) {
      const size = packRowBytes(row);
      if (cap !== undefined && rows.length > 0 && bytes + size > cap) return rows;
      rows.push(row);
      bytes += size;
      if (maxRows !== undefined && rows.length > maxRows) return rows;
    }
    if (!page.more) return rows;
    after = page.next;
  }
}

export async function producePackStep(work: Work, pack: SessionPack, token: string): Promise<Step> {
  const { env, now } = work;
  const binding = { ...packIdentity(pack), part: pack.parts };
  const pending = await packPartAt(env.db, pack, pack.parts);
  const after = packCursor(pack);
  const rows = await sourceRows(work, pack, after, pending === null ? { binding, cap: work.partBytes }
    : { binding, through: readPackKey(pending.lastKey), maxRows: pending.entryRows + pending.totalRows });
  if (rows === null) return { kind: 'paused' };
  const encoded = await encodePart(binding, rows, pending === null ? work.partBytes : Number.MAX_SAFE_INTEGER);
  if (pending !== null && pending.decodedDigest !== encoded?.decodedDigest) {
    return { kind: 'mismatch', mismatch: { part: pending.part, expectedDigest: pending.decodedDigest,
      storedDigest: null, liveDigest: encoded?.decodedDigest ?? null } };
  }
  if (!work.admitted()) return { kind: 'paused' };
  if (encoded === null) {
    const directory = await packDirectory(env.db, pack);
    const digest = await manifestDigest(binding, { entryRows: pack.entry_rows, totalRows: pack.total_rows }, directory);
    if (!work.admitted()) return { kind: 'paused' };
    return { kind: 'produced', pack: await packParts.seal(env.db, pack, digest, now) };
  }
  const source = packPartSource(pack, encoded.part, token);
  const part = await packParts.hold(env.db, pack, encoded);
  if (part.decodedDigest !== encoded.decodedDigest || !work.admitted()) return { kind: 'paused' };
  const content = await prepareDerivedStream(env, source, {
    size: part.storedBytes,
    digest: part.blobKey,
    stream: () => {
      if (part.blobKey !== encoded.blobKey) throw new Error('session_pack_registration_missing');
      return bodyOf(encoded.bytes);
    },
  }, now, packUploadGuard(pack, part)).catch(async (error: unknown) => {
    if (refused(error, contentRegistrationGone)) {
      const winner = await contentRegistration(env.db, pack.project_id, part.blobKey);
      if (winner?.size === part.storedBytes) return null;
    }
    throw error;
  });
  if (content === null || !work.admitted()) return { kind: 'paused' };
  return { kind: 'progress', pack: await packParts.store(env.db, pack, part, content, now) };
}

const damagedObject = new Set(['content_archive_missing', 'content_archive_size_mismatch', 'content_archive_digest_mismatch']);

export async function verifyPackStep(work: Work, pack: SessionPack): Promise<Step> {
  const { env, now } = work;
  const binding = { ...packIdentity(pack), part: pack.verified_parts };
  if (pack.verified_parts === pack.parts) {
    const directory = await packDirectory(env.db, pack);
    const digest = await manifestDigest(binding, { entryRows: pack.entry_rows, totalRows: pack.total_rows }, directory);
    const end = directory.at(-1);
    const trailing = await packRowsBetween(env.db, pack, end === undefined ? null : readPackKey(end.lastKey));
    if (digest !== pack.manifest_digest || trailing.rows.length !== 0) {
      return { kind: 'mismatch', mismatch: { part: null, expectedDigest: pack.manifest_digest, storedDigest: digest, liveDigest: null } };
    }
    if (!work.admitted()) return { kind: 'paused' };
    await packParts.verify(env.db, pack, now);
    return { kind: 'verified' };
  }

  const part = await packPartAt(env.db, pack, pack.verified_parts);
  const prior = pack.verified_parts === 0 ? null : await packPartAt(env.db, pack, pack.verified_parts - 1);
  const mismatch = (storedDigest: string | null, liveDigest: string | null): Step => ({ kind: 'mismatch',
    mismatch: { part: binding.part, expectedDigest: part?.decodedDigest ?? null, storedDigest, liveDigest } });
  if (part === null || part.state !== 'stored' || part.proved !== 1 || (pack.verified_parts > 0 && prior === null)
      || part.sourceId !== packPartSourceId(pack, binding.part)) return mismatch(null, null);

  const physical = blobObjectKey(pack.project_id, part.blobKey, part.generation);
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = await readVerifiedContentBytes(env, physical, part.storedBytes, part.blobKey);
  } catch (error) {
    if (error instanceof Error && damagedObject.has(error.message)) return mismatch(null, null);
    throw error;
  }

  let decoded: Awaited<ReturnType<typeof decodePart>>;
  let after: RowKey | null;
  let through: RowKey;
  try {
    decoded = await decodePart(binding, bodyOf(bytes));
    through = readPackKey(part.lastKey);
    after = prior === null ? null : readPackKey(prior.lastKey);
  } catch {
    return mismatch(null, null);
  }
  const { decodedDigest } = decoded;
  const rows = await sourceRows(work, pack, after, { binding, through, maxRows: part.entryRows + part.totalRows });
  if (rows === null) return { kind: 'paused' };
  let liveDigest: string;
  try {
    liveDigest = await packRowsDigest(binding, rows);
  } catch (error) {
    if (invalidPackRow(error)) return mismatch(decodedDigest, null);
    throw error;
  }
  if (decodedDigest !== part.decodedDigest || liveDigest !== part.decodedDigest
      || decoded.firstKey !== part.firstKey || decoded.lastKey !== part.lastKey || decoded.decodedBytes !== part.decodedBytes
      || decoded.entryRows !== part.entryRows || decoded.totalRows !== part.totalRows) return mismatch(decodedDigest, liveDigest);
  if (!work.admitted()) return { kind: 'paused' };
  return { kind: 'progress', pack: await packParts.verifiedPart(env.db, pack, part, now) };
}
