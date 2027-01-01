import { openPublication } from '@myco-server-worker/db/documents/open.js';
import { expect, it } from 'bun:test';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { publishDocuments } from './helpers/capture.js';
import { processedBody } from '@myco-server-worker/read/processed.js';
import { documentTurn } from '@myco-server-worker/content/turn-material.js';
import { SessionDocument } from '@myco-server-worker/content/session-pages.js';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { buildCardInput } from '@myco-server-worker/core/learning-stages.js';
import { captureDocumentSession, captureDocumentTranscript } from './helpers/document-stores.js';
import { DocumentBatch, DocumentPassFull, PASS_CLOSING_STATEMENTS } from '@myco-server-worker/ingest/document-batch.js';
import type { DocRecord } from '@myco-server-worker/content/document.js';
import { CONTENT_BLOB_LIMIT, CONTENT_WAKE_JOB_RESERVE, measuredContentEnv } from '@myco-server-worker/core/content-budget.js';
import { WAKE_JOB_STATEMENT_LIMIT } from '@myco-server-worker/core/tick.js';
import { documentRecord } from '@myco-server-worker/content/document-records.js';
import { withDocumentStores } from './helpers/document-stores.js';
import { memoryBlobStore, uuid } from './helpers/fixtures.js';
const MIN = 60_000;
const item = (type: string, payload: Record<string, unknown>) => JSON.stringify({ type, payload }) + '\n';
const user = (turn: string, text: string) =>
  item('turn_context', { turn_id: turn }) + item('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const reply = (text: string) => item('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });

it('the publisher settles cards, keeps transcript plans canonical and reopens a resumed session', async () => {
  await withDocumentStores(async (db, name) => (async () => {
    const t0 = Date.now() - 2 * 60 * MIN;
    await settingsWriter(db).setLeaf('agent.scheduled_tasks_enabled', true, 'owner', t0);
    const blobs = memoryBlobStore();
    const text = user('turn-0', 'Plan the release') + reply('<proposed_plan>\n# Ship the release\nTag, then publish.\n</proposed_plan>') + user('turn-1', 'continue');
    const env = await captureDocumentTranscript(db, blobs, 'session', 'tx_' + 'a'.repeat(32), text, t0, 0, 'codex');
    await db.prepare(`UPDATE sessions SET ended_at = ? WHERE project_id = 'project' AND session_id = 'session'`).bind(t0 - 1).run();
    await publishDocuments(env, t0 + 11 * MIN, { calls: 500, deadline: Date.now() + 60_000, clock: Date.now });

    const turns = await db.prepare(`SELECT p.prompt_id, c.state, c.signal_reason, c.due_at IS NOT NULL AS due FROM session_prompts p
      JOIN turn_cards c ON c.project_id = p.project_id AND c.session_id = p.session_id AND c.turn_key = p.prompt_id
      WHERE p.session_id = 'session' AND p.turn_key = p.prompt_id ORDER BY p.preview`).all<{ prompt_id: string; state: string; signal_reason: string | null; due: number }>();
    // A turn holding a plan waits for a model; a mechanical one is carded by rule.
    expect(turns.results.map((row) => [row.state, row.signal_reason, row.due]), name).toEqual([['pending', null, 1], ['carded', 'no_human_text', 0]]);
    expect(await buildCardInput({ db }, 'project', 'session', t0 + 11 * MIN), name).toBeNull();
    expect((await buildCardInput({ db }, 'project', 'session', t0 + 120 * MIN))?.counts, name).toEqual({ turns: 1 });
    expect(await db.prepare(`SELECT title, content, status FROM plans WHERE session_id = 'session'`).all(), name)
      .toMatchObject({ results: [{ title: 'Ship the release', content: expect.stringContaining('Tag, then publish.'), status: 'active' }] });
    expect(await db.prepare(`SELECT ended_at FROM sessions WHERE session_id = 'session'`).first(), name).toEqual({ ended_at: null });
  })());
});

