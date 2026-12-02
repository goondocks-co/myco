import { DOCUMENT_CHUNK_BYTES, SESSION_PACK_FORMAT } from '../constants.js';
import { sha256Hex, sha256HexOf, utf8 } from '../hash.js';
import { binaryOrder } from '../read/scope.js';

export const SESSION_PACK_PART_BYTES = DOCUMENT_CHUNK_BYTES;
const HEADER_TAG = 'myco-session-pack';

export interface SessionPackIdentity {
  project: string;
  session: string;
  generation: number;
  revision: number;
  pack: string;
}

export interface SessionPackBinding extends SessionPackIdentity {
  part: number;
}

export type SessionPackRow =
  | readonly ['t', owner: string, files: number, named: number]
  | readonly ['e', owner: string, kind: string, name: string, n: number, failed: number, at: number, text: string | null];

interface RowCounts {
  entryRows: number;
  totalRows: number;
}

interface DecodedPartDirectory extends RowCounts {
  decodedBytes: number;
  decodedDigest: string;
  firstKey: string;
  lastKey: string;
}

export interface SessionPackPartDirectory extends DecodedPartDirectory {
  part: number;
  blobKey: string;
  storedBytes: number;
}

interface EncodedPart extends SessionPackPartDirectory {
  bytes: Uint8Array<ArrayBuffer>;
}

/** A source row cannot be encoded in the pack format. */
export function invalidPackRow(error: unknown): error is Error {
  return error instanceof Error && (error.message === 'session_pack_unsafe_integer' || error.message === 'session_pack_invalid_row');
}

function requireSafeIntegers(...values: readonly unknown[]): void {
  if (!values.every(Number.isSafeInteger)) throw new Error('session_pack_unsafe_integer');
}

function headerLine({ project, session, generation, revision, pack, part }: SessionPackBinding): string {
  requireSafeIntegers(generation, revision, part);
  if (part < 0) throw new Error('session_pack_invalid_part');
  return JSON.stringify([HEADER_TAG, SESSION_PACK_FORMAT, { project, session, generation, revision, pack, part }]);
}

function validateRow(value: unknown): asserts value is SessionPackRow {
  if (Array.isArray(value) && typeof value[1] === 'string') {
    if (value[0] === 't' && value.length === 4) {
      requireSafeIntegers(value[2], value[3]);
      return;
    }
    if (value[0] === 'e' && value.length === 8 && typeof value[2] === 'string' && typeof value[3] === 'string'
      && (value[7] === null || typeof value[7] === 'string')) {
      requireSafeIntegers(value[4], value[5], value[6]);
      return;
    }
  }
  throw new Error('session_pack_invalid_row');
}

export function comparePackRows(left: SessionPackRow, right: SessionPackRow): number {
  const owners = left[1] === right[1] ? 0 : binaryOrder(left[1], right[1]);
  if (owners !== 0) return owners;
  if (left[0] === 't') return right[0] === 't' ? 0 : -1;
  if (right[0] === 't') return 1;
  return binaryOrder(left[2], right[2]) || binaryOrder(left[3], right[3]);
}

function requireRowOrder(rows: readonly SessionPackRow[]): void {
  for (let index = 1; index < rows.length; index++) {
    if (comparePackRows(rows[index - 1]!, rows[index]!) >= 0) throw new Error('session_pack_row_order');
  }
}

/** A key is the row's primary-key suffix, serialized as a JSON array. */
export function packRowKey(row: SessionPackRow): string {
  return JSON.stringify(row[0] === 't' ? [row[1]] : [row[1], row[2], row[3]]);
}

async function describePart(rows: readonly SessionPackRow[], bytes: Uint8Array<ArrayBuffer>): Promise<DecodedPartDirectory> {
  const totalRows = rows.filter(row => row[0] === 't').length;
  return {
    decodedBytes: bytes.byteLength,
    decodedDigest: await sha256HexOf(bytes),
    entryRows: rows.length - totalRows,
    totalRows,
    firstKey: packRowKey(rows[0]!),
    lastKey: packRowKey(rows[rows.length - 1]!),
  };
}

