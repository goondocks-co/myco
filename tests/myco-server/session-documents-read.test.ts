import { openPublication } from '@myco-server-worker/db/documents/open.js';
import { readFileSync } from 'node:fs';
import { expect, test } from 'bun:test';
import type { ContentStore, PreparedStatement, RelationalStore } from '@myco-server-worker/core/adapters.js';
import { publishDocuments } from '@myco-server-worker/ingest/publish.js';
import { measuredContentEnv } from '@myco-server-worker/core/content-budget.js';
import { listCatalogTurns } from '@myco-server-worker/read/document-catalog.js';
import { documentPromptTools, documentTurnCollection, documentTurnDetail, documentUnplacedRecords } from '@myco-server-worker/content/session-turns.js';
import { DocumentBatch } from '@myco-server-worker/ingest/document-batch.js';
import { readDirectory } from '@myco-server-worker/content/document-reader.js';
import type { DocRecord } from '@myco-server-worker/content/document.js';
import { documentBody } from '@myco-server-worker/content/session-pages.js';
import { sessionFamily, type SessionFamily } from '@myco-server-worker/read/family.js';
import {
  sessions_listSessionSummaries as listSessionSummaries,
  sessions_getSession as getSession,
} from '@myco-server-worker/read/catalog/sessions.js';
import {
  hook_placement_listUnplacedHookRecords as listUnplacedHookRecords,
} from '@myco-server-worker/read/catalog/hook-placement.js';
import { searchWords as searchProject } from './helpers/search-fixture.js';
import { captureDocumentTranscript, withDocumentStores } from './helpers/document-stores.js';
import { unmasked } from './helpers/d1.js';
import { memoryBlobStore, uuid } from './helpers/fixtures.js';
import { cardRun, DAY, NOW } from './helpers/learning-stages.js';
import { asOwnerPost, LINKED_SUB, OWNER_ENV } from './helpers/owner.js';
import worker from '@myco-server-worker/index.js';
import { sha256HexOf } from '@myco-server-worker/hash.js';
import { prepareDerivedStream } from '@myco-server-worker/core/registered-content.js';
import { createBackup } from '@myco-server-worker/core/backup.js';
import { activity_activityFeed as activityFeed } from '@myco-server-worker/read/catalog/activity.js';
import { projectStatistics } from '@myco-server-worker/db/sessions/statistics.js';

