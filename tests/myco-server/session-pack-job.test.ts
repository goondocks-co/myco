import { afterAll, expect, spyOn, test } from 'bun:test';
import { BLOB_RESERVATION_TTL_MS, SESSION_PACK_FORMAT } from '@myco-server-worker/constants.js';
import { comparePackRows, decodePart, manifestDigest, packRowsDigest, SESSION_PACK_PART_BYTES, type SessionPackRow } from '@myco-server-worker/core/session-pack-codec.js';
import { blobObjectKey } from '@myco-server-worker/core/blob-objects.js';
import { CONTENT_WALL_MS } from '@myco-server-worker/core/content-budget.js';
import { stampRequest } from '@myco-server-worker/core/activity.js';
import { RAW_RETENTION_JOB, SESSION_PACK_JOB } from '@myco-server-worker/core/jobs.js';
import { archiveRawSources } from '@myco-server-worker/core/raw-archive.js';
import { runTick, SESSION_PACK_YIELD_LIMIT, tickPacer, WAKE_INTERVALS } from '@myco-server-worker/core/tick.js';
import { drainObjectReleases } from '@myco-server-worker/core/object-release.js';
import { prepareDerivedStream } from '@myco-server-worker/core/registered-content.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { SESSION_PACK_CONTINUE_MS, sessionPacking } from '@myco-server-worker/core/session-pack.js';
import { packPartAt, packParts } from '@myco-server-worker/db/sessions/session-pack-parts.js';
import { sessionPacks } from '@myco-server-worker/db/sessions/session-packs.js';
import { OBJECT_WALK_QUARANTINE_MS, reconcileStoredObjects } from '@myco-server-worker/db/storage/object-reconciliation.js';
import { RAW_RETENTION_DEFAULT_DAYS, freeOrphanedBlobs } from '@myco-server-worker/ingest/retention.js';
import { MIN, one, user } from './helpers/document-publication.js';
import { captureDocumentTranscript, documentFileStores } from './helpers/document-stores.js';
import { publishFixtureDocuments } from './helpers/fixtures.js';
import { claimAt, received, sessionPackFixture } from './helpers/session-pack.js';
import { changingAtStatement } from './helpers/store-faults.js';

const stores = documentFileStores(18);
afterAll(() => stores.close());
const jobAt = claimAt + 1;
const cap = SESSION_PACK_PART_BYTES / 4096;
const packRow = (db: RelationalStore) => one(db, 'SELECT * FROM session_packs');
const proofCount = (db: RelationalStore) => one(db, "SELECT count(*) AS n FROM registered_content_proofs WHERE source_kind='session-pack'");
const stateOf = (db: RelationalStore) => one(db, 'SELECT temperature, revision, pack_id FROM session_temperature');
const partProofs = (db: RelationalStore) => db.prepare(`SELECT q.part_no,q.blob_key,p.generation,q.decoded_digest
  FROM session_pack_parts q JOIN registered_content_proofs p ON p.project_id=q.project_id AND p.source_id=q.source_id
  WHERE p.source_kind='session-pack' ORDER BY q.part_no`).all<{ part_no: number; blob_key: string; generation: string; decoded_digest: string }>();
const byteTotal = (db: RelationalStore) => one(db, 'SELECT bytes_written FROM member_credentials WHERE id=(SELECT created_by_token_id FROM sessions)');
const packPartsCount = (db: RelationalStore) => one(db, 'SELECT count(*) AS n FROM session_pack_parts');
const passLog = (event: { kind: string; [key: string]: unknown }, calls: readonly unknown[][]) =>
  calls.some(([value]) => typeof value === 'string' && Object.entries(event).every(([key, expected]) => JSON.parse(value)[key] === expected));

async function packThroughJob(db: RelationalStore, size = SESSION_PACK_PART_BYTES) {
  const fixture = await sessionPackFixture(db);
  const bytes = await byteTotal(db);
  const claimed = await sessionPacking(fixture.env, jobAt, size);
  expect(claimed).toMatchObject({ more: true });
  const finished = await sessionPacking(fixture.env, jobAt + 1, size);
  expect(finished.changed).toBe(2);
  const pack = (await packRow(db))!;
  expect(pack).toMatchObject({ state: 'verified', stale: 0 });
  return { ...fixture, pack, bytes };
}

