import { SESSION_PACK_FORMAT } from '../constants.js';

type Row = Readonly<Record<string, unknown>>;
type PackManifest = {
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

function packPartSourceId(pack: PackManifest, part: number) {
  return `pack:${pack.session_id}:${pack.generation}:${pack.content_revision ?? pack.transition_revision}:${pack.pack_id}:${part}`;
}
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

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
