import { TRANSCRIPT_IDLE_MS } from '@myco-server-worker/ingest/parse.js';
import { afterAll, expect, test } from 'bun:test';
import type { RelationalStore, ServerEnv } from '@myco-server-worker/core/adapters.js';
import { RETIRED_OBJECT_GRACE_MS } from '@myco-server-worker/ingest/publish.js';
import { publishDocuments } from './helpers/capture.js';
import { LOCATE_CHUNKS_PER_WAKE } from '@myco-server-worker/ingest/document-locators.js';
import { readPage } from '@myco-server-worker/content/document-reader.js';
import { ingestEvent } from './helpers/capture.js';
import { prepareDerivedStream } from '@myco-server-worker/core/registered-content.js';
import { blobObjectKey } from '@myco-server-worker/core/blob-objects.js';
import { sha256Hex } from '@myco-server-worker/hash.js';
import { CONTENT_BLOB_LIMIT, measuredContentEnv } from '@myco-server-worker/core/content-budget.js';
import { documentPublishFailureFinding } from '@myco-server-worker/core/document-publish-failures.js';
import { statusMetadata } from '@myco-server-worker/db/documents/failure-head.js';
import { WAKE_JOB_STATEMENT_LIMIT } from '@myco-server-worker/core/tick.js';
import { captureDocumentSession, captureDocumentTranscript, documentFileStores } from './helpers/document-stores.js';

const withDocumentStores = documentFileStores(11);
afterAll(() => withDocumentStores.close());
import { envelope, memoryBlobStore, uuid, readFixtureRecords } from './helpers/fixtures.js';
import { MIN, tx, user, reply, call, output, limits, one, counters, ran, queueLocatorRepair } from './helpers/document-publication.js';

test('a transcript publishes after a failed pass, its closed turn takes a late result in place, and the old version retires', async () => {
  await withDocumentStores(async (db, name) => {
    const t0 = Date.now() - 2 * 60 * MIN;
    const blobs = memoryBlobStore();
    const first = user('turn-1', 'run the tests') + reply('running') + call;
    const env = await captureDocumentTranscript(db, blobs, 'session', tx, first, t0, 0, 'codex');

    // A pass that fails after registering the body that left its record makes nothing live and leaves nothing registered.
    const put = blobs.put.bind(blobs);
    let puts = 0;
    blobs.put = async (...args: Parameters<typeof put>) => { if (++puts === 2) blobs.failNextPut = 'store unavailable'; return put(...args); };
    await expect(publishDocuments(env, t0 + 11 * MIN, limits())).rejects.toThrow('store unavailable');
    blobs.put = put;
    expect(await one(db, `SELECT (SELECT COUNT(*) FROM session_chunks)+(SELECT COUNT(*) FROM transcript_publication)
      +(SELECT COUNT(*) FROM registered_content_proofs WHERE source_kind='document') n`), name).toEqual({ n: 0 });

    // The next pass resumes from the same frontier; the idle turn closes with its unanswered call recorded.
    const retryAt = Number((await counters(db, 'session'))!.due_at);
    await publishDocuments(env, retryAt, limits());
    const closed = await counters(db, 'session');
    expect(closed, name).toMatchObject({ prompts: 1, user_prompts: 1, replies: 1, tool_calls: 1, failed_tools: 0, due_at: null });
    const turn = String(closed!.open_turn_key);
    const page = (await readPage({ db, blobs }, 'project', 'session', turn, 0))!;
    expect(page.map((record) => record.k), name).toEqual(['prompt', 'reply', 'tool']);
    expect(page[2], name).toMatchObject({ summary: 'npm test', success: 0, result_reason: 'no_result', src: [tx, expect.any(Number), expect.any(Number)] });
    expect(page[2]!.bodies?.input?.bytes, name).toBeGreaterThan(300_000);
    const hash = await one(db, `SELECT input_hash FROM session_prompts WHERE prompt_id=?`, turn);
    expect(await one(db, `SELECT published_offset,state FROM transcript_publication WHERE transcript_id=?`, tx), name)
      .toEqual({ published_offset: first.length, state: 'active' });

    // The result arrives after the turn closed, with the next prompt: the same call is upgraded in its own page.
    await captureDocumentTranscript(db, blobs, 'session', tx, output + user('turn-2', 'ship it'), retryAt + MIN, first.length, 'codex');
    await publishDocuments(env, retryAt + MIN + 1, limits());
    const upgraded = (await readPage({ db, blobs }, 'project', 'session', turn, 0))!;
    expect(upgraded.filter((record) => record.k === 'tool'), name).toEqual([expect.objectContaining({ id: page[2]!.id, success: 1, output_preview: 'ok' })]);
    expect(await counters(db, 'session'), name).toMatchObject({ prompts: 2, tool_calls: 1, failed_tools: 0 });
    expect(await one(db, `SELECT input_hash FROM session_prompts WHERE prompt_id=?`, turn), name).not.toEqual(hash);

    // A superseded chunk version stays held through the reader grace, then its holder and proofs go.
    expect(Number((await one(db, `SELECT COUNT(*) n FROM retired_objects`))!.n), name).toBeGreaterThan(0);
    await publishDocuments(env, retryAt + MIN + RETIRED_OBJECT_GRACE_MS + 2, limits());
    expect(await one(db, `SELECT COUNT(*) n FROM retired_objects`), name).toEqual({ n: 0 });
    expect(await one(db, `SELECT COUNT(*) n FROM registered_content_proofs p WHERE p.source_kind='document'
      AND NOT EXISTS (SELECT 1 FROM session_chunks c WHERE c.project_id=p.project_id AND c.source_id=p.source_id)`), name).toEqual({ n: 0 });
    expect((await readPage({ db, blobs }, 'project', 'session', turn, 0))!.length, name).toBe(3);
  });
});