test('a small cap produces contiguous parts that verify to the original rows without charging the capture credential', () => stores(async (db, target) => {
  const log = spyOn(console, 'log').mockImplementation(() => {});
  try {
    const { env, pack, key, bytes } = await packThroughJob(db, cap);
    const parts = (await partProofs(db)).results;
    expect(parts.length, target).toBeGreaterThan(1);
    const source = [key.project_id, key.session_id, pack.generation];
    const { results: totals } = await db.prepare('SELECT owner,files,named FROM session_turn_totals WHERE project_id=? AND session_id=? AND generation=?')
      .bind(...source).all<{ owner: string; files: number; named: number }>();
    const { results: entries } = await db.prepare('SELECT owner,kind,name,n,failed,at,text FROM session_turn_entries WHERE project_id=? AND session_id=? AND generation=?')
      .bind(...source).all<{ owner: string; kind: string; name: string; n: number; failed: number; at: number; text: string | null }>();
    const live: SessionPackRow[] = [...totals.map(({ owner, files, named }) => ['t', owner, files, named] as const),
      ...entries.map(({ owner, kind, name, n, failed, at, text }) => ['e', owner, kind, name, n, failed, at, text] as const)];
    live.sort(comparePackRows);
    const identity = { project: key.project_id, session: key.session_id, generation: Number(pack.generation),
      revision: Number(pack.transition_revision), pack: String(pack.pack_id) };
    let offset = 0;
    const directory = [];
    for (const part of parts) {
      const binding = { ...identity, part: part.part_no };
      const object = await env.blobs.get(blobObjectKey(identity.project, part.blob_key, part.generation));
      const decoded = await decodePart(binding, object!.body);
      const next = offset + decoded.rows.length;
      expect(decoded.rows, target).toEqual(live.slice(offset, next));
      expect(decoded.decodedDigest, target).toBe(await packRowsDigest(binding, live.slice(offset, next)));
      expect(decoded.decodedDigest, target).toBe(part.decoded_digest);
      directory.push({ ...decoded, part: part.part_no, blobKey: part.blob_key, storedBytes: object!.size });
      offset = next;
    }
    expect(offset, target).toBe(live.length);
    expect(await manifestDigest(identity, { entryRows: entries.length, totalRows: totals.length }, directory), target).toBe(String(pack.manifest_digest));
    expect(await stateOf(db), target).toEqual({ temperature: 'packed', revision: 2, pack_id: pack.pack_id });
    expect(await byteTotal(db), target).toEqual(bytes);
    expect(passLog({ kind: 'session_pack_pass', produced: 1, verified: 1, sessions_packed: 1, packs_verified: 1 }, log.mock.calls), target).toBe(true);
  } finally { log.mockRestore(); }
}));

