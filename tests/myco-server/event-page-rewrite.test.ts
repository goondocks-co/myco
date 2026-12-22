import { expect, it } from 'bun:test';
import { compactEventPages } from '@myco-server-worker/core/event-page-rewrite.js';
import { stampRequest } from '@myco-server-worker/core/activity.js';
import { runTick } from '@myco-server-worker/core/tick.js';
import { archiveRawSources } from '@myco-server-worker/core/raw-archive.js';
import { observeTranscriptRetention } from '@myco-server-worker/ingest/retention.js';
import { EVENT_PAGE_ROWS, nextEventPage, rewriteEventPage } from '@myco-server-worker/db/storage/event-page-rewrite.js';
import { acquireRecoveryHold, releaseRecoveryHold } from '@myco-server-worker/db/recovery/holds.js';
import { captureDocumentSession } from './helpers/document-stores.js';
import { memoryBlobStore, sqliteEnv } from './helpers/fixtures.js';
import { seedRewriteEvents } from './helpers/event-page-rewrite.js';
import { tombstoneSession } from './helpers/session-deletion.js';

const DAY = 86_400_000;
const NOW = Date.now();
const OLD = NOW - 120 * DAY;
const CUTOFF = NOW - 37 * DAY;

it('reclaims fragmented event pages and returns identical rows without running any event trigger', async () => {
  const f = sqliteEnv();
  try {
    await seedRewriteEvents(f.db, 1, EVENT_PAGE_ROWS, OLD, JSON.stringify({ pad: 'x'.repeat(1_300) }));
    f.sqlite.run("UPDATE events SET payload='{}',payload_bytes=2");
    const before = f.sqlite.query('SELECT rowid,* FROM events ORDER BY rowid').all();
    const free = () => f.sqlite.query<{ freelist_count: number }, []>('PRAGMA freelist_count').get()!.freelist_count;
    const freeBefore = free();
    const triggers = f.sqlite.query<{ name: string; sql: string }, []>(
      "SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='events'").all();
    for (const { name, sql } of triggers) {
      const heading = sql.slice(0, sql.search(/\b(?:WHEN|BEGIN)\b/i));
      f.sqlite.run(`DROP TRIGGER "${name.replaceAll('"', '""')}"`);
      f.sqlite.run(`${heading} BEGIN SELECT RAISE(ABORT,'event trigger fired'); END`);
    }
    expect(await compactEventPages(f.serverEnv, NOW)).toMatchObject({ changed: EVENT_PAGE_ROWS });
    expect(f.sqlite.query('SELECT rowid,* FROM events ORDER BY rowid').all()).toEqual(before);
    expect(free()).toBeGreaterThan(freeBefore);
    expect(f.sqlite.query('PRAGMA quick_check').values()).toEqual([['ok']]);
  } finally { f.sqlite.close(); }
});

it('resumes over rowid gaps after a refused commit, preserving capture, archive and session deletion between wakes', async () => {
  const f = sqliteEnv();
  try {
    await seedRewriteEvents(f.db, 1, 1, OLD);
    const { guard } = await observeTranscriptRetention(f.db);
    const page = (await nextEventPage(f.db, CUTOFF))!;
    const hold = 'fixture-hold';
    await acquireRecoveryHold(f.db, hold, NOW);
    expect(await rewriteEventPage(f.db, page, CUTOFF, guard.assertion)).toBeNull();
    expect(await compactEventPages(f.serverEnv, NOW)).toEqual({ changed: 0, more: false });
    await releaseRecoveryHold(f.db, hold, NOW, 'complete');
    expect(await nextEventPage(f.db, CUTOFF)).toEqual(page);
    expect(await rewriteEventPage(f.db, page, CUTOFF, guard.assertion)).toBe(1);
    expect(await rewriteEventPage(f.db, page, CUTOFF, guard.assertion)).toBeNull();

    await seedRewriteEvents(f.db, 1_000_000, 2, OLD);
    await captureDocumentSession(f.db, 'proj_1', 'fresh', { blobs: memoryBlobStore() });
    expect(await compactEventPages(f.serverEnv, NOW)).toEqual({ changed: 0, more: false });
    await tombstoneSession(f.serverEnv, { projectId: 'proj_1' }, 'fresh', 'owner', NOW);
    f.sqlite.run("INSERT INTO sessions(project_id,session_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_1','bulk','token',1,1)");
    f.sqlite.run('UPDATE raw_archive_state SET phase=2 WHERE id=1');
    expect((await archiveRawSources(f.serverEnv, NOW, 30)).changed).toBeGreaterThan(0);
    const snapshot = () => f.sqlite.query('SELECT rowid,* FROM events ORDER BY rowid').all();
    const before = snapshot();
    await stampRequest(f.db, NOW);
    expect((await runTick(f.serverEnv, NOW)).jobs).toContainEqual({
      name: 'event-page-rewrite', changed: 2, more: false, failed: null,
    });
    expect(snapshot()).toEqual(before);

    await seedRewriteEvents(f.db, 2_000_000, 1, OLD);
    f.sqlite.run("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('retention.transcripts','0',1,'owner')");
    expect(await compactEventPages(f.serverEnv, NOW)).toEqual({ changed: 0, more: false });
    f.sqlite.run("UPDATE deployment_settings SET value='unreadable' WHERE leaf='retention.transcripts'");
    expect(await compactEventPages(f.serverEnv, NOW)).toEqual({ changed: 0, more: false });
  } finally { f.sqlite.close(); }
});