it('a transcript plan larger than a page preview keeps its whole body in the canonical plan', async () => {
  await withDocumentStores(async (db, name) => (async () => {
    const t0 = Date.now() - 2 * 60 * MIN;
    const blobs = memoryBlobStore();
    const body = `# Ship the release\n${'step '.repeat(60_000)}last step`;
    const text = user('turn-0', 'Plan the release') + reply(`<proposed_plan>\n${body}\n</proposed_plan>`) + user('turn-1', 'continue');
    const env = await captureDocumentTranscript(db, blobs, 'session', 'tx_' + 'c'.repeat(32), text, t0, 0, 'codex');
    await publishDocuments(env, t0 + 11 * MIN, { calls: 500, deadline: Date.now() + 60_000, clock: Date.now });

    const plan = (await db.prepare(`SELECT plan_key, content, blob_key, content_hash FROM plans WHERE session_id = 'session'`)
      .first<{ plan_key: string; content: string | null; blob_key: string | null; content_hash: string }>())!;
    expect({ content: plan.content, digest: plan.blob_key === plan.content_hash }, name).toEqual({ content: null, digest: true });
    expect(await db.prepare(`SELECT kind FROM processed_resources WHERE resource_id = ? AND blob_key = ?`).bind(plan.plan_key, plan.blob_key).first(), name)
      .toEqual({ kind: 'plan' });
    const read = await processedBody({ db, blobs }, { projectId: 'project' }, 'plan', plan.plan_key);
    expect({ length: read?.length, end: read?.endsWith('last step') }, name).toEqual({ length: body.length, end: true });
  })());
});

