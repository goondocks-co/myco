import { DocumentRecordKindUnknownError } from '../../core/document-errors.js';
import { materialUnread } from './material-page.js';
import { sourceSegments } from '../../content/turn-source.js';
import { DocumentBodyUnavailable } from '../../content/session-pages.js';
import { answerBytes, headThatFits, materialRead, MATERIAL_CHANGED, MATERIAL_UNREAD } from '../../core/material-pages.js';
import { RUN_ANSWER_BYTES } from '../../core/read-window.js';
import { runRefusal, REPORT_NEXT } from '../../core/run-tool-contract.js';
import { TURN_SOURCE_PAGES, TURN_SOURCE_CURSOR_MAX_CHARS, TURN_SOURCE_MAX_BYTES, recordedTurnSource, turnSourceReads } from '../../core/turn-source.js';
import type { RunMaterial, TurnSource } from '../../core/run-tools.js';
import type { ToolInput } from '../validate.js';
import { utf8 } from '../../hash.js';

/** Sequential source traversal: at most one document page and one stored-body window per request. */
async function readTurnSource(source: TurnSource, input: ToolInput): Promise<unknown> {
  const { tool, turn, runContext, tokenId } = source;
  const start = { tool, op: 'get', turn_key: turn };
  const previous = recordedTurnSource(runContext, turn);
  const location = await source.state();
  const document = await source.open();
  if (location === null || document === null)
    return runRefusal({ what: 'raw turn', read: true, actual: `turn ${turn} has no live source`, next: REPORT_NEXT });
  const revision = location.hash;
  const expected = materialRead(runContext, tokenId)?.sources?.find(read => read.turnKey === turn);
  if (tool === 'myco_run_cards' && expected !== undefined && expected.revision !== revision)
    return { ...runRefusal({ what: 'raw turn', read: true, actual: `source revision ${revision} differs from material revision ${expected.revision}`,
      next: { tool, op: 'material', page: 1 } }), code: MATERIAL_CHANGED };
  const cursor = typeof input.cursor === 'string' ? input.cursor : undefined;
  if (cursor !== undefined && (previous?.tokenId !== tokenId || previous.revision !== revision || previous.cursor !== cursor))
    return { ...runRefusal({ what: 'raw turn', read: true, actual: `source continuation ${JSON.stringify(cursor)} is not the next unread source position of this attempt and live revision`,
      next: tool === 'myco_run_cards' && previous?.revision !== revision ? { tool, op: 'material', page: 1 } : start }), code: MATERIAL_CHANGED };
  const position = cursor?.split(':').map(Number) ?? [0, 0, 0];
  if (tool === 'myco_run_cards' && location.partial === null && (location.bytes ?? 0) <= TURN_SOURCE_MAX_BYTES)
    await source.begin(revision);
  const [pageNumber, recordNumber, offset] = position as [number, number, number];
  const held = await document.page(pageNumber, TURN_SOURCE_PAGES);
  const page = held.pages[0];
  if (page?.skippedRecords) return partialReadRefusal(source, {
    hash: revision, reason: DocumentRecordKindUnknownError.code, bytes: location.bytes ?? 0,
  });
  const record = page?.records[recordNumber];
  if (record === undefined) throw new Error('document_source_record_missing');
  const readBytes = previous?.tokenId === tokenId ? previous.bytesRead ?? 0 : 0;
  const partial = location.partial ?? ((location.bytes ?? 0) > TURN_SOURCE_MAX_BYTES || readBytes >= TURN_SOURCE_MAX_BYTES ? 'source_cap' : null);
  if (tool === 'myco_run_cards' && partial !== null) {
    for (const field of Object.keys(record.bodies ?? {})) await document.assertBody(record, field);
    return partialReadRefusal(source, { hash: location.hash, reason: partial, bytes: Math.max(location.bytes ?? 0, readBytes) });
  }
  const around = { turn_key: turn, source_revision: revision, complete: false, next_cursor: '0'.repeat(TURN_SOURCE_CURSOR_MAX_CHARS), raw: '' };
  const weigh = (raw: string) => answerBytes({ result: { ...around, raw } });
  let raw = '', atRecord = recordNumber, atOffset = offset;
  let bodyRead = false;
  while (atRecord < page.records.length) {
    const current = page.records[atRecord]!;
    const segments = sourceSegments(current);
    const totalBytes = segments.reduce((sum, part) => sum + part.bytes, 0);
    let localOffset = atOffset;
    const segment = segments.find(part => {
      if (localOffset < part.bytes) return true;
      localOffset -= part.bytes;
      return false;
    });
    if (segment === undefined) throw new Error('document_source_offset_missing');
    if ('field' in segment && bodyRead) break;
    const text = 'text' in segment
      ? new TextDecoder('utf-8', { fatal: true }).decode(utf8(segment.text).subarray(localOffset, localOffset + RUN_ANSWER_BYTES),
        { stream: localOffset + RUN_ANSWER_BYTES < segment.bytes })
      : await document.bodyWindow(current, segment.field, localOffset, RUN_ANSWER_BYTES);
    if ('field' in segment) bodyRead = true;
    const piece = headThatFits(text, RUN_ANSWER_BYTES, head => weigh(raw + head));
    if (weigh(raw + piece) > RUN_ANSWER_BYTES) break;
    if (tool === 'myco_run_cards' && readBytes + utf8(raw + piece).length > TURN_SOURCE_MAX_BYTES)
      return partialReadRefusal(source, { hash: location.hash, reason: 'source_cap', bytes: readBytes + utf8(raw + piece).length });
    raw += piece;
    atOffset += utf8(piece).length;
    if (atOffset === totalBytes) { atRecord += 1; atOffset = 0; }
    if (piece.length < text.length) break;
  }
  const next = atRecord < page.records.length ? `${pageNumber}:${atRecord}:${atOffset}`
    : held.more ? `${pageNumber + 1}:0:0` : null;
  if (!await source.credit({ revision, cursor: next, state: next === null ? 'complete' : 'reading', bytesRead: readBytes + utf8(raw).length }, previous))
    return { ...runRefusal({ what: 'raw turn', read: true, actual: 'source or its read position changed during the read', next: start }), code: MATERIAL_CHANGED };
  return { turn_key: turn, source_revision: revision, raw, complete: next === null, ...(next === null ? {} : { next_cursor: next }) };
}

