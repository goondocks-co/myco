/** Revision of tool observations retained by a document record. */
export const TOOL_EVIDENCE_VERSION = 1;
/**
 * The session document format.
 *
 * A document is a set of immutable chunks. A page chunk is one gzip stream of NDJSON: page headers
 * (`{k:"page",owner,page}`) each followed by that page's records, and, in the session's last page chunk only, the
 * publisher's continuation (`{k:"state"}` per transcript, one `{k:"owners"}` and one `{k:"plans"}`). A page holds records of one owner,
 * a turn key or `''` for the session, at most `DOCUMENT_PAGE_BYTES` encoded, and never spans chunks. A body chunk
 * holds one body, uncompressed, for a record that would not fit an empty page.
 */
import type { HandedWorkEvidence } from '@goondocks/myco-shared/activity/handed-work';
import { DocumentFailure, DocumentRecordKindUnknownError } from '../core/document-errors.js';
import { vocabulary, type UnknownWord } from '@goondocks/myco-shared/member-protocol';
import { utf8, utf8Preview } from '../hash.js';
import type { Through } from '../read/turn-lead.js';
import type { MycoActivity } from '@goondocks/myco-shared/myco-activity';

const DOCUMENT_FORMAT = 1;
/** Encoded bytes one page holds, its header included. */
export const DOCUMENT_PAGE_BYTES = 262_144;
/** Bytes a record keeps of a body that moved to a body chunk, and of a tool's output. */
export const DOCUMENT_PREVIEW_BYTES = 4_096;

export const PAGE_ENCODING = 'gzip-ndjson';
export const BODY_ENCODING = 'identity';

const recordKinds = { 1: vocabulary('prompt', 'reply', 'tool', 'plan') };
export type RecordKind = typeof recordKinds[typeof DOCUMENT_FORMAT]['values'][number];
export type ToolCallRole = 'script' | 'script-child' | 'direct';

/** Where a body that left its record is held: a body chunk of the record's own generation. */
export interface BodyRef { chunk: number; bytes: number; digest: string }

/** One record. Fields are the material columns; `src` is `[transcript, offset, end]`, `ev` a member event id. */
export interface DocRecord {
  k: RecordKind;
  id: string;
  prompt_id: string | null;
  created_at: number;
  src?: readonly [string, number, number];
  ev?: string;
  tool_role?: ToolCallRole;
  /** The tool that brought a prompt's message into the session. */
  through?: Through;
  /** Publication evidence consumed before the record is placed on a page. */
  captured_myco_activity?: MycoActivity;
  /** What the call proves of work handed over, taken while its answer is whole and kept apart from the record. */
  captured_handed_work?: HandedWorkEvidence[];
  /** This canonical call has contributed to its turn's activity count. */
  myco_activity_counted?: true;
  bodies?: Record<string, BodyRef>;
  [field: string]: unknown;
}

export type UnknownRecord = UnknownWord & { owner: string; page: number; position: number };
export type StoredRecord = DocRecord | UnknownRecord;
export interface Page<R extends StoredRecord = DocRecord> { owner: string; page: number; records: R[] }

export interface DecodedChunk<R extends StoredRecord = DocRecord> {
  pages: Page<R>[];
  /** The parser continuation of each transcript, by transcript id. */
  states: Map<string, Record<string, unknown>>;
  /** The session's harness key owners, as `[key, {thread, record}]`. */
  owners: [string, { thread: string; record: string }][] | null;
  /** The canonical plan keys the document holds an appearance of. */
  plans?: string[];
}

/** The body field of each record kind, the one field that may leave its record. */
const BODY_FIELDS: Readonly<Record<RecordKind, readonly string[]>> = {
  prompt: ['text'],
  reply: ['text'],
  tool: ['input'],
  plan: ['content'],
};

const lineBytes = (value: unknown): number => utf8(JSON.stringify(value)).byteLength + 1;
export const recordBytes = lineBytes;
export const pageHeaderBytes = (owner: string, page: number): number => lineBytes({ k: 'page', owner, page });
export const pageBytes = (page: Page): number =>
  pageHeaderBytes(page.owner, page.page) + page.records.reduce((sum, record) => sum + recordBytes(record), 0);

/** A record's own bytes leave room on an empty page for its header at the largest page number a session reaches. */
const RECORD_ROOM = DOCUMENT_PAGE_BYTES - pageHeaderBytes('x'.repeat(256), Number.MAX_SAFE_INTEGER);

/** A body that must move out of its record: its field and complete text. */
interface ExtractedBody { field: string; text: string }

/**
 * The record as a page holds it. While the whole encoded record exceeds an empty page, its largest inline body moves
 * out, leaving a bounded preview; `place` names the body chunk that will hold each moved body.
 */