it('a refused placement leaves no transcript plan and no reopened session in the commit that follows it', async () => {
  await withDocumentStores(async (db, name) => (async () => {
    const t0 = Date.now() - 2 * 60 * MIN;
    const blobs = memoryBlobStore();
    await captureDocumentSession(db, 'project', 'undone', { blobs });
    await publishDocuments({ db, blobs }, t0, { calls: 500, deadline: Date.now() + 60_000, clock: Date.now });
    await db.prepare(`UPDATE sessions SET ended_at = ? WHERE project_id = 'project' AND session_id = 'undone'`).bind(t0 + 1).run();
    const measured = measuredContentEnv({ db, blobs }, { statements: WAKE_JOB_STATEMENT_LIMIT, blobCalls: CONTENT_BLOB_LIMIT });
    const { docs: [doc] } = await openPublication(db, 'project', 'undone', t0);
    const batch = new DocumentBatch(measured.env, 'project', 'undone', doc!, []);
    await batch.open();
    batch.admitted = true;
    // A transcript's plan and a user prompt after the end, placed when the pass can pay its closing but no chunk version.
    const at = t0 + 40 * MIN;
    measured.usage.statements = WAKE_JOB_STATEMENT_LIMIT - CONTENT_WAKE_JOB_RESERVE - PASS_CLOSING_STATEMENTS;
    await expect(batch.place([
      documentRecord('plan', { planKey: 'transcript-plan', title: 'Plan', content: 'steps' }, at, { received_at: at }, [])!,
      documentRecord('prompt', { promptId: uuid(900), text: 'later', origin: 'user' }, at, { received_at: at }, [])!,
    ], null)).rejects.toBeInstanceOf(DocumentPassFull);
    measured.usage.statements = 0;
    await batch.place([documentRecord('response', { responseId: uuid(901), promptId: uuid(20), text: 'short' }, at, { received_at: at }, [])!], null);
    await batch.commit(true, 'live', at, () => ({ sql: '1', params: [] }), () => ({ before: [], after: [batch.catalogStatement(at)] }));
    expect(await db.prepare(`SELECT replies, user_prompts FROM session_documents WHERE session_id = 'undone'`).first(), name)
      .toEqual({ replies: 2, user_prompts: 1 });
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM plans WHERE plan_key = 'transcript-plan'`).first(), name).toEqual({ n: 0 });
    expect(await db.prepare(`SELECT ended_at FROM sessions WHERE session_id = 'undone'`).first(), name).toEqual({ ended_at: t0 + 1 });
  })());
});

it('a turn past the page budget is never carded by rule, and falls due with its tail', async () => {
  await withDocumentStores(async (db, name) => (async () => {
    const t0 = Date.now() - 2 * 60 * MIN;
    const line = (value: Record<string, unknown>, at: number) => JSON.stringify({ ...value, timestamp: new Date(at).toISOString() }) + '\n';
    const call = (id: string, tool: string, input: Record<string, unknown>, result: string, failed: boolean, at: number) =>
      line({ type: 'assistant', uuid: `c-${id}`, message: { id: `m-${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name: tool, input }] } }, at)
      + line({ type: 'user', uuid: `r-${id}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: result, ...(failed ? { is_error: true } : {}) }] } }, at + 1);
    const write = (i: number) => call(`write-${i}`, 'Write', { path: `notes-${i}.md`, content: `${i}`.repeat(240_000) }, 'written', false, t0 + 2 * i + 1);
    const failure = (at: number) => call('bash-1', 'Bash', { command: 'make release' }, 'release failed: tag exists', true, at);
    // Each large write fills a page: after six of them the failed call sits on the last page, and after four of them it
    // sits between the pages read at the turn's head and its last page.
    const cases = {
      last: [0, 1, 2, 3, 4, 5].map(write).join('') + failure(t0 + 20),
      middle: [0, 1, 2, 3].map(write).join('') + failure(t0 + 9) + [4, 5, 6].map(write).join(''),
    };
    for (const [where, turn] of Object.entries(cases)) {
      const session = `session-${where}`;
      const text = line({ type: 'user', uuid: `u-0-${where}`, message: { role: 'user', content: 'continue' } }, t0) + turn
        + line({ type: 'user', uuid: `u-1-${where}`, message: { role: 'user', content: 'Ship the release' } }, t0 + 30);
      const env = await captureDocumentTranscript(db, memoryBlobStore(), session, 'tx_' + (where === 'last' ? 'b' : 'd').repeat(32), text, t0, 0, 'claude-code');
      for (let wake = 0; wake < 4; wake++) await publishDocuments(env, t0 + 11 * MIN, { calls: 500, deadline: Date.now() + 60_000, clock: Date.now });

      expect(await db.prepare(`SELECT failed_tools FROM session_documents WHERE session_id = ?`).bind(session).first(), name).toEqual({ failed_tools: 1 });
      const [first] = (await db.prepare(`SELECT p.prompt_id, c.state, c.due_at IS NOT NULL AS due FROM session_prompts p
        JOIN turn_cards c ON c.project_id = p.project_id AND c.session_id = p.session_id AND c.turn_key = p.prompt_id
        WHERE p.session_id = ? AND p.turn_key = p.prompt_id AND p.preview='continue'`).bind(session)
        .all<{ prompt_id: string; state: string; due: number }>()).results;
      expect({ where, state: first!.state, due: first!.due }, name).toEqual({ where, state: 'pending', due: 1 });
      const read = (await documentTurn(env, 'project', session, first!.prompt_id))!;
      expect({ where, complete: read.complete }, name).toEqual({ where, complete: false });
      // The model's material is read at the turn's head and its last page.
      if (where === 'last') expect(read.input.tools.filter((tool) => !tool.success).map((tool) => tool.errorMessage), name).toEqual(['release failed: tag exists']);
    }

    // A turn whose six pages sit in six chunks, between another turn's pages, costs four page GETs: three at its head
    // and its last page.
    const blobs = memoryBlobStore(), env = { db, blobs };
    await captureDocumentSession(db, 'project', 'session-chunked', { idOffset: 9000 });
    await publishDocuments(env, Date.now(), { calls: 500, deadline: Date.now() + 60_000, clock: Date.now });
    const at = Date.now(), records: DocRecord[] = [{ k: 'prompt', id: 'chunked-turn', prompt_id: null, created_at: at, text: 'continue', origin: 'user', parent_prompt_id: null }];
    for (let i = 0; i < 6; i++) {
      records.push({ k: 'reply', id: `chunked-reply-${i}`, prompt_id: 'chunked-turn', created_at: at + 1 + i * 10, text: `${i}`.repeat(240_000) });
      records.push({ k: 'prompt', id: `other-${i}`, prompt_id: null, created_at: at + 2 + i * 10, text: 'interleaved turn', origin: 'user', parent_prompt_id: null });
      for (let j = 0; j < 4; j++) records.push({ k: 'reply', id: `other-reply-${i}-${j}`, prompt_id: `other-${i}`, created_at: at + 3 + i * 10 + j, text: `${j}`.repeat(240_000) });
    }
    await placeRecords(env, 'session-chunked', records);
    expect((await db.prepare(`SELECT COUNT(DISTINCT chunk_no) AS chunks FROM session_pages WHERE session_id = 'session-chunked' AND owner = 'chunked-turn'`)
      .first<{ chunks: number }>())!.chunks, name).toBe(6);
    const document = (await SessionDocument.open(env, 'project', 'session-chunked'))!;
    expect({ complete: (await documentTurn(env, 'project', 'session-chunked', 'chunked-turn', document))!.complete, gets: document.gets }, name)
      .toEqual({ complete: false, gets: 4 });
  })());
});

/** Places records into a live session's document through the shared batch, as the publisher commits them. */
async function placeRecords(env: { db: RelationalStore; blobs: ReturnType<typeof memoryBlobStore> }, sessionId: string, records: DocRecord[]): Promise<void> {
  const { db } = env;
  const { docs: [doc] } = await openPublication(db, 'project', sessionId, Date.now());
  const batch = new DocumentBatch(env, 'project', sessionId, doc!, []);
  await batch.open();
  await batch.place(records, null);
  await batch.commit(batch.writer.changed, 'live', Date.now(), () => ({ sql: '1', params: [] }), () => ({ before: [], after: [batch.catalogStatement(Date.now())] }));
}
