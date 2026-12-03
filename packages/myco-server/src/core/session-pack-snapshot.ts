import { SESSION_PACK_FORMAT } from '../constants.js';
import { sha256Hex } from '../hash.js';
import type { RelationalStore } from './adapters.js';
import { markSnapshotPackMismatch } from '../db/sessions/session-pack-retirement.js';
import { classify, emit } from '../telemetry.js';

type Row = Readonly<Record<string, unknown>>;
export type PackManifest = {
  project_id: string;
  session_id: string;
  pack_id: string;
  generation: number;
  transition_revision: number;
  content_revision: number | null;
  format_version: number;
  parts: number;
  entry_rows: number;
  total_rows: number;
  stored_bytes: number;
  decoded_bytes: number;
  created_at: number;
  produced_at: number | null;
  manifest_digest: string;
};

type Part = {
  entryRows: number;
  totalRows: number;
  part: number;
  blobKey: string;
  storedBytes: number;
  decodedBytes: number;
  decodedDigest: string;
  firstKey: string;
  lastKey: string;
  sourceId: string;
  lastOwner: string;
};

export type PortablePack = { pack: PackManifest; parts: Array<Part & { verifiedAt: number }> };

function packPartSourceId(pack: PackManifest, part: number) {
  return `pack:${pack.session_id}:${pack.generation}:${pack.content_revision ?? pack.transition_revision}:${pack.pack_id}:${part}`;
}

const key = (...fields: unknown[]) => JSON.stringify(fields);
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const carriesVerifiedPack = (row: Row) => row.state === 'verified' && row.stale === 0;
export const isSessionPackProof = (row: Row) => row.source_kind === 'session-pack';

export class PackSnapshotError extends Error {
  constructor(readonly check: string, detail: string) { super(`session pack snapshot ${detail}`); }
}

function directoryPart(row: Row, pack: PackManifest): Part {
  const { part_no, blob_key, stored_bytes, decoded_bytes, decoded_digest, entry_rows, total_rows,
    first_key, last_key, source_id, last_owner } = row;
  if (!count(part_no) || row.state !== 'stored' || row.session_id !== pack.session_id
    || !digest(blob_key) || !digest(decoded_digest) || !count(stored_bytes) || !count(decoded_bytes)
    || !count(entry_rows) || !count(total_rows) || typeof first_key !== 'string' || typeof last_key !== 'string'
    || typeof last_owner !== 'string' || source_id !== packPartSourceId(pack, part_no)) {
    throw new PackSnapshotError('part', 'has an invalid stored part');
  }
  return { part: part_no, blobKey: blob_key, storedBytes: stored_bytes, decodedBytes: decoded_bytes,
    decodedDigest: decoded_digest, entryRows: entry_rows, totalRows: total_rows, firstKey: first_key,
    lastKey: last_key, sourceId: source_id, lastOwner: last_owner };
}

/** Reads the sealed directory with the immutable binding in the original part headers. */
export function packSnapshotManifest(row: Row, partRows: readonly Row[]) {
  const { project_id, session_id, pack_id, generation, transition_revision, content_revision = null, format_version,
    parts: expectedParts, entry_rows, total_rows, stored_bytes, decoded_bytes, manifest_digest, created_at, produced_at } = row;
  if (typeof project_id !== 'string' || typeof session_id !== 'string' || typeof pack_id !== 'string'
    || !count(generation) || !count(transition_revision) || (content_revision !== null && !count(content_revision))
    || format_version !== SESSION_PACK_FORMAT || !digest(manifest_digest)
    || !count(expectedParts) || !count(entry_rows) || !count(total_rows) || !count(stored_bytes) || !count(decoded_bytes)
    || !count(created_at) || (produced_at !== null && !count(produced_at))) {
    throw new PackSnapshotError('manifest', 'has an invalid manifest');
  }
  const pack: PackManifest = { project_id, session_id, pack_id, generation, transition_revision, content_revision, format_version,
    parts: expectedParts, entry_rows, total_rows, stored_bytes, decoded_bytes, manifest_digest, created_at, produced_at };
  const parts = partRows.map(part => directoryPart(part, pack)).sort((left, right) => left.part - right.part);
  if (parts.length !== expectedParts || parts.some((part, index) => part.part !== index)
    || parts.reduce((sum, part) => sum + part.entryRows, 0) !== entry_rows
    || parts.reduce((sum, part) => sum + part.totalRows, 0) !== total_rows
    || parts.reduce((sum, part) => sum + part.storedBytes, 0) !== stored_bytes
    || parts.reduce((sum, part) => sum + part.decodedBytes, 0) !== decoded_bytes) {
    throw new PackSnapshotError('directory', 'has an incomplete or inconsistent manifest directory');
  }
  const directory = parts.map(part => [
    part.part, part.blobKey, part.storedBytes, part.decodedBytes, part.decodedDigest,
    part.entryRows, part.totalRows, part.firstKey, part.lastKey,
  ]);
  const text = JSON.stringify([
    SESSION_PACK_FORMAT, project_id, session_id, generation, content_revision ?? transition_revision,
    pack_id, entry_rows, total_rows, directory,
  ]);
  return { pack, parts, text, digest: manifest_digest };
}