/** Size of the canonical header and row lines, including their line endings. */
export const packHeaderBytes = (binding: SessionPackBinding): number => utf8(headerLine(binding)).byteLength + 1;
export const packRowBytes = (row: SessionPackRow): number => utf8(JSON.stringify(row)).byteLength + 1;

/** Identifies the canonical uncompressed bytes without invoking a compressor. */
export function packRowsDigest(binding: SessionPackBinding, rows: readonly SessionPackRow[]): Promise<string> {
  for (const row of rows) validateRow(row);
  requireRowOrder(rows);
  return sha256Hex([headerLine(binding), ...rows.map(row => JSON.stringify(row)), ''].join('\n'));
}

/** Encodes the first part. The row counts and last key identify the prefix consumed. */
export async function encodePart(
  binding: SessionPackBinding, rows: readonly SessionPackRow[], byteCap = SESSION_PACK_PART_BYTES,
): Promise<EncodedPart | null> {
  if (!Number.isSafeInteger(byteCap) || byteCap < 1) throw new Error('session_pack_invalid_part_cap');
  const ordered = [...rows];
  for (const row of ordered) validateRow(row);
  ordered.sort(comparePackRows);
  requireRowOrder(ordered);
  let decodedBytes = packHeaderBytes(binding);
  if (ordered.length === 0) return null;

  const lines = [headerLine(binding)];
  let end = 0;
  for (; end < ordered.length; end++) {
    const line = JSON.stringify(ordered[end]);
    const size = utf8(line).byteLength + 1;
    if (end > 0 && decodedBytes + size > byteCap) break;
    lines.push(line);
    decodedBytes += size;
  }
  const decoded = utf8(`${lines.join('\n')}\n`);
  const gzip = new Blob([decoded]).stream().pipeThrough(new CompressionStream('gzip'));
  const bytes = new Uint8Array(await new Response(gzip).arrayBuffer());
  return {
    ...await describePart(ordered.slice(0, end), decoded),
    part: binding.part,
    blobKey: await sha256HexOf(bytes),
    storedBytes: bytes.byteLength,
    bytes,
  };
}

/** Decodes one stored part under its expected identity and returns the digest of the original decoded bytes. */
export async function decodePart(
  expected: SessionPackBinding, body: ReadableStream<Uint8Array>,
): Promise<DecodedPartDirectory & { rows: SessionPackRow[] }> {
  const decodedStream = (body as ReadableStream<BufferSource>).pipeThrough(new DecompressionStream('gzip'));
  const decoded = new Uint8Array(await new Response(decodedStream).arrayBuffer());
  const lines = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(decoded).split('\n');
  if (lines.shift() !== headerLine(expected)) throw new Error('session_pack_header_mismatch');
  if (lines.pop() !== '' || lines.length === 0) throw new Error('session_pack_invalid_part');
  const rows = lines.map(line => {
    const row: unknown = JSON.parse(line);
    validateRow(row);
    if (JSON.stringify(row) !== line) throw new Error('session_pack_invalid_row');
    return row;
  });
  requireRowOrder(rows);
  return { ...await describePart(rows, decoded), rows };
}

/** Hashes the manifest directory in part-number order. */
export function manifestDigest(
  identity: SessionPackIdentity, counts: RowCounts, parts: readonly SessionPackPartDirectory[],
): Promise<string> {
  return sha256Hex(manifestText(identity, counts, parts));
}

export function manifestText(
  identity: SessionPackIdentity, counts: RowCounts, parts: readonly SessionPackPartDirectory[],
): string {
  const { project, session, generation, revision, pack } = identity;
  requireSafeIntegers(generation, revision, counts.entryRows, counts.totalRows);
  const directory = [...parts].sort((left, right) => left.part - right.part).map(part => {
    requireSafeIntegers(part.part, part.storedBytes, part.decodedBytes, part.entryRows, part.totalRows);
    return [
      part.part, part.blobKey, part.storedBytes, part.decodedBytes, part.decodedDigest,
      part.entryRows, part.totalRows, part.firstKey, part.lastKey,
    ];
  });
  return JSON.stringify([
    SESSION_PACK_FORMAT, project, session, generation, revision, pack, counts.entryRows, counts.totalRows, directory,
  ]);
}