test('a published tool call stales the pack, and retirement records its candidates without releasing a second proof', () => stores(async (db, target) => {
  const log = spyOn(console, 'log').mockImplementation(() => {});
  try {
    const { append, env, key, pack } = await packThroughJob(db, cap);
    const proofs = (await partProofs(db)).results;
    const aged = Date.now() + BLOB_RESERVATION_TTL_MS + OBJECT_WALK_QUARANTINE_MS;
    await freeOrphanedBlobs(env, aged);
    await reconcileStoredObjects(env, aged);
    await drainObjectReleases(env, aged + OBJECT_WALK_QUARANTINE_MS);
    for (const part of proofs) {
      expect(await one(db, 'SELECT key FROM blobs WHERE project_id=? AND key=?', key.project_id, part.blob_key), target).not.toBeNull();
      expect(await env.blobs.head(blobObjectKey(key.project_id, part.blob_key, part.generation)), target).not.toBeNull();
    }


    const [shared] = proofs;
    const physical = blobObjectKey(key.project_id, shared!.blob_key, shared!.generation);
    const heldObject = (await env.blobs.get(physical))!;
    const another = { ...pack, pack_id: crypto.randomUUID() };
    // Pack headers contain their identities. A second proof deliberately shares this key to exercise the release guard.
    const holder = `pack:${key.session_id}:${pack.generation}:${pack.transition_revision}:${another.pack_id}:0`;
    const token = (await one(db, 'SELECT created_by_token_id FROM sessions'))!.created_by_token_id;
    await prepareDerivedStream(env, { sourceKind: 'session-pack', projectId: key.project_id, sessionId: key.session_id,
      eventId: holder, envelopeHash: holder, resourceId: holder, tokenId: String(token) },
    { size: heldObject.size, digest: shared!.blob_key, stream: () => heldObject.body }, jobAt);


    await append();
    expect(await packRow(db), target).toMatchObject({ stale: 1, stale_reason: 'write' });
    await sessionPacking(env, jobAt + BLOB_RESERVATION_TTL_MS * 2);
    expect(await packRow(db), target).toBeNull();
    expect(await recheckFor(db), target).toBeNull();
    expect(await packPartsCount(db), target).toEqual({ n: 0 });
    expect(await proofCount(db), target).toEqual({ n: 1 });
    expect(await stateOf(db), target).toEqual({ temperature: 'hot', revision: 3, pack_id: null });
    const { results } = await db.prepare('SELECT key FROM blob_release_candidates').all<{ key: string }>();
    expect(results.map(row => row.key), target).toEqual(expect.arrayContaining(proofs.map(row => row.blob_key)));
    await drainObjectReleases(env, aged + 2 * OBJECT_WALK_QUARANTINE_MS);
    const registrations = await Promise.all(proofs.map(part =>
      one(db, 'SELECT key FROM blobs WHERE project_id=? AND key=?', key.project_id, part.blob_key)));
    expect(registrations.filter(row => row !== null), target).toEqual([{ key: shared!.blob_key }]);
    expect(await env.blobs.head(physical), target).not.toBeNull();
    expect(passLog({ kind: 'session_pack_retired', stale_reason: 'write', parts: proofs.length }, log.mock.calls), target).toBe(true);
  } finally { log.mockRestore(); }
}));

test('a generation change retires a claim, and a changed discovery cursor refuses an otherwise eligible claim', () => stores(async (db, target) => {
  const { claim, cursor, candidate, env } = await sessionPackFixture(db);
  await sessionPacks.finishReceiptPage(db, cursor, candidate, jobAt);
  expect(await claim(), target).toMatchObject({ status: 'refused', code: 'session_pack_cursor_moved' });
  expect(await packRow(db), target).toBeNull();
  await sessionPacking(env, nextDay);
  await db.prepare('UPDATE session_documents SET generation=generation+1').run();
  expect(await packRow(db), target).toMatchObject({ stale: 1, stale_reason: 'generation' });
  await sessionPacking(env, nextDay + 1);
  expect(await packRow(db), target).toBeNull();
  expect(await stateOf(db), target).toMatchObject({ temperature: 'hot', revision: 2 });
}));

const nextDay = jobAt + 24 * 60 * 60_000;
const recheckFor = (db: RelationalStore) => one(db, 'SELECT reason,error_code,format_version FROM session_pack_rechecks');

test('idle history is skipped on a later pass while a receipt inserted behind the cursor is still found', () => stores(async (db, target) => {
  const first = await packThroughJob(db);
  const cursor = await sessionPacks.state(db);
  const log = spyOn(console, 'log').mockImplementation(() => {});
  try {
    expect(await sessionPacking(first.env, nextDay), target).toEqual({ changed: 0, more: false });
    const reports = log.mock.calls.map(([line]) => JSON.parse(String(line))).filter(event => event.kind === 'session_pack_pass');
    expect(reports.reduce((count, report) => count + Number(report.examined), 0), target).toBe(0);
    expect(reports, target).toEqual([]);
    expect(await sessionPacks.state(db), target).toEqual(cursor);
    const late = await sessionPackFixture(db, 'other');
    expect(await recheckFor(db), target).toMatchObject({ reason: 'receipt' });
    const lateWake = Math.max(nextDay, Date.now());
    await sessionPacking(late.env, lateWake);
    await sessionPacking(late.env, lateWake + 1);
    expect(await one(db, 'SELECT state FROM session_packs WHERE project_id=?', 'other'), target).toEqual({ state: 'verified' });
    expect(await sessionPacks.state(db), target).toEqual(cursor);
  } finally { log.mockRestore(); }
}));

