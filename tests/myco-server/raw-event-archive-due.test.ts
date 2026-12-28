import { describe, expect, it, spyOn } from 'bun:test';

import { archiveRawSources } from '@myco-server-worker/core/raw-archive.js';

import { ARCHIVE_BUNDLE_ENTRIES } from '@myco-server-worker/core/archive-bundle.js';
import { eventContent } from '@myco-server-worker/core/event-content.js';

import { CONTENT_WALL_MS } from '@myco-server-worker/core/content-budget.js';

import { BACKLOG_CHAINED_WAKE_MS, runTick, tickPacer, WAKE_INTERVALS } from '@myco-server-worker/core/tick.js';

import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';

import { memoryBlobStore, recordingLimiter, sqliteEnv } from './helpers/fixtures.js';
import { tombstoneSession } from '@myco-server-worker/core/tombstones.js';
import { drainSessionDeletions } from './helpers/session-deletion.js';
import { captureDocumentSession, withDocumentStores } from './helpers/document-stores.js';

const NOW = Date.now();
const OLD = NOW - 120 * 86_400_000;
const PROJECT = 'proj_1';

function sessionOf(f: ReturnType<typeof sqliteEnv>, id: string) {
  f.sqlite.query(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES(?,?,'m','token',1,1)`).run(PROJECT, id);
}
function eventOf(f: ReturnType<typeof sqliteEnv>, id: string, session: string, received: number, created = 1) {
  f.sqlite.query(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at,payload_bytes,raw_revision)
    VALUES(?,?,?,'token','notification','cli',?,?,?,?,7,1)`).run(PROJECT, id, session, `{"body":"${id}"}`, id.padEnd(64, '0'), created, received);
}
const format = (f: ReturnType<typeof sqliteEnv>, id: string) => (f.sqlite.query('SELECT payload_format AS format FROM events WHERE event_id=?').get(id) as { format: string }).format;

