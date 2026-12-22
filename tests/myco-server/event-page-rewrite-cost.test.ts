import { expect, it } from 'bun:test';
import { observeTranscriptRetention } from '@myco-server-worker/ingest/retention.js';
import { EVENT_PAGE_ROWS, nextEventPage, rewriteEventPage } from '@myco-server-worker/db/storage/event-page-rewrite.js';
import { withDocumentStores } from './helpers/document-stores.js';
import { seedRewriteEvents } from './helpers/event-page-rewrite.js';
import { measuredStore } from './helpers/read-budget.js';

const CUTOFF = 2;

it('rewrites a bounded page for the same cost at two event table sizes on D1', async () => {
  await withDocumentStores(async (db, target) => {
    if (target !== 'D1') return;
    const measured = measuredStore(db as unknown as Parameters<typeof measuredStore>[0]);
    const { guard } = await observeTranscriptRetention(db);
    const pass = async () => {
      measured.reset();
      const page = (await nextEventPage(measured.db, CUTOFF))!;
      expect(await rewriteEventPage(measured.db, page, CUTOFF, guard.assertion)).toBe(EVENT_PAGE_ROWS);
      return { reads: measured.reads(), writes: measured.writes() };
    };
    await seedRewriteEvents(db, 1, EVENT_PAGE_ROWS + 1, 1);
    const page = (await nextEventPage(db, CUTOFF))!;
    await db.prepare(`CREATE TRIGGER refuse_page_return BEFORE UPDATE OF rowid ON events
      WHEN OLD.rowid<0 BEGIN SELECT RAISE(ABORT,'fixture refused return'); END`).run();
    await expect(rewriteEventPage(db, page, CUTOFF, guard.assertion)).rejects.toThrow('fixture refused return');
    expect(await db.prepare('SELECT COUNT(*) n FROM events WHERE rowid<=0').first()).toEqual({ n: 0 });
    expect(await nextEventPage(db, CUTOFF)).toEqual(page);
    await db.prepare('DROP TRIGGER refuse_page_return').run();

    const small = await pass();
    await seedRewriteEvents(db, EVENT_PAGE_ROWS + 2, 10 * EVENT_PAGE_ROWS, 1);
    expect(await pass()).toEqual(small);
    expect(small.writes).toBeGreaterThan(0);
  });
}, 30_000);