const MIN = 60_000;
const scope = { projectId: 'project' };
const item = (type: string, payload: Record<string, unknown>) => JSON.stringify({ type, payload }) + '\n';
const user = (turn: string, text: string) =>
  item('turn_context', { turn_id: turn }) + item('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const reply = (text: string) => item('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const call = (id: string, name: string, args: Record<string, unknown>) =>
  item('response_item', { type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });
const output = (id: string, text: string) => item('response_item', { type: 'function_call_output', call_id: id, output: text });
const limits = () => ({ calls: 500, deadline: Date.now() + 60_000, clock: Date.now });

test('a registered transcript leaves activity after an empty publication and returns when appended bytes contain a turn', async () => {
  await withDocumentStores(async (db, name) => {
    const at = Date.now() - 60 * MIN;
    const transcript = 'tx_' + 'e'.repeat(32);
    const header = item('session_meta', { id: 'fixture' });
    const blobs = memoryBlobStore();
    const env = await captureDocumentTranscript(db, blobs, 'empty', transcript, header, at, 0, 'codex');
    const activity = async () => (await activityFeed(db, scope))!.items.map(item => item.id);
    expect(await activity(), name).toEqual(['empty']);
    await publishDocuments(env, at + 11 * MIN, limits());
    expect(await activity(), name).toEqual([]);
    expect(await projectStatistics(db, scope.projectId, at), name).toMatchObject({ sessions: 0, openSessions: 0, sessionsLast7d: 0, lastActivityAt: null });
    expect(await getSession(db, scope, 'empty', at), name).toMatchObject({ sessionId: 'empty', title: null });
    expect(await listCatalogTurns(db, scope, 'empty', { origins: ['user'] }), name).toMatchObject({ rows: [] });
    await captureDocumentTranscript(db, blobs, 'empty', transcript, user('turn', 'a later turn'), at + MIN, header.length, 'codex');
    await publishDocuments(env, at + 12 * MIN, limits());
    expect(await activity(), name).toEqual(['empty']);
    expect(await projectStatistics(db, scope.projectId, at + MIN), name).toMatchObject({ sessions: 1, prompts: 1, lastActivityAt: at + MIN });
  });
});

/** Attachments `<session>-001…` on a prompt, all at `from`. */
const attach = (db: RelationalStore, session: string, prompt: string, n: number, from: number) => db.prepare(`INSERT INTO attachments(project_id,attachment_id,session_id,prompt_id,event_id,blob_key,media_type,byte_size,created_at,token_id,received_at)
  SELECT 'project',?1||printf('-%03d',value),?1,?2,event_id,'key','text/plain',1,?3,token_id,1 FROM json_each(?4) CROSS JOIN (SELECT event_id,token_id FROM events LIMIT 1)`)
  .bind(session, prompt, from, JSON.stringify(Array.from({ length: n }, (_, i) => i + 1))).run();

/** Places records into a session's live document as a publisher pass would. */
async function place(env: ContentStore, session: string, records: DocRecord[]) {
  const db = env.db;
  const { docs: [doc] } = await openPublication(db, 'project', session, Date.now());
  const batch = new DocumentBatch(env, 'project', session, doc!);
  await batch.open();
  await batch.place(records, null);
  await batch.commit(true, 'live', Date.now(), () => ({ sql: '1', params: [] }), () => ({ before: [], after: [batch.catalogStatement(Date.now())] }));
}

/** A codex session of `turns` turns, published: the first turn calls a tool whose input is larger than a page. */
async function published(db: RelationalStore, session: string, tx: string, turns: number, blobs = memoryBlobStore(), opening = '') {
  const t0 = Date.now() - 2 * 60 * MIN;
  let text = opening + user('turn-0', 'run the tests') + reply('running') + call('c1', 'shell', { command: 'npm test', env: 'x'.repeat(300_000) }) + output('c1', 'ok');
  for (let i = 1; i < turns; i += 1) text += user(`turn-${i}`, `step ${i}`) + reply(`done ${i}`) + (i === 1 ? call('c2', 'shell', { command: 'ls' }) : '');
  const env = await captureDocumentTranscript(db, blobs, session, tx, text, t0, 0, 'codex');
  await publishDocuments(env, t0 + 11 * MIN, limits());
  return { ...env, blobs } as ContentStore;
}

test('a newer record leaves the turn readable but refuses complete source and restore', async () => {
  await withDocumentStores(async db => {
    const turn = uuid(802);
    const run = await cardRun(db, [{ id: turn, text: 'run the tests', at: NOW - DAY, replies: ['Keep the guard in the writer because callers race.'] }]);
    const directory = (await readDirectory(db, 'project', 'long'))!;
    const row = directory.chunks.get(directory.pages[0]!.chunk_no)!;
    const original = run.bindings.BUCKET.objects.get(row.object_key!)!.bytes;
    const lines = new TextDecoder().decode(Bun.gunzipSync(original.slice())).split('\n');
    lines.splice(3, 0, JSON.stringify({ k: 'annotation', text: 'future material' }));
    const bytes = new Uint8Array(Bun.gzipSync(lines.join('\n')));
    const digest = await sha256HexOf(bytes);
    const tokenId = (await getSession(db, scope, 'long', NOW))!.createdByTokenId;
    await prepareDerivedStream(run.env, { projectId: 'project', sessionId: 'long', tokenId, sourceKind: 'document',
      eventId: digest, resourceId: digest, envelopeHash: digest }, { size: bytes.length, digest, stream: () => new Blob([bytes]).stream() }, NOW);
    const useChunk = (key: string, size: number, source: string) => db.prepare(
      "UPDATE session_chunks SET blob_key=?, bytes=?, source_id=? WHERE project_id='project' AND session_id='long' AND generation=? AND chunk_no=?"
    ).bind(key, size, source, directory.generation, row.chunk_no).run();
    await useChunk(digest, bytes.length, digest);

    expect(await documentTurnDetail(run.env, scope, 'long', turn)).toMatchObject({
      prompt: { text: 'run the tests' }, responses: [{ text: 'Keep the guard in the writer because callers race.' }],
      skippedRecords: [{ kind: 'unknown', text: 'annotation', owner: turn, page: 0, position: 1 }],
    });
    expect((await run.material()).turns).toMatchObject([{ complete: false }]);
    const raw = await run.raw({ op: 'get', turn_key: turn });
    expect(JSON.parse(raw.content[0]!.text)).toMatchObject({ code: 'turn_source_partial', error: expect.stringContaining('document_record_kind_unknown') });

    await db.prepare("UPDATE members SET github_id=? WHERE id='mem_worker'").bind(LINKED_SUB).run();
    const backup = await createBackup(db, run.env.blobs, { producer: 'test', now: NOW });
    await useChunk(row.blob_key, row.bytes, row.source_id);
    const preview = await worker.fetch(await asOwnerPost(db, `/api/backups/${backup.id}/restore-preview`, {}), { ...run.bindings, ...OWNER_ENV });
    expect({ status: preview.status, body: await preview.json() }).toEqual({ status: 409, body: {
      error: 'document_record_kind_unknown', message: expect.stringContaining('Update the server, then restore again.'),
    } });
  });
});

test('a published session reads its turns, a turn with its tools and their full input, and its activity from the document', async () => {
  await withDocumentStores(async (db, name) => (async () => {
    // A call before the first prompt belongs to no turn.
    const env = await published(db, 'session', 'tx_' + 'a'.repeat(32), 2, memoryBlobStore(), call('c0', 'shell', { command: 'pwd' }));
    const turns = await listCatalogTurns(db, scope, 'session', { origins: ['user'] });
    expect(turns.rows.map((row) => [row.preview, row.toolCallCount, row.responseCount]), name).toEqual([['run the tests', 1, 1], ['step 1', 1, 1]]);

    const first = turns.rows[0]!.promptId;
    const detail = (await documentTurnDetail(env, scope, 'session', first))!;
    expect(detail.prompt.text, name).toBe('run the tests');
    await db.prepare(`INSERT INTO spores(project_id,id,agent_id,observation_type,content,importance,created_at)
      VALUES('project','a','user','decision','the selector reads relevance',5,1)`).run();
    await db.prepare(`INSERT INTO spore_injections(project_id,session_id,id,prompt_id,prompt_hash,spore_ids,created_at)
      VALUES('project','session','receipt',?,'hash','["a"]',1)`).bind(first).run();
    expect((await documentTurnDetail(env, scope, 'session', first))!.injection, name).toBeNull();
    await db.prepare(`UPDATE spore_injections SET delivered_at=created_at,delivered_prompt_id=prompt_id
      WHERE project_id='project' AND session_id='session'`).run();
    expect((await documentTurnDetail(env, scope, 'session', first))!.injection, name).toEqual({
      sporeIds: ['a'], planIds: [], createdAt: 1, plans: [],
      spores: [{ id: 'a', observationType: 'decision', preview: 'the selector reads relevance' }],
    });
    expect(detail.responses.map((row) => row.text), name).toEqual(['running']);
    expect(detail.tools, name).toMatchObject({ total: 1, failed: 0, byTool: [{ toolName: 'shell', count: 1 }] });

    const tools = await documentPromptTools(env, scope, 'session', first, undefined);
    if (tools === null || tools === 'stale') throw new Error('tool page missing');
    const shell = tools.rows[0]!;
    expect(shell, name).toMatchObject({ toolName: 'shell', inputTruncated: true, outputPreview: 'ok', success: true, outcome: 'succeeded' });
    expect(shell.inputBlobKey, name).not.toBeNull();
    const input = await documentBody(env, 'project', 'session', 'tool-input', shell.toolCallId, shell.locator);
    expect(typeof input === 'string' && input.length > 300_000 && JSON.parse(input).command === 'npm test', name).toBe(true);
    expect(await documentBody(env, 'project', 'session', 'tool-input', shell.toolCallId, { ...shell.locator, generation: shell.locator.generation + 1 }), name).toBe('stale');

    expect((await sessionFamily(unmasked(db), scope, 'session', { quietBefore: null }) as SessionFamily).children, name).toEqual([]);
    const unplaced = await documentUnplacedRecords(env, scope, 'session', undefined);
    if (unplaced === null || unplaced === 'stale') throw new Error('unplaced records missing');
    expect(unplaced.rows.map((row) => [row.kind, row.label, row.failed]), name).toEqual([['tool', 'shell', false]]);

    // Hook records are placed by the prompts the document holds.
    for (const [id, prompt] of [['placed', first], ['unplaced', 'absent']] as const) {
      await db.prepare(`INSERT INTO attachments(project_id,attachment_id,session_id,prompt_id,event_id,blob_key,media_type,byte_size,created_at,token_id,received_at)
        SELECT 'project',?,'session',?,event_id,'key','text/plain',1,1,token_id,1 FROM events LIMIT 1`).bind(id, prompt).run();
    }
    expect((await documentTurnDetail(env, scope, 'session', first))!.attachments.map((row) => row.attachmentId), name).toEqual(['placed']);
    expect((await listUnplacedHookRecords(unmasked(db), scope, 'session', {})).rows.map((row) => row.id), name).toContain('unplaced');
    // A collection past its first page continues from the first row that page did not show.
    await attach(db, 'session', first, 51, 1);
    const opened = (await documentTurnDetail(env, scope, 'session', first))!;
    const rest = await documentTurnCollection(env, scope, 'session', first, 'attachments', opened.cursors.attachments!);
    expect([...opened.attachments, ...(rest as { rows: readonly unknown[] }).rows].length, name).toBe(52);

    // The session list labels and counts the session from its catalog row; a card answers a prompt search with its turn.
    const listed = (await listSessionSummaries(db, scope, {}, Date.now())).rows.find((row) => row.sessionId === 'session')!;
    expect([listed.label, listed.promptCount, listed.toolCallCount], name).toEqual(['run the tests', 2, 3]);
    await db.prepare(`UPDATE turn_cards SET state='carded',card='Ran the flaky suite twice' WHERE project_id='project' AND session_id='session' AND turn_key=?`).bind(first).run();
    const hits = await searchProject(db, scope, { query: 'flaky', type: 'card', session_id: 'session', mode: 'fts' });
    expect(hits.hits.map((hit) => [hit.id, hit.turn?.prompt_id, hit.turn?.preview]), name).toEqual([[first, first, 'run the tests']]);

    // A steering prompt past the turn's first pages arrives with the children's continuation.
    await place(env, 'session', [...Array.from({ length: 6 }, (_, i): DocRecord => ({ k: 'reply', id: `large-${i}`, prompt_id: first, text: 'x'.repeat(240_000), created_at: 100 + i })),
      { k: 'prompt', id: 'late-child', prompt_id: null, parent_prompt_id: first, text: 'late steering', origin: 'user', created_at: 110 } as DocRecord]);
    const long = (await documentTurnDetail(env, scope, 'session', first))!;
    const steering = await documentTurnCollection(env, scope, 'session', first, 'children', long.cursors.children!);
    expect((steering as { rows: readonly { prompt: { promptId: string } }[] }).rows.map((row) => row.prompt.promptId), name).toEqual(['late-child']);
    // A steering prompt opens from its own page, at the same cost after 6 large replies as after 40.
    const openCost = async (id: string) => {
      const measured = measuredContentEnv(env, { statements: 10_000, blobCalls: 10_000 });
      const found = (await documentTurnDetail(measured.env, scope, 'session', id))?.prompt.promptId;
      return { found: found === id, statements: measured.usage.statements, blobCalls: measured.usage.blobCalls };
    };
    const afterSix = await openCost('late-child');
    await place(env, 'session', [...Array.from({ length: 34 }, (_, i): DocRecord => ({ k: 'reply', id: `later-${i}`, prompt_id: first, text: 'x'.repeat(240_000), created_at: 200 + i })),
      { k: 'prompt', id: 'later-child', prompt_id: null, parent_prompt_id: first, text: 'later steering', origin: 'user', created_at: 250 } as DocRecord]);
    expect([afterSix, await openCost('later-child')], name).toEqual([{ ...afterSix, found: true }, afterSix]);

    // A turn lasts from its first record to its last, whatever kind its last record is and whichever page holds it.
    const promptAt = (await documentTurnDetail(env, scope, 'session', first))!.prompt.createdAt;
    await place(env, 'session', [{ k: 'tool', id: 'closing-call', prompt_id: first, tool_name: 'shell', success: 1, created_at: promptAt + 34 * MIN } as DocRecord]);
    expect((await documentTurnDetail(env, scope, 'session', first))!.metrics?.durationMs, name).toBe(34 * MIN);
  })());
});

test('the session page and its list row read the same statements and rows whatever the session holds', async () => {
  await withDocumentStores(async (db, name) => {
    const statements = async (env: ContentStore, session: string, attachments: number) => {
      const measured = measuredContentEnv(env, { statements: 10_000, blobCalls: 10_000 });
      let rows = 0;
      const own = new WeakMap<PreparedStatement, PreparedStatement>();
      const counted = (statement: PreparedStatement): PreparedStatement => {
        const wrapped = {
          bind: (...values: unknown[]) => counted(statement.bind(...values)),
          first: async <T,>() => { const row = await statement.first<T>(); if (row !== null) rows += 1; return row; },
          all: async <T,>() => { const result = await statement.all<T>(); rows += result.results.length; return result; },
          run: () => statement.run(),
        } as PreparedStatement;
        own.set(wrapped, statement);
        return wrapped;
      };
      const store = { ...measured.env.db, prepare: (sql: string) => counted(measured.env.db.prepare(sql)),
        batch: async (batch: PreparedStatement[]) => {
          const results = await measured.env.db.batch(batch.map((statement) => own.get(statement) ?? statement));
          for (const result of results) rows += result.results.length;
          return results;
        } } as RelationalStore;
      const turns = await listCatalogTurns(store, scope, session, { origins: ['user'], limit: 5 });
      await attach(env.db, session, turns.rows[0]!.promptId, attachments, 0);
      await documentTurnDetail({ ...measured.env, db: store }, scope, session, turns.rows[0]!.promptId);
      await listSessionSummaries(store, scope, { sessionId: session }, Date.now());
      return { statements: measured.usage.statements, blobCalls: measured.usage.blobCalls, rows, turns: turns.rows.length };
    };
    const blobs = memoryBlobStore();
    // Each session's list row and opening turn, whose attachments share one time and run past one page, cost the same however much either holds.
    const small = await statements(await published(db, 'small', 'tx_' + 'b'.repeat(32), 6, blobs), 'small', 51);
    const large = await statements(await published(db, 'large', 'tx_' + 'c'.repeat(32), 40, blobs), 'large', 120);
    expect(large, name).toEqual({ ...small, turns: 5 });
  });
});


test('quiet completed capture fixtures have an end from their last recorded activity', async () => {
  await withDocumentStores(async (db, name) => {
    const at = Date.now() - 4 * 60 * MIN;
    for (const [agent, fixture] of [['claude-code', 'claude'], ['codex', 'codex'], ['cursor', 'cursor'], ['opencode', 'opencode'], ['copilot', 'copilot'], ['antigravity', 'antigravity'], ['pi', 'pi'], ['cline', 'cline']]) {
      const text = readFileSync(new URL(`../fixtures/${fixture}-parse-basic.jsonl`, import.meta.url), 'utf8');
      const env = await captureDocumentTranscript(db, memoryBlobStore(), agent!, `tx_${crypto.randomUUID().replaceAll('-', '')}`, text, at, 0, agent);
      await publishDocuments(env, at + 11 * MIN, limits());
      const session = await getSession(db, scope, agent!, Date.now(), Date.now() - 2 * 60 * MIN);
      expect(session?.endedAt, `${name}: ${agent}`).toBeLessThanOrEqual(at);
      expect(session, `${name}: ${agent}`).toMatchObject({ live: false, endedAt: expect.any(Number) });
    }
  });
});