test('a partial record completed during the quiet pass publishes exactly once', async () => {
  await withDocumentStores(async (db, name) => {
    const blobs = memoryBlobStore(), at = Date.now() - 60 * MIN, idle = at + TRANSCRIPT_IDLE_MS;
    const first = user('turn-1', 'question') + reply('answer');
    const whole = first + user('turn-2', 'next'), half = first.length + 20;
    const env = await captureDocumentTranscript(db, blobs, 'session', tx, whole.slice(0, half), at, 0, 'codex');
    await publishDocuments(env, idle - 1, limits());
    expect(await counters(db, 'session'), name).toMatchObject({ prompts: 1, replies: 0, due_at: idle });
    // A pass for another reason before then leaves it open, also after the turn's end: its transcript is still being written.
    const { tokenId } = (await one(db, 'SELECT token_id AS tokenId FROM transcripts')) as { tokenId: string };
    expect((await ingestEvent(db, { projectId: 'project', machineId: 'machine', tokenId, bodyBytes: 1, now: idle - 1 },
      envelope({ eventId: uuid(700), sessionId: 'session', kind: 'turn', createdAt: idle - 1, payload: { phase: 'end' } }), env)), name).toMatchObject({ persisted: true });
    await db.prepare('UPDATE session_documents SET due_at=0').run();
    await publishDocuments(env, idle - 1, limits());
    expect(await counters(db, 'session'), name).toMatchObject({ prompts: 1, replies: 0, due_at: idle });
    const arrive = (at: number) => captureDocumentTranscript(db, blobs, 'session', tx, whole.slice(half) + reply('second'), at, half, 'codex');
    // What arrives while the quiet pass reads what it held open is left to the next pass, and its own answer stays open.
    const get = blobs.get;
    blobs.get = async (...args: Parameters<typeof get>) => { blobs.get = get; await arrive(idle); return get.apply(blobs, args); };
    await publishDocuments(env, idle, limits());
    expect(blobs.get, name).toBe(get);
    expect(await counters(db, 'session'), name).toMatchObject({ prompts: 1, replies: 1, due_at: 0 });
    expect(await one(db, 'SELECT published_offset,segment_lines,state FROM transcript_publication'), name).toEqual({ published_offset: first.length, segment_lines: 3, state: 'awaiting' });

    for (const later of [idle + MIN, idle + MIN + TRANSCRIPT_IDLE_MS]) await publishDocuments(env, later, limits());
    expect((await readFixtureRecords(env, 'project', 'session')).map(({ k, text }) => [k, text]), name)
      .toEqual([['prompt', 'question'], ['reply', 'answer'], ['prompt', 'next'], ['reply', 'second']]);
    expect(await counters(db, 'session'), name).toMatchObject({ prompts: 2, replies: 2, due_at: null });
  });
});

