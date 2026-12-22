import { afterAll, expect, spyOn, test } from 'bun:test';
import { stampRequest } from '@myco-server-worker/core/activity.js';
import { CONTENT_WALL_MS } from '@myco-server-worker/core/content-budget.js';
import { RAW_RETENTION_JOB, SESSION_PACK_JOB } from '@myco-server-worker/core/jobs.js';
import { archiveRawSources, RAW_ARCHIVE_GATHER_MS } from '@myco-server-worker/core/raw-archive.js';
import { retireSessionPacks } from '@myco-server-worker/core/session-pack.js';
import { runTick, tickPacer } from '@myco-server-worker/core/tick.js';
import { NEXT_SESSION_PACK_RESTORE } from '@myco-server-worker/db/schema-vNEXT-session-packs.js';
import { RELEASE_PAGE } from '@myco-server-worker/db/storage/release-queue.js';
import { RAW_RETENTION_DEFAULT_DAYS } from '@myco-server-worker/ingest/retention.js';
import { MIN, one, user } from './helpers/document-publication.js';
import { captureDocumentTranscript, documentFileStores } from './helpers/document-stores.js';
import { publishFixtureDocuments } from './helpers/fixtures.js';
import { applySchemaSteps } from './helpers/migrate.js';
import { idleAt, received, seedLegacyPack, sessionPackFixture } from './helpers/session-pack.js';

const stores = documentFileStores(2);
afterAll(() => stores.close());

test('retirement drains existing packs in every state and records each registered object for release', () => stores(async (db, target) => {
  const fixture = await sessionPackFixture(db);
  const keys = [];
  for (const state of ['producing', 'produced', 'verified', 'restored', 'stale'] as const) {
    const pack = await seedLegacyPack(fixture, {
      session: state, state: state === 'stale' ? 'verified' : state, stale: state === 'stale',
      partCount: state === 'producing' ? RELEASE_PAGE + 1 : 1,
    });
    keys.push(...pack.keys);
  }

  const first = await retireSessionPacks(fixture.env, idleAt);
  expect(first.more, target).toBe(true);
  expect(await one(db, "SELECT pack_id FROM session_temperature WHERE session_id='producing'"), target)
    .toEqual({ pack_id: 'legacy-producing' });

  let changed = first.changed;
  for (let pass = 1; pass < 5; pass++) {
    const result = await retireSessionPacks(fixture.env, idleAt + pass);
    changed += result.changed;
    if (!result.more) break;
  }
  expect(changed, target).toBe(5);
  expect(await retireSessionPacks(fixture.env, idleAt + 5), target).toEqual({ changed: 0, more: false });
  expect(await one(db, 'SELECT pack_id FROM session_packs'), target).toBeNull();
  expect(await one(db, 'SELECT part_no FROM session_pack_parts'), target).toBeNull();
  expect(await one(db, "SELECT key FROM registered_content_proofs WHERE source_kind='session-pack'"), target).toBeNull();
  expect(await one(db, "SELECT session_id FROM session_temperature WHERE temperature<>'hot' OR pack_id IS NOT NULL"), target).toBeNull();
  const release = await db.prepare('SELECT key FROM blob_release_candidates ORDER BY key').all<{ key: string }>();
  expect(release.results.map(row => row.key), target).toEqual(keys.sort());
}));

test('raw retention keeps its wakes and a settled idle session stays unpacked across the backlog', () => stores(async (db, target) => {
  await db.prepare('UPDATE session_pack_state SET cursor_received=? WHERE id=1').bind(idleAt).run();
  await applySchemaSteps(db);
  const { env, blobs } = await sessionPackFixture(db);
  for (let i = 0; i < 6; i++) {
    const transcript = `tx_${i.toString(16).padStart(32, '0')}`;
    await captureDocumentTranscript(db, blobs, `archive-${i}`, transcript, user('turn', `old prompt ${i}`), received + 1, 0, 'codex');
  }
  await publishFixtureDocuments(env, received + 20 * MIN);
  for (let pass = 0; pass < 3; pass++) await archiveRawSources(env, received, RAW_RETENTION_DEFAULT_DAYS);

  const start = idleAt + RAW_ARCHIVE_GATHER_MS + MIN;
  await stampRequest(db, start);
  const pacer = { ...tickPacer(), state: 'active' as const, fullAt: start - 1, draining: [RAW_RETENTION_JOB] };
  let clock = start;
  const time = spyOn(Date, 'now').mockImplementation(() => clock);
  const log = spyOn(console, 'log').mockImplementation(value => {
    if (typeof value !== 'string' || !value.startsWith('{')) return;
    const event = JSON.parse(value);
    if (event.kind === 'raw_archive_pass' && event.more) clock += CONTENT_WALL_MS;
  });
  try {
    let now = start;
    let sawBacklog = false;
    for (let pass = 0; pass < 8; pass++) {
      clock = now;
      const { jobs, nextWakeMs } = await runTick(env, now, { pacer, wake: 'clock' });
      const raw = jobs.find(job => job.name === RAW_RETENTION_JOB);
      if (raw !== undefined) expect(raw.failed, target).toBeNull();
      sawBacklog ||= raw?.more === true;
      expect(jobs.some(job => job.name === SESSION_PACK_JOB), target).toBe(false);
      expect(await retireSessionPacks(env, now), target).toEqual({ changed: 0, more: false });
      now += nextWakeMs ?? MIN;
    }
    expect(sawBacklog, target).toBe(true);
  } finally {
    log.mockRestore();
    time.mockRestore();
  }
  expect(await one(db, 'SELECT pack_id FROM session_packs'), target).toBeNull();
  expect(await one(db, 'SELECT session_id FROM session_pack_rechecks'), target).toBeNull();
}, NEXT_SESSION_PACK_RESTORE), 90_000);