test('a receipt that arrives inside an advancing page is owed a recheck', () => stores(async (db, target) => {
  const first = await sessionPackFixture(db);
  const racing = changingAtStatement(db, 'sessionPacks.receiptPageStands', () => sessionPackFixture(db, 'other'));
  await sessionPacking({ ...first.env, db: racing.store }, jobAt);
  expect(await one(db, 'SELECT project_id,reason FROM session_pack_rechecks'), target)
    .toEqual({ project_id: 'other', reason: 'ineligible' });
  expect(await sessionPacks.state(db), target).toMatchObject({ cursor_project: 'project' });
}));

test('a passed-over session is packed once its publication catches up', () => stores(async (db, target) => {
  const { env } = await sessionPackFixture(db);
  const row = (await one(db, 'SELECT published_offset FROM transcript_publication'))!;
  await db.prepare('UPDATE transcript_publication SET published_offset=0').run();
  await sessionPacking(env, jobAt);
  expect(await recheckFor(db), target).toMatchObject({ reason: 'ineligible' });
  expect(await packRow(db), target).toBeNull();
  const cursor = await sessionPacks.state(db);
  await db.prepare('UPDATE transcript_publication SET published_offset=?').bind(row.published_offset).run();
  await sessionPacking(env, nextDay);
  await sessionPacking(env, nextDay + 1);
  expect(await packRow(db), target).toMatchObject({ state: 'verified' });
  expect(await recheckFor(db), target).toBeNull();
  expect(await sessionPacks.state(db), target).toEqual(cursor);
}));

test('a receipt that moves ahead during a recheck returns to the forward walk', () => stores(async (db, target) => {
  const { env, cursor, candidate } = await sessionPackFixture(db);
  await sessionPacks.finishReceiptPage(db, cursor, candidate, jobAt);
  const arrival = changingAtStatement(db, 'sessionPacks.eligibility', () =>
    db.prepare('UPDATE sessions SET last_received_at=?').bind(received + 1).run());
  await sessionPacking({ ...env, db: arrival.store }, nextDay);
  expect(await sessionPacks.state(db), target).toMatchObject({ cursor_received: received + 1 });
  expect(await packRow(db), target).toMatchObject({ state: 'producing' });
  expect(await recheckFor(db), target).toBeNull();
}));

test('retirement makes the same idle receipt claimable again', () => stores(async (db, target) => {
  const { env, pack } = await packThroughJob(db);
  const cursor = await sessionPacks.state(db);
  await db.prepare('UPDATE session_turn_totals SET files=files').run();
  await sessionPacking(env, nextDay);
  await sessionPacking(env, nextDay + 1);
  expect(await packRow(db), target).toMatchObject({ state: 'verified', stale: 0 });
  expect((await packRow(db))?.pack_id, target).not.toBe(pack.pack_id);
  expect(await sessionPacks.state(db), target).toEqual(cursor);
}));

test('a defective session stays out of claim for its failed format', () => stores(async (db, target) => {
  const { env } = await sessionPackFixture(db);
  await db.prepare('UPDATE session_turn_entries SET n=?').bind(Number.MAX_SAFE_INTEGER + 1).run();
  await sessionPacking(env, jobAt);
  await sessionPacking(env, jobAt + 1);
  await sessionPacking(env, jobAt + 2);
  expect(await packRow(db), target).toBeNull();
  expect(await recheckFor(db), target).toEqual({ reason: 'defect', error_code: 'session_pack_unsafe_integer', format_version: SESSION_PACK_FORMAT });
  const temperature = await stateOf(db);
  expect(await sessionPacking(env, nextDay), target).toEqual({ changed: 0, more: false });
  expect(await stateOf(db), target).toEqual(temperature);
}));

