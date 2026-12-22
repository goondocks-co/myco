import { retiredRecordsPending, retireRecordsPage } from '../db/storage/retired-records.js';
import { emit } from '../telemetry.js';
import type { ServerEnv } from './adapters.js';
import { remainingContentBudget } from './content-budget.js';
import { releaseBlobs } from './object-release.js';

const PAGES_PER_PASS = 8;
/** What one page and the release of its objects may take from the wake's shared allowance. */
const PAGE_STATEMENTS = 20;
/** A pass with more to retire is followed this long after, so the backlog stays a small share of the database's work. */
export const RETIRED_RECORDS_CONTINUE_MS = 30_000;

/** Retires records of storage forms nothing writes any more, a bounded number of pages at a time. */
export async function retireRecords({ db }: ServerEnv, now: number): Promise<{ changed: number; more: boolean; continueAfterMs?: number }> {
  if (!await retiredRecordsPending(db)) return { changed: 0, more: false };
  const total = { pieces: 0, repeats: 0, views: 0, released: 0 };
  for (let page = 0; page < PAGES_PER_PASS; page++) {
    const left = remainingContentBudget(db);
    if (left.statements <= PAGE_STATEMENTS || left.wallMs <= 0) break;
    const retired = await retireRecordsPage(db, now);
    if (retired === null) break;
    total.pieces += retired.pieces;
    total.repeats += retired.repeats;
    total.views += retired.views;
    total.released += (await releaseBlobs(db, retired.released, now)).released;
  }
  const more = await retiredRecordsPending(db);
  emit({ kind: 'retired_records', ...total, more });
  return { changed: total.pieces + total.repeats + total.views, more, ...(more ? { continueAfterMs: RETIRED_RECORDS_CONTINUE_MS } : {}) };
}

type Row = Record<string, unknown>;
const identity = (...parts: unknown[]) => JSON.stringify(parts);

/** Gives an artifact's rows the form this server writes: the same change `retireRecords` makes to stored rows. The receipts an older artifact names may be gone, so its proofs of them are not asked for. */
export function currentRecords(byTable: Map<string, Row[]>): void {
  const proofs = byTable.get('registered_content_proofs') ?? [];
  const events = new Map(proofs.filter(proof => proof.source_kind === 'transcript')
    .map(proof => [identity(proof.project_id, proof.source_id, proof.key), proof.event_id]));
  const returned: Row[] = [];
  const retired = new Set<string>();
  const kept = (byTable.get('raw_archive_refs') ?? []).filter(ref => {
    if (ref.source_kind !== 'transcript') return true;
    if (ref.disposition === 'archived') {
      const event = events.get(identity(ref.project_id, ref.source_id, ref.archive_key));
      if (event === undefined || typeof ref.transcript_id !== 'string' || typeof ref.base_offset !== 'number') return true;
      returned.push({ project_id: ref.project_id, transcript_id: ref.transcript_id, base_offset: ref.base_offset, length: ref.length,
        blob_key: ref.archive_key, event_id: event, created_at: ref.created_at, received_at: ref.received_at, token_id: ref.token_id });
    }
    retired.add(identity(ref.project_id, ref.source_id));
    return false;
  });
  if (byTable.has('raw_archive_refs')) byTable.set('raw_archive_refs', kept);
  if (returned.length > 0) {
    const place = (row: Row) => identity(row.project_id, row.transcript_id, row.base_offset);
    const places = new Set(returned.map(place));
    byTable.set('transcript_segments', [...(byTable.get('transcript_segments') ?? []).filter(row => !places.has(place(row))), ...returned]);
  }
  if (proofs.length > 0) byTable.set('registered_content_proofs', proofs.filter(({ project_id, source_kind, source_id }) => source_kind !== 'view'
    && !(source_kind === 'transcript' && retired.has(identity(project_id, source_id)))
    && !(source_kind === 'receipt' && String(source_id).startsWith('transcript:') && retired.has(identity(project_id, String(source_id).slice('transcript:'.length))))));
}