describe('hot event archive due work', () => {
  it('publishes capture first and drains several archive pages in chained wakes under continuing capture', async () => {
    await withDocumentStores(async (db, adapter) => {
      const blobs = memoryBlobStore();
      await captureDocumentSession(db, 'project', 'fresh', { blobs });
      const count = ARCHIVE_BUNDLE_ENTRIES + 3;
      await db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?1)
        INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at,payload_bytes,raw_revision)
        SELECT 'project','due-'||i,CASE WHEN i<=3 THEN 'old-'||i ELSE 'dense' END,'token','notification','cli','{}',printf('%064d',i),i,?2,2,1 FROM n`).bind(count, OLD).run();
      const env = { ...serverEnvFromBindings({ MYCO_DB: db, BUCKET: blobs, SOURCE_LIMIT: recordingLimiter(), TOKEN_LIMIT: recordingLimiter() }), blobs };
      const pacer = tickPacer();
      let now = Date.now();
      let wall = now;
      let delayPublication = true;
      let delayArchive = false;
      const clock = spyOn(Date, 'now').mockImplementation(() => wall);
      const put = blobs.put.bind(blobs);
      blobs.put = async (...args) => {
        const result = await put(...args);
        if (delayPublication) { wall += CONTENT_WALL_MS; delayPublication = false; }
        else if (delayArchive) { wall += CONTENT_WALL_MS - 1; delayArchive = false; }
        return result;
      };
      const archive = (report: Awaited<ReturnType<typeof runTick>>) => report.jobs.find(job => job.name === 'transcript-retention');
      const publication = (report: Awaited<ReturnType<typeof runTick>>) => report.jobs.find(job => job.name === 'transcript-parse');
      try {
        let report = await runTick(env, now, { wake: 'clock', pacer });
        expect(report.state, adapter).toBe('active');
        expect(publication(report)?.changed, adapter).toBeGreaterThan(0);
        expect(archive(report), adapter).toMatchObject({ changed: 0, more: true });
        const requestedAt = wall;
        await captureDocumentSession(db, 'project', 'next', { blobs, idOffset: 100 });
        let archived = 0;
        let publishedAt = Infinity;
        for (let wake = 0; wake < count && archive(report)?.more !== false; wake++) {
          expect(report.nextWakeMs, adapter).toBeLessThan(WAKE_INTERVALS.activeMs);
          now = wall += Math.max(report.nextWakeMs!, 1);
          delayArchive = wake < 4;
          delayPublication = wake === 4;
          report = await runTick(env, now, { wake: 'clock', pacer, workRequested: wake === 0 });
          if (wake === 0) expect(archive(report), adapter).toMatchObject({ changed: 1, failed: null, more: true });
          if (wake === 4) expect(archive(report)?.changed ?? 0, adapter).toBe(0);
          archived += archive(report)?.changed ?? 0;
          if ((publication(report)?.changed ?? 0) > 0) publishedAt = Math.min(publishedAt, now);
        }
        expect(archived, adapter).toBe(count);
        expect(publishedAt - requestedAt, adapter).toBeLessThanOrEqual(4 * (CONTENT_WALL_MS + BACKLOG_CHAINED_WAKE_MS));
        expect(archive(report), adapter).toMatchObject({ more: false });
        expect(await db.prepare("SELECT COUNT(*) n FROM events WHERE event_id LIKE 'due-%' AND payload_format='archived'").first(), adapter).toEqual({ n: count });
        const dense = await db.prepare("SELECT event_id FROM events WHERE session_id='dense' AND payload_format='archived'").all<{ event_id: string }>();
        expect(dense.results).toHaveLength(ARCHIVE_BUNDLE_ENTRIES);
        expect(await eventContent(env, 'project', dense.results[0]!.event_id)).toBe('{}');
      } finally { clock.mockRestore(); }
    });
  });

  it('passes by a session being deleted, archives the session behind it, and leaves its hot events to the deletion job', async () => {
    const f = sqliteEnv();
    sessionOf(f, 'deleted');
    sessionOf(f, 'kept');
    for (let index = 0; index < 3; index += 1) eventOf(f, `deleted-${index}`, 'deleted', OLD);
    eventOf(f, 'kept-1', 'kept', OLD + 1);
    expect(await tombstoneSession(f.serverEnv, { projectId: PROJECT }, 'deleted', 'mem', NOW, 'asked')).not.toBeNull();
    let archived = 0;
    for (let pass = 0; pass < 4 && archived === 0; pass += 1) archived = (await archiveRawSources(f.serverEnv, NOW,30)).changed;
    expect(archived).toBe(1);
    expect(format(f, 'kept-1')).toBe('archived');
    expect(format(f, 'deleted-0')).toBe('inline');
    expect(f.sqlite.query(`SELECT COUNT(*) AS n FROM archive_bundles WHERE session_id='deleted'`).get()).toEqual({ n: 0 });
    await drainSessionDeletions(f.serverEnv, NOW);
    expect(f.sqlite.query(`SELECT state FROM session_deletion_jobs WHERE session_id='deleted'`).get()).toEqual({ state: 'complete' });
    expect(f.sqlite.query(`SELECT COUNT(*) AS n FROM events WHERE session_id='deleted'`).get()).toEqual({ n: 0 });
  });

  it('refuses a bundle whose session is deleted after the pass selected it, and the event stays for the job', async () => {
    const f = sqliteEnv();
    sessionOf(f, 'late');
    eventOf(f, 'late-1', 'late', OLD);
    const db = f.db;
    let tombstoned = false;
    const env = { ...f.serverEnv, db: { ...db, batch: async (statements: Parameters<typeof db.batch>[0]) => {
      if (!tombstoned && statements.some(statement => (statement as { sql?: string }).sql?.includes('UPDATE raw_event_archive_state'))) {
        tombstoned = true;
        f.sqlite.run(`INSERT INTO session_tombstones(project_id,session_id,reason,created_at,created_by) VALUES(?,'late','asked',1,'mem')`, [PROJECT]);
      }
      return db.batch(statements);
    } } };
    await expect((async () => { for (let pass = 0; pass < 4 && !tombstoned; pass += 1) await archiveRawSources(env, NOW,30); })()).rejects.toThrow();
    expect(tombstoned).toBe(true);
    expect(format(f, 'late-1')).toBe('inline');
    expect(f.sqlite.query(`SELECT COUNT(*) AS n FROM archive_bundles`).get()).toEqual({ n: 0 });
  });

  it('never archives a body already held whole in the object store, which stays readable', async () => {
    const f = sqliteEnv();
    sessionOf(f, 's');
    eventOf(f, 'stored', 's', OLD);
    f.sqlite.run(`UPDATE events SET payload_format='blob' WHERE event_id='stored'`);
    expect((await archiveRawSources(f.serverEnv, NOW,30)).changed).toBe(0);
    expect((await archiveRawSources(f.serverEnv, NOW,30)).changed).toBe(0);
    expect(format(f, 'stored')).toBe('blob');
  });

  it('passes a held session by the cursor and archives it after the cursor wraps', async () => {
    const f = sqliteEnv();
    sessionOf(f, 'held');
    sessionOf(f, 'free');
    eventOf(f, 'held-1', 'held', OLD - 1);
    eventOf(f, 'free-1', 'free', OLD);
    // Learning is on and only the free session has a published document, so the first session is held.
    f.sqlite.run(`INSERT INTO session_documents(project_id,session_id,state,generation,updated_at,last_record_at) VALUES('${PROJECT}','free','live',1,1,1)`);
    f.sqlite.run(`INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('agent.scheduled_tasks_enabled','true',1,'owner')`);
    let total = 0;
    for (let pass = 0; pass < 6 && format(f, 'free-1') === 'inline'; pass += 1) total += (await archiveRawSources(f.serverEnv, NOW,30)).changed;
    expect(format(f, 'free-1')).toBe('archived');
    expect(total).toBe(1);
    expect(format(f, 'held-1')).toBe('inline');
    f.sqlite.run(`DELETE FROM deployment_settings WHERE leaf='agent.scheduled_tasks_enabled'`);
    for (let pass = 0; pass < 8 && format(f, 'held-1') === 'inline'; pass += 1) await archiveRawSources(f.serverEnv, NOW,30);
    expect(format(f, 'held-1')).toBe('archived');
  });
});