test('ineligible work accounts for fewer looks as its retry delay grows', () => stores(async (db, target) => {
  const fixture = await sessionPackFixture(db);
  const interval = 6 * 60 * 60_000;
  await db.prepare('UPDATE transcript_publication SET published_offset=0').run();
  expect((await sessionPacking(fixture.env, jobAt)).more, target).toBe(false);

  const log = spyOn(console, 'log').mockImplementation(() => {});
  try {
    const counts = [];
    for (let band = 0; band < 3; band++) {
      log.mockClear();
      for (let slot = 1; slot <= 8; slot++) {
        const tick = jobAt + (band * 8 + slot) * interval;
        expect((await sessionPacking(fixture.env, tick)).more, target).toBe(false);
      }
      counts.push(log.mock.calls.map(([line]) => JSON.parse(String(line)))
        .filter(event => event.kind === 'session_pack_pass').reduce((sum, event) => sum + Number(event.examined), 0));
    }
    expect(counts, target).toEqual([3, 1, 0]);
  } finally { log.mockRestore(); }
  await fixture.append();
  expect(await recheckFor(db), target).toBeNull();
}));

test('a deterministic verification mismatch uploads twice and then holds the format', () => stores(async (db, target) => {
  const { env, blobs } = await sessionPackFixture(db);
  const priorPuts = blobs.puts.length;
  const get = env.blobs.get.bind(env.blobs);
  env.blobs.get = async (...args) => {
    const object = await get(...args);
    if (object === null || (await packRow(db))?.state !== 'produced') return object;
    await object.body.cancel();
    return { ...object, body: new Blob([new Uint8Array(object.size)]).stream() };
  };
  await sessionPacking(env, jobAt);
  await sessionPacking(env, jobAt + 1);
  await sessionPacking(env, jobAt + 2);
  expect(await recheckFor(db), target).toMatchObject({ reason: 'mismatch', error_code: null });

  const retry = jobAt + 2 + 6 * 60 * 60_000;
  expect((await sessionPacking(env, retry - 1)).more, target).toBe(false);
  expect(blobs.puts.length - priorPuts, target).toBe(1);
  for (const now of [retry, retry + 1, retry + 2, nextDay]) await sessionPacking(env, now);
  expect(blobs.puts.length - priorPuts, target).toBe(2);
  expect(await packRow(db), target).toBeNull();
  expect(await recheckFor(db), target).toEqual({ reason: 'defect', error_code: 'session_pack_mismatch', format_version: SESSION_PACK_FORMAT });
}));

test('a pass revisits 32 backdated receipts before continuing', () => stores(async (db, target) => {
  const { env } = await packThroughJob(db);
  await db.prepare(`WITH RECURSIVE batch(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM batch WHERE n<33)
    INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at)
    SELECT s.project_id,'backdated-'||n,s.machine_id,s.created_by_token_id,s.first_received_at,s.last_received_at-1
    FROM sessions s CROSS JOIN batch`).run();
  const now = Date.now();
  const log = spyOn(console, 'log').mockImplementation(() => {});
  try {
    expect((await sessionPacking(env, now)).more, target).toBe(true);
    expect(passLog({ kind: 'session_pack_pass', examined: 32 }, log.mock.calls), target).toBe(true);
    log.mockClear();
    expect((await sessionPacking(env, now + 1)).more, target).toBe(false);
    expect(passLog({ kind: 'session_pack_pass', examined: 1 }, log.mock.calls), target).toBe(true);
  } finally { log.mockRestore(); }
}));

test('an expired wait gives way to material that becomes ready before the abandonment commit', () => stores(async (db, target) => {
  const { env } = await sessionPackFixture(db);
  const day = 24 * 60 * 60_000;
  await sessionPacking(env, jobAt);
  const ready = (await one(db, 'SELECT published_offset FROM transcript_publication'))!.published_offset;
  const setPublished = (offset: unknown) => db.prepare('UPDATE transcript_publication SET published_offset=?').bind(offset).run();
  await setPublished(0);
  const firstHeld = jobAt + 2 * day;
  await sessionPacking(env, firstHeld);
  expect(await packRow(db), target).toMatchObject({ state: 'producing', stale: 0, ineligible_since: firstHeld });

  const recovered = changingAtStatement(db, 'sessionPacks.recordEligibility', () => setPublished(ready));
  await sessionPacking({ ...env, db: recovered.store }, firstHeld + day);
  expect(await packRow(db), target).toMatchObject({ state: 'verified', stale: 0, ineligible_since: null });
}));