test('a lost commit acknowledgement keeps the live version, and a version whose pass was lost is released after the grace', async () => {
  await withDocumentStores(async (db, name) => {
    const blobs = memoryBlobStore();
    await captureDocumentSession(db, 'project', 'ack', { blobs });
    // The commit lands but its answer is lost, and the pass releases what it holds. Then a pass dies at its commit, and
    // every later batch it sends fails as a dead process's would.
    const sql = new WeakMap<object, string>();
    const raw = new WeakMap<object, object>();
    const wrap = (statement: object, text: string): object => {
      const wrapped = new Proxy(statement, { get: (target, key) => {
        const value = (target as Record<PropertyKey, unknown>)[key];
        if (key === 'bind') return (...args: unknown[]) => wrap((value as (...a: unknown[]) => object).apply(target, args), text);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
      sql.set(wrapped, text);
      raw.set(wrapped, statement);
      return wrapped;
    };
    let fault: 'ack' | 'lost' = 'ack';
    let dead = false;
    const faulty = { prepare: (text: string) => wrap(db.prepare(text), text), batch: async (statements: object[]) => {
      if (dead) throw new Error('process lost');
      const commit = statements.some((statement) => sql.get(statement)?.startsWith('INSERT INTO session_chunks'));
      if (commit && fault === 'lost') { dead = true; throw new Error('process lost'); }
      const results = await db.batch(statements.map((statement) => raw.get(statement) ?? statement) as never);
      if (commit) throw new Error('commit answer lost');
      return results;
    } } as unknown as RelationalStore;
    const t0 = Date.now();
    await expect(publishDocuments({ db: faulty, blobs }, t0, limits())).rejects.toThrow('commit answer lost');
    const live = async () => (await readPage({ db, blobs }, 'project', 'ack', uuid(20), 0))!.map((record) => record.k);
    expect(await live(), name).toEqual(['prompt', 'reply']);

    await captureDocumentSession(db, 'project', 'ack', { blobs, idOffset: 100 });
    fault = 'lost';
    await expect(publishDocuments({ db: faulty, blobs }, t0 + 1, limits())).rejects.toThrow('process lost');
    expect(Number((await one(db, `SELECT COUNT(*) n FROM registered_content_proofs p WHERE p.source_kind='document'
      AND NOT EXISTS (SELECT 1 FROM session_chunks c WHERE c.source_id=p.source_id)`))!.n), name).toBeGreaterThan(0);
    await publishDocuments({ db, blobs }, t0 + RETIRED_OBJECT_GRACE_MS + 2, limits());
    await publishDocuments({ db, blobs }, t0 + 2 * RETIRED_OBJECT_GRACE_MS + 4, limits());
    expect(await live(), name).toEqual(['prompt', 'reply']);
    expect(await one(db, `SELECT COUNT(*) n FROM registered_content_proofs p WHERE p.source_kind='document'
      AND NOT EXISTS (SELECT 1 FROM session_chunks c WHERE c.source_id=p.source_id)`), name).toEqual({ n: 0 });
    expect(await one(db, `SELECT COUNT(*) n FROM retired_objects`), name).toEqual({ n: 0 });
  });
});

/** A published codex session of `turns` turns, one large reply each, with its prompts' locators cleared as a document written before them. */
async function unlocated(db: RelationalStore, session: string, turns: number) {
  const t0 = Date.now() - 2 * 60 * MIN, blobs = memoryBlobStore();
  let text = '';
  for (let i = 0; i < turns; i += 1) text += user(`turn-${i}`, `step ${i}`) + reply('x'.repeat(240_000));
  const env = await captureDocumentTranscript(db, blobs, session, `tx_${[...session].map((c) => c.charCodeAt(0).toString(16)).join('').padEnd(32, '0').slice(0, 32)}`, text, t0, 0, 'codex');
  await publishDocuments(env, t0 + 11 * MIN, limits());
  const pages = (await db.prepare(`SELECT owner,page FROM session_pages WHERE session_id=?`).bind(session).all<{ owner: string; page: number }>()).results;
  const expected: Record<string, number> = {};
  for (const at of pages) for (const record of (await readPage(env, 'project', session, at.owner, at.page))!) if (record.k === 'prompt') expected[record.id] = at.page;
  await db.prepare(`UPDATE session_prompts SET page=NULL WHERE session_id=?`).bind(session).run();
  await queueLocatorRepair(db);
  return { env, blobs, expected, at: t0 + 11 * MIN };
}

test('a document written before page locators has every prompt located by publisher wakes, each reading a bounded share', async () => {
  await withDocumentStores(async (db, name) => {
    const { env, blobs, expected, at } = await unlocated(db, 'session', 20);
    const get = blobs.get.bind(blobs);
    let gets = 0;
    blobs.get = async (...args: Parameters<typeof get>) => { gets += 1; return get(...args); };
    const perWake: number[] = [];
    for (let wake = 0; wake < 10; wake += 1) {
      gets = 0;
      const report = await publishDocuments(env, at, limits());
      perWake.push(gets);
      if (!report.more) break;
    }
    const located = Object.fromEntries((await db.prepare(`SELECT prompt_id,page FROM session_prompts WHERE session_id='session'`)
      .all<{ prompt_id: string; page: number }>()).results.map((row) => [row.prompt_id, row.page]));
    expect({ located, wakes: perWake.length > 1, bounded: perWake.every((n) => n <= LOCATE_CHUNKS_PER_WAKE) }, name)
      .toEqual({ located: expected, wakes: true, bounded: true });
  });
});

test('a session whose publication keeps failing backs off and is recorded while another session publishes in the same wake', async () => {
  await withDocumentStores(async (db, name) => {
    const t0 = Date.now() - 2 * 60 * MIN;
    const blobs = memoryBlobStore();
    const first = user('turn-1', 'run the tests') + reply('running');
    const env = await captureDocumentTranscript(db, blobs, 'session', tx, first, t0, 0, 'codex');
    await publishDocuments(env, t0 + MIN, limits());
    await captureDocumentTranscript(db, blobs, 'session', tx, reply('still running'), t0 + 2 * MIN, first.length, 'codex');
    await captureDocumentTranscript(db, blobs, 'other-session', 'tx_abcdef0123456789abcdef0123456789',
      user('other-turn', 'continue') + ran('other-call'), t0 + 2 * MIN, 0, 'codex');

    // The live session's chunk objects can no longer be read, so every pass over it fails by name.
    const lost = new Set((await db.prepare(`SELECT b.generation,c.blob_key FROM session_chunks c JOIN blobs b ON b.project_id=c.project_id AND b.key=c.blob_key
      WHERE c.session_id='session'`).all<{ generation: string | null; blob_key: string }>()).results.map((row) => blobObjectKey('project', row.blob_key, row.generation)));
    const get = blobs.get.bind(blobs);
    blobs.get = async (key, options) => (lost.has(key) ? null : get(key, options));

    const now = t0 + 3 * MIN;
    await publishDocuments(env, now, limits());
    expect(await counters(db, 'other-session'), name).toMatchObject({ prompts: 1, tool_calls: 1 });
    expect(Number((await counters(db, 'session'))!.due_at), name).toBeGreaterThan(now);
    expect(documentPublishFailureFinding((await statusMetadata(db)).documentPublishFailure, now), name)
      .toEqual({ kind: 'document_publish_failed', tone: 'warn', failures: 1, lastFailedAt: now, failure: 'document_object_missing' });
  });
});

/** Drives wake-budget passes over unchanged input: every pass must add to `field` until it reaches `target`. */
async function convergesUnderWakeBudget(env: Pick<ServerEnv, 'db' | 'blobs'>, session: string, at: number, field: 'tool_calls' | 'replies', target: number, name: string) {
  for (let pass = 0, held = Number((await counters(env.db, session))![field]); held < target; pass += 1) {
    expect(pass, name).toBeLessThan(20);
    const measured = measuredContentEnv(env, { statements: WAKE_JOB_STATEMENT_LIMIT, blobCalls: CONTENT_BLOB_LIMIT });
    await publishDocuments(measured.env, at + pass, limits());
    const now = Number((await counters(env.db, session))![field]);
    expect(now, `${name} pass ${pass}`).toBeGreaterThan(held);
    held = now;
  }
  expect((await statusMetadata(env.db)).documentPublishFailure, name).toBeNull();
}

test('queued events with stored bodies commit progress on every wake-budget pass', async () => {
  await withDocumentStores(async (db, name) => {
    const blobs = memoryBlobStore(), t0 = Date.now();
    const issued = await captureDocumentSession(db, 'project', 'queue', { blobs });
    const env = { db, blobs };
    await publishDocuments(env, t0, limits());
    const stored = async (text: string) => {
      const key = await sha256Hex(text), source = crypto.randomUUID();
      await prepareDerivedStream(env, { projectId: 'project', sessionId: 'queue', tokenId: issued.tokenId, sourceKind: 'event', eventId: source, resourceId: source, envelopeHash: source },
        { size: new TextEncoder().encode(text).length, digest: key, stream: () => new Blob([text]).stream() }, t0);
      return key;
    };
    const queue = async (n: number, kind: 'prompt' | 'response', payload: (i: number) => Record<string, unknown>) => {
      for (let i = 0; i < n; i++) {
        const event = envelope({ eventId: uuid(8000 + i + (kind === 'prompt' ? 500 : 0)), sessionId: 'queue', kind, createdAt: t0 + i, payload: payload(i) });
        expect((await ingestEvent(db, { projectId: 'project', machineId: 'machine', tokenId: issued.tokenId, bodyBytes: 1, now: t0 }, event, env)).persisted, name).toBe(true);
      }
    };
    // Later turns fill chunks past the one holding the session's first turn.
    const filler = await stored('later turn '.repeat(20_000));
    await queue(6, 'prompt', (i) => ({ promptId: uuid(9500 + i), origin: 'user', blob: filler }));
    for (let more = true; more;) more = (await publishDocuments(env, t0 + 1, limits())).more;
    expect(Number((await one(db, `SELECT next_chunk n FROM session_documents WHERE session_id='queue'`))!.n), name).toBeGreaterThan(1);

    // Sixty replies to the first turn, each reading a stored body larger than a page: every one rewrites that turn's
    // chunk and adds a body chunk.
    const body = await stored('large queued reply '.repeat(16_000));
    await queue(60, 'response', (i) => ({ responseId: uuid(9000 + i), promptId: uuid(20), blob: body }));
    await convergesUnderWakeBudget(env, 'queue', t0 + 40 * MIN, 'replies', 61, name);
    expect(await one(db, `SELECT COUNT(*) n FROM publish_queue WHERE session_id='queue'`), name).toEqual({ n: 0 });
  });
});

test('a pass that fails while new input arrives leaves the session due', async () => {
  await withDocumentStores(async (db, name) => {
    const blobs = memoryBlobStore(), t0 = Date.now();
    const issued = await captureDocumentSession(db, 'project', 'race', { blobs });
    const env = { db, blobs };
    await publishDocuments(env, t0, limits());
    const enqueue = (i: number) => ingestEvent(db, { projectId: 'project', machineId: 'machine', tokenId: issued.tokenId, bodyBytes: 1, now: t0 + i },
      envelope({ eventId: uuid(10000 + i), sessionId: 'race', kind: 'response', createdAt: t0 + i, payload: { responseId: uuid(11000 + i), promptId: uuid(20), text: 'later' } }), env);
    await enqueue(1);
    // The pass's document read is held while another event is queued, then fails as missing.
    let started!: () => void, release!: () => void;
    const reading = new Promise<void>((resolve) => { started = resolve; }), held = new Promise<void>((resolve) => { release = resolve; });
    const pass = publishDocuments({ db, blobs: { ...blobs, get: async () => { started(); await held; return null; } } }, t0 + 40 * MIN, limits());
    await reading;
    await enqueue(2);
    release();
    await pass;
    expect(documentPublishFailureFinding((await statusMetadata(db)).documentPublishFailure, t0 + 40 * MIN)?.failure, name).toBe('document_object_missing');
    expect((await counters(db, 'race'))!.due_at, name).toBe(0);
  });
});

test('a failed pass leaves the session due when its queued event was consumed and replaced', async () => {
  await withDocumentStores(async (db, name) => {
    const blobs = memoryBlobStore(), t0 = Date.now();
    const issued = await captureDocumentSession(db, 'project', 'aba', { blobs });
    const env = { db, blobs };
    await publishDocuments(env, t0, limits());
    const enqueue = (i: number) => ingestEvent(db, { projectId: 'project', machineId: 'machine', tokenId: issued.tokenId, bodyBytes: 1, now: t0 + i },
      envelope({ eventId: uuid(23000 + i), sessionId: 'aba', kind: 'response', createdAt: t0 + i, payload: { responseId: uuid(24000 + i), promptId: uuid(20), text: 'later' } }), env);
    await enqueue(1);
    // While a pass's document read is held, another pass consumes the queued event and a new one takes its place.
    let started!: () => void, release!: () => void;
    const reading = new Promise<void>((resolve) => { started = resolve; }), held = new Promise<void>((resolve) => { release = resolve; });
    const pass = publishDocuments({ db, blobs: { ...blobs, get: async () => { started(); await held; return null; } } }, t0 + 40 * MIN, limits());
    await reading;
    await publishDocuments(env, t0 + 40 * MIN + 1, limits());
    await enqueue(2);
    release();
    await pass;
    expect(await one(db, `SELECT COUNT(*) n FROM publish_queue WHERE session_id='aba'`), name).toEqual({ n: 1 });
    expect((await counters(db, 'aba'))!.due_at, name).toBe(0);
  });
});