/** A complete card requires every omitted source segment of its own turns. */
export function turnSourceUnread(run: RunMaterial, tool: string, required: readonly { turnKey: string; revision: string }[] = []) {
  const reads = turnSourceReads(run.runContext, run.tokenId);
  const missing = required.find(source => reads.get(source.turnKey)?.state !== 'complete' || reads.get(source.turnKey)?.revision !== source.revision);
  const turn = missing?.turnKey;
  if (turn === undefined) return null;
  const read = reads.get(turn);
  const cursor = read?.state === 'reading' && (missing === undefined || read.revision === missing.revision) ? read.cursor : null;
  return { ...runRefusal({ what: 'material-dependent operation', actual: `turn ${turn} still has unread source; coverage and a complete card require the whole turn`,
    repair: 'Continue reading this turn; cards for other turns may be written now.',
    next: { tool, op: 'get', turn_key: turn, ...(cursor === null ? {} : { cursor }) } }), code: MATERIAL_UNREAD };
}

async function partialReadRefusal(source: TurnSource, { hash, reason, bytes }: { hash: string; reason: string; bytes: number }): Promise<unknown> {
  const { tool, turn, runContext, tokenId, mayWrite: canWrite } = source;
  if (tool === 'myco_run_cards' && (reason !== 'source_cap' || materialRead(runContext, tokenId)?.sources?.some(read => read.turnKey === turn)))
    await source.partial(hash, reason);
  const gate = materialUnread(source);
  const next = gate !== null ? { tool, op: 'material', page: gate.next_page, ...(gate.revision === undefined ? {} : { revision: gate.revision }) }
    : !canWrite ? REPORT_NEXT : tool === 'myco_run_cards' ? { tool, op: 'write', revision: materialRead(runContext, tokenId)!.revision } : { tool, op: 'complete' };
  return { ...runRefusal({ what: 'full turn source', read: true,
    actual: `turn ${turn}: ${reason}; requested reading is ${bytes} UTF-8 bytes, the per-turn card read limit is ${TURN_SOURCE_MAX_BYTES}`,
    repair: !canWrite ? 'This dry run keeps its reads; report the result without writing.' : tool === 'myco_run_cards' ? 'Write its card from the material excerpt; a turn whose material is incomplete is stored as written from part of the turn.' : 'Use the card; this optional raw read does not block learning.',
    next }), code: reason === 'body_missing' ? 'source_body_unavailable' : 'turn_source_partial' };
}

export async function serveTurnSource(source: TurnSource, input: ToolInput): Promise<unknown> {
  try { return await readTurnSource(source, input); }
  catch (error) {
    if (!(error instanceof DocumentBodyUnavailable)) throw error;
    const state = await source.state();
    if (state === null) return runRefusal({ what: 'raw turn', read: true, actual: 'turn source is no longer live', next: REPORT_NEXT });
    return partialReadRefusal(source, { hash: state.hash, reason: 'body_missing', bytes: state.bytes ?? 0 });
  }
}