test('a continuously observed ineligible claim is abandoned after the recorded wait expires', () => stores(async (db, target) => {
  const { env } = await sessionPackFixture(db);
  await sessionPacking(env, jobAt);
  await db.prepare('UPDATE transcript_publication SET published_offset=0').run();
  await sessionPacking(env, jobAt + 1);
  await sessionPacking(env, jobAt + 1 + 24 * 60 * 60_000);
  expect(await packRow(db), target).toMatchObject({ state: 'producing', stale: 1, stale_reason: 'abandoned' });
}));

test('verification progress refuses a publication that wins after sealing', () => stores(async (db, target) => {
  const { env, append } = await sessionPackFixture(db);
  await sessionPacking(env, jobAt);
  const get = env.blobs.get.bind(env.blobs);
  let changed = false;
  env.blobs.get = async (...args) => {
    const [pack] = await sessionPacks.workPage(db);
    if (!changed && pack?.state === 'produced' && pack.stale === 0) {
      changed = true;
      const part = (await packPartAt(db, pack, 0))!;
      await append();
      await expect(packParts.verifiedPart(db, pack, part, jobAt)).rejects.toThrow('session_pack_moved');
    }
    return get(...args);
  };
  try { await sessionPacking(env, jobAt + 1); }
  finally { env.blobs.get = get; }
  expect(await packRow(db), target).toMatchObject({ state: 'produced', verified_parts: 0, stale_reason: 'write' });
  await sessionPacking(env, jobAt + 2);
  expect(await packRow(db), target).toBeNull();
}));

test('an interruption after registration leaves the held proof and resumes without another put', () => stores(async (db, target) => {
  const { env, blobs } = await sessionPackFixture(db);
  await sessionPacking(env, jobAt);
  let interrupted = false;
  const stop: RelationalStore = { prepare: sql => db.prepare(sql), batch: async statements => {
    const held = await one(db, `SELECT 1 FROM session_pack_parts q JOIN registered_content_proofs p ON p.project_id=q.project_id
      AND p.source_id=q.source_id AND p.key=q.blob_key WHERE q.state='uploading' AND p.source_kind='session-pack'`);
    if (!interrupted && held !== null) {
      interrupted = true;
      throw new Error('interrupted after durable registration');
    }
    return db.batch(statements);
  } };
  await expect(sessionPacking({ ...env, db: stop }, jobAt + 1)).rejects.toThrow('interrupted after durable registration');
  expect(await one(db, 'SELECT state FROM session_pack_parts'), target).toEqual({ state: 'uploading' });
  const [part] = (await partProofs(db)).results;
  const bytes = await byteTotal(db);
  await sessionPacking(env, jobAt + 2);
  expect(await packRow(db), target).toMatchObject({ state: 'verified' });
  const physical = blobObjectKey('project', part!.blob_key, part!.generation);
  // An object-store put is externally visible even when the key is already present.
  expect(blobs.puts.filter(key => key === physical), target).toEqual([physical]);
  expect(await byteTotal(db), target).toEqual(bytes);
}));

function wakeAllowance(spendOnArchive: (more: boolean) => boolean) {
  let clock = Date.now();
  const expire = () => { clock += CONTENT_WALL_MS; };
  const time = spyOn(Date, 'now').mockImplementation(() => clock);
  const turns: unknown[] = [];
  const log = spyOn(console, 'log').mockImplementation(value => {
    const event = JSON.parse(String(value));
    if (event.kind === 'raw_archive_pass' && spendOnArchive(event.more)) expire();
    if (event.kind === 'session_pack_turn') turns.push(event);
  });
  return { expire, turns, restore() { log.mockRestore(); time.mockRestore(); } };
}