export function fitRecord(record: DocRecord, place: (body: ExtractedBody) => BodyRef): DocRecord {
  let fitted = record;
  while (recordBytes(fitted) > RECORD_ROOM) {
    const field = BODY_FIELDS[fitted.k]
      .filter((name) => typeof fitted[name] === 'string' && fitted.bodies?.[name] === undefined)
      .sort((a, b) => utf8(String(fitted[b])).byteLength - utf8(String(fitted[a])).byteLength)[0];
    if (field === undefined) throw new DocumentFailure('document_record_too_large');
    const text = String(fitted[field]);
    fitted = {
      ...fitted,
      [field]: utf8Preview(text, DOCUMENT_PREVIEW_BYTES).preview,
      bodies: { ...fitted.bodies, [field]: place({ field, text }) },
    };
  }
  return fitted;
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** A page chunk's stored bytes. */
export async function encodePageChunk(chunk: DecodedChunk): Promise<Uint8Array> {
  const lines: string[] = [JSON.stringify({ k: 'chunk', format: DOCUMENT_FORMAT })];
  for (const page of chunk.pages) {
    lines.push(JSON.stringify({ k: 'page', owner: page.owner, page: page.page }));
    for (const record of page.records) lines.push(JSON.stringify(record));
  }
  for (const [t, c] of chunk.states) lines.push(JSON.stringify({ k: 'state', t, c }));
  if (chunk.owners !== null) lines.push(JSON.stringify({ k: 'owners', owners: chunk.owners }));
  if (chunk.plans !== undefined) lines.push(JSON.stringify({ k: 'plans', keys: chunk.plans }));
  const text = utf8(`${lines.join('\n')}\n`);
  return collect(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip')));
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function bodyRef(value: unknown): value is BodyRef {
  return object(value) && typeof value.chunk === 'number' && typeof value.bytes === 'number' && typeof value.digest === 'string';
}

function ownerEntry(value: unknown): value is NonNullable<DecodedChunk['owners']>[number] {
  return Array.isArray(value) && value.length === 2 && typeof value[0] === 'string'
    && object(value[1]) && typeof value[1].thread === 'string' && typeof value[1].record === 'string';
}

/** Publication consumes captured activity before placing a record on a page. */
function isDocRecord(value: Record<string, unknown>, kind: RecordKind): value is DocRecord {
  const src = value.src;
  return value.k === kind && typeof value.id === 'string' && (value.prompt_id === null || typeof value.prompt_id === 'string')
    && typeof value.created_at === 'number' && (value.ev === undefined || typeof value.ev === 'string')
    && (src === undefined || (Array.isArray(src) && src.length === 3 && typeof src[0] === 'string'
      && typeof src[1] === 'number' && typeof src[2] === 'number'))
    && (value.tool_role === undefined || value.tool_role === 'script' || value.tool_role === 'script-child' || value.tool_role === 'direct')
    && value.captured_myco_activity === undefined && value.captured_handed_work === undefined && (value.myco_activity_counted === undefined || value.myco_activity_counted === true)
    && (value.bodies === undefined || (object(value.bodies) && Object.values(value.bodies).every(bodyRef)));
}

function decodeRecord(value: Record<string, unknown>, format: typeof DOCUMENT_FORMAT, page: Page<StoredRecord>): StoredRecord {
  if (typeof value.k !== 'string') throw new DocumentFailure('document_record_invalid');
  const k = recordKinds[format].decode(value.k);
  if (typeof k !== 'string') return { ...k, owner: page.owner, page: page.page, position: page.records.length };
  if (!isDocRecord(value, k)) throw new DocumentFailure('document_record_invalid');
  return value;
}

function firstUnknown(page: Page<StoredRecord>): UnknownRecord | undefined {
  for (const record of page.records) if (!('k' in record)) return record;
  return undefined;
}

export function knownPage(page: Page<StoredRecord>): page is Page {
  return firstUnknown(page) === undefined;
}

function requireKnownPages(pages: Page<StoredRecord>[]): asserts pages is Page[] {
  for (const page of pages) {
    const skipped = firstUnknown(page);
    if (skipped) throw new DocumentRecordKindUnknownError(skipped.text);
  }
}

/** A rewrite or positional projection must account for every stored record. */
export function requireKnownChunk(chunk: DecodedChunk<StoredRecord>): DecodedChunk {
  requireKnownPages(chunk.pages);
  return { ...chunk, pages: chunk.pages };
}

/** A page chunk read back from its stored bytes. */
export async function decodePageChunk(body: ReadableStream<Uint8Array>, read: 'all' | 'metadata' = 'all'): Promise<DecodedChunk<StoredRecord>> {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await collect((body as ReadableStream<BufferSource>).pipeThrough(new DecompressionStream('gzip'))));
  const chunk: DecodedChunk<StoredRecord> = { pages: [], states: new Map(), owners: null };
  let open: Page<StoredRecord> | null = null;
  let format: typeof DOCUMENT_FORMAT | undefined;
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const value: unknown = JSON.parse(line);
    if (!object(value)) throw new DocumentFailure('document_record_invalid');
    if (value.k === 'chunk') {
      if (format !== undefined || value.format !== DOCUMENT_FORMAT) throw new DocumentFailure('document_format_unknown');
      format = value.format;
    } else if (format === undefined) throw new DocumentFailure('document_format_unknown');
    else if (value.k === 'page') {
      if (typeof value.owner !== 'string' || typeof value.page !== 'number') throw new DocumentFailure('document_page_invalid');
      open = { owner: value.owner, page: value.page, records: [] };
      if (read === 'all') chunk.pages.push(open);
    } else if (value.k === 'state') {
      if (typeof value.t !== 'string' || !object(value.c)) throw new DocumentFailure('document_state_invalid');
      chunk.states.set(value.t, value.c);
    } else if (value.k === 'owners') {
      if (!Array.isArray(value.owners) || !value.owners.every(ownerEntry)) throw new DocumentFailure('document_owners_invalid');
      chunk.owners = value.owners;
    } else if (value.k === 'plans') {
      if (!Array.isArray(value.keys) || !value.keys.every(key => typeof key === 'string')) throw new DocumentFailure('document_plans_invalid');
      chunk.plans = value.keys;
    } else {
      if (open === null) throw new DocumentFailure('document_record_without_page');
      if (read === 'all') open.records.push(decodeRecord(value, format, open));
    }
  }
  if (format === undefined) throw new DocumentFailure('document_format_unknown');
  return chunk;
}