/** Indexes the artifact so each pack can be checked as its restore unit is reached. */
export function snapshotPackReader(snapshot: ReadonlyMap<string, readonly Row[]>) {
  const byPack = new Map<string, Row[]>();
  for (const row of snapshot.get('session_pack_parts') ?? []) {
    const id = key(row.project_id, row.pack_id);
    const parts = byPack.get(id) ?? [];
    parts.push(row);
    byPack.set(id, parts);
  }
  const proofs = new Map<string, Row[]>();
  for (const row of (snapshot.get('registered_content_proofs') ?? []).filter(isSessionPackProof)) {
    const id = key(row.project_id, row.source_id);
    const held = proofs.get(id) ?? [];
    held.push(row);
    proofs.set(id, held);
  }
  const registrations = new Map((snapshot.get('blobs') ?? []).map(row => [key(row.project_id, row.key), row]));
  return async (row: Row): Promise<{ portable: PortablePack } | { skipped: string; check?: string }> => {
    if (row.format_version !== SESSION_PACK_FORMAT) return { skipped: 'session pack format is unsupported' };
    if (!carriesVerifiedPack(row)) return { skipped: 'only verified, non-stale packs are restored' };
    try {
      const { pack, parts, text, digest } = packSnapshotManifest(row, byPack.get(key(row.project_id, row.pack_id)) ?? []);
      if (await sha256Hex(text) !== digest) throw new PackSnapshotError('manifest_digest', 'has an inconsistent manifest digest');
      const directory = parts.map(part => {
        const held = proofs.get(key(pack.project_id, part.sourceId));
        const proof = held?.[0];
        const blob = registrations.get(key(pack.project_id, part.blobKey));
        if (held?.length !== 1 || proof === undefined || proof.session_id !== pack.session_id || proof.key !== part.blobKey
          || proof.digest !== part.blobKey || proof.size !== part.storedBytes || proof.durable !== 1
          || proof.event_id !== part.sourceId || proof.envelope_hash !== part.sourceId || !count(proof.verified_at)
          || (proof.generation !== null && typeof proof.generation !== 'string')
          || blob === undefined || blob.generation !== proof.generation || blob.size !== proof.size) {
          throw new PackSnapshotError('registered_proof', 'has a stored part without its exact registered proof');
        }
        return { ...part, verifiedAt: proof.verified_at };
      });
      return { portable: { pack, parts: directory } };
    } catch (error) {
      if (error instanceof PackSnapshotError) return { skipped: error.message, check: error.check };
      throw error;
    }
  };
}

/** Carries current pack rows and their holders, leaving inconsistent verified copies for retirement. */
export async function portableSnapshotPacks(db: RelationalStore, snapshot: ReadonlyMap<string, readonly Row[]>, now: number) {
  const packs = snapshot.get('session_packs') ?? [];
  const packParts = snapshot.get('session_pack_parts') ?? [];
  const packProofs = snapshot.get('registered_content_proofs') ?? [];
  if (packs.length === 0 && packParts.length === 0 && !packProofs.some(isSessionPackProof)) return snapshot;
  const read = snapshotPackReader(snapshot);
  const kept: Row[] = [];
  for (const pack of packs) {
    if (pack.format_version !== SESSION_PACK_FORMAT) continue;
    const validation = carriesVerifiedPack(pack) ? await read(pack) : null;
    const check = validation !== null && 'skipped' in validation ? validation.check : undefined;
    if (check === undefined) {
      kept.push(pack);
      continue;
    }
    const observation = pack as unknown as PackManifest & { verified_parts: number; updated_at: number };
    const identity = { project: observation.project_id, session: observation.session_id, pack: observation.pack_id };
    emit({ kind: 'session_pack_backup_skipped', ...identity, check });
    try { await markSnapshotPackMismatch(db, { ...observation, content_revision: observation.content_revision ?? null }, now); }
    catch (error) { emit({ kind: 'session_pack_backup_repair_failed', ...identity, error_class: classify(error) }); }
  }
  const owners = new Set(kept.map(pack => key(pack.project_id, pack.pack_id, pack.session_id)));
  const parts = packParts.filter(row => owners.has(key(row.project_id, row.pack_id, row.session_id)));
  const holders = new Set(parts.map(part => key(part.project_id, part.session_id, part.source_id, part.blob_key)));
  return new Map(snapshot).set('session_packs', kept).set('session_pack_parts', parts)
    .set('registered_content_proofs', packProofs.filter(proof => !isSessionPackProof(proof)
      || holders.has(key(proof.project_id, proof.session_id, proof.source_id, proof.key))));
}