test('four allowance yields grant one pack wake and raw retention resumes on the next wake', () => stores(async (db, target) => {
  const { env, blobs, key } = await sessionPackFixture(db);
  for (let i = 0; i <= SESSION_PACK_YIELD_LIMIT; i++) {
    const transcript = `tx_${i.toString(16).padStart(32, '0')}`;
    await captureDocumentTranscript(db, blobs, `archive-${i}`, transcript, user('turn', `old prompt ${i}`), received + 1, 0, 'codex');
  }
  await publishFixtureDocuments(env, received + 20 * MIN);
  for (let pass = 0; pass < 3; pass++) await archiveRawSources(env, received, RAW_RETENTION_DEFAULT_DAYS);
  await stampRequest(db, jobAt);
  const pacer = { ...tickPacer(), fullAt: jobAt - 1, state: 'active' as const, draining: [SESSION_PACK_JOB, RAW_RETENTION_JOB] };
  const { turns, restore } = wakeAllowance(more => more);
  try {
    let now = jobAt;
    const wake = (at: number) => runTick(env, at, { pacer, wake: 'clock' });
    for (let i = 0; i < SESSION_PACK_YIELD_LIMIT; i++, now += SESSION_PACK_CONTINUE_MS) {
      const { jobs } = await wake(now);
      expect(jobs.find(job => job.name === RAW_RETENTION_JOB), target).toMatchObject({ failed: null, more: true });
      expect(jobs.find(job => job.name === SESSION_PACK_JOB), target)
        .toMatchObject({ changed: 0, failed: null, more: true, yielded: true });
    }
    const fifth = await wake(now);
    expect(fifth.jobs, target).toMatchObject([{ name: SESSION_PACK_JOB, failed: null, more: true }]);
    expect(await packRow(db), target).toMatchObject({ ...key, state: 'producing' });
    expect((await wake(now + fifth.nextWakeMs!)).jobs, target)
      .toContainEqual(expect.objectContaining({ name: RAW_RETENTION_JOB, failed: null, more: true }));

    const reserved = { ...pacer, fullAt: now, draining: [RAW_RETENTION_JOB, SESSION_PACK_JOB],
      drainAt: {}, rawArchiveTurns: 1, sessionPackYields: SESSION_PACK_YIELD_LIMIT };
    const priority = await runTick(env, now + 1, { pacer: reserved, wake: 'clock' });
    expect(priority.jobs, target).toMatchObject([{ name: RAW_RETENTION_JOB, failed: null }]);
    expect(turns, target).toEqual([{ kind: 'session_pack_turn', yields: SESSION_PACK_YIELD_LIMIT }]);
  } finally {
    restore();
  }
}));

test('a quiet pack pass clears a streak, while exhaustion before examining work reports a yield', () => stores(async (db, target) => {
  const { env } = await sessionPackFixture(db);
  const pacer = { ...tickPacer(), sessionPackYields: SESSION_PACK_YIELD_LIMIT - 1 };
  let exhaustAllowance = false;
  const { expire, turns, restore } = wakeAllowance(() => exhaustAllowance);
  try {
    const expireOnRead: RelationalStore = {
      prepare: sql => db.prepare(sql),
      batch: statements => {
        expire();
        return db.batch(statements);
      },
    };
    expect(await sessionPacking({ ...env, db: expireOnRead }, received), target)
      .toEqual({ changed: 0, more: true, continueAfterMs: SESSION_PACK_CONTINUE_MS, yielded: true });
    for (const [index, exhaust] of [false, true, false].entries()) {
      exhaustAllowance = exhaust;
      const now = received + index * WAKE_INTERVALS.activeMs;
      const { jobs } = await runTick(env, now, { pacer, wake: 'clock' });
      expect(jobs.find(job => job.name === RAW_RETENTION_JOB), target).toMatchObject({ failed: null, more: false });
      expect(jobs.find(job => job.name === SESSION_PACK_JOB), target)
        .toEqual({ name: SESSION_PACK_JOB, changed: 0, failed: null, more: exhaust,
          ...(exhaust ? { continueAfterMs: SESSION_PACK_CONTINUE_MS, yielded: true } : {}) });
    }
    expect(turns, target).toEqual([]);
  } finally {
    restore();
  }
}));
