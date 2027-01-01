import { afterAll, beforeAll, expect, it } from 'bun:test';
import { type CardMaterial, cardWriteStatement } from '@myco-server-worker/core/turn-cards.js';
import { MATERIAL_CHANGED, MATERIAL_UNREAD, materialRead } from '@myco-server-worker/core/material-pages.js';
import { trimTurn } from '@myco-server-worker/core/turn-card-rules.js';
import { buildLearningAssignment, readLearningStatus, learningStatusLine } from '@myco-server-worker/core/learning-sessions.js';
import { liveChunk } from '@myco-server-worker/db/documents/live-document.js';
import { documentTurnDetail } from '@myco-server-worker/content/session-turns.js';
import { SessionDocument } from '@myco-server-worker/content/session-pages.js';
import { DOCUMENT_PAGE_BYTES } from '@myco-server-worker/content/document.js';
import { TURN_SOURCE_MAX_BYTES, TURN_SOURCE_FAILURE_LIMIT } from '@myco-server-worker/core/turn-source.js';
import { documentTurnInput } from '@myco-server-worker/content/turn-material.js';
import { buildCardInput } from '@myco-server-worker/core/learning-stages.js';
import { schemaSqlite, schemaD1Root } from './helpers/schema-template.js';
import { uuid } from './helpers/fixtures.js';
import { endLeasedRun } from '@myco-server-worker/core/harness.js';
import { cardsWrittenBy, CARD_REPORT_ACTION } from '@myco-server-worker/core/run-postconditions.js';
import { getRun } from '@myco-server-worker/db/runs/lifecycle.js';
import { NOW, HOUR, DAY, capture, publish, ready, EMPTY_CARD, cardRun, longTurn, cardAll, GOTCHAS, cardWorker, plainTurns } from './helpers/learning-stages.ts';
import { commit } from '@myco-server-worker/db/index.js';
import { forgetTurnStatement } from '@myco-server-worker/db/learning/cards.js';
import { sessionProgressStatement } from '@myco-server-worker/db/learning/progress.js';
import { changingAtStatement } from './helpers/store-faults.js';
import { RUN_AUDIT } from '../helpers/run-audit.ts';
import { documentFileStores } from './helpers/document-stores.js';

const withDocumentStores = documentFileStores(12);
beforeAll(async () => { schemaSqlite().close(); await schemaD1Root(); });
afterAll(() => withDocumentStores.close());

it('sends human requests and a turn whose failure comes after a hundred calls to the model, verbatim', async () => {
  await withDocumentStores(async (db) => {
    await capture(db, 'human', [
      { id: uuid(70), text: 'Scheduled tasks are failing. Fix them by setting jobs.maxRetries to 3; never retry a refused credential.', at: NOW - DAY + 10, replies: ['Set jobs.maxRetries to 3 and skipped refused credentials.'] },
      { id: uuid(71), text: 'Repair capture', at: NOW - DAY + 20, tools: [
        ...Array.from({ length: 120 }, (_, i) => ({ name: 'Read', input: { file_path: `src/f${i}.ts` }, output: 'ok' })),
        { name: 'Bash', input: { command: 'myco server repair --keep-capture' }, ok: false, error: 'EXACT_GOTCHA_AT_121: capture lease refused' },
      ] },
    ]);
    const blobs = await ready(db);
    const input = (await buildCardInput({ db }, 'project', 'human', NOW + HOUR))!;
    const turns = (input.context as { assignment: { turns: { turnKey: string }[] } }).assignment.turns.map(t => t.turnKey);
    expect(turns).toEqual([uuid(70), uuid(71)]);
    const trimmed = trimTurn((await documentTurnInput({ db, blobs }, 'project', 'human', uuid(71)))!).text;
    expect(trimmed).toContain('EXACT_GOTCHA_AT_121: capture lease refused');
    expect(trimmed).toContain('myco server repair --keep-capture');
  });
});

it('refuses a card write until this attempt has read every page, and names the next one', async () => {
  await withDocumentStores(async (db) => {
    const key = uuid(30);
    const run = await cardRun(db, [longTurn(key, '😀'.repeat(4_000), NOW - DAY + 10, 24)]);
    const pendingCard = () => db.prepare(`SELECT state FROM turn_cards WHERE turn_key = ?`).bind(key).first();
    expect(await run.write([key])).toMatchObject({ ok: false, code: MATERIAL_UNREAD, next_page: 1 });

    const first = await run.material();
    expect(first.turns[0]).toMatchObject({ turn_key: key, continues: true });
    expect(first.next_page).toBe(2);
    expect(await run.write([key])).toMatchObject({ ok: false, code: MATERIAL_UNREAD, next_page: 2, revision: first.revision });
    expect(await pendingCard()).toEqual({ state: 'pending' });
    expect(await run.material({ page: 3, revision: first.revision })).toMatchObject({ ok: false, code: MATERIAL_UNREAD, next_page: 2 });

    const second = await run.material({ page: 2, revision: first.revision });
    expect(second.next_page).toBe(3);
    expect(await run.material({ page: 3 })).toMatchObject({ code: MATERIAL_CHANGED });
    expect(await run.write([key])).toMatchObject({ ok: false, code: MATERIAL_UNREAD, next_page: 3 });
    expect((await run.material({ page: 1 })).revision).toBe(first.revision);
    expect(await run.write([key])).toMatchObject({ ok: false, next_page: 3 });

    const last = await run.material({ page: 3, revision: first.revision });
    expect(last.next_page).toBeUndefined();
    expect(await run.write([key])).toEqual({ written: 1, changed_since_served: [] });
    expect(await pendingCard()).toEqual({ state: 'carded' });
  });
});

it('refuses a continuation when capture publishes between pages, and a restart reads the new revision whole', async () => {
  await withDocumentStores(async (db) => {
    const a = uuid(40);
    const b = uuid(41);
    const run = await cardRun(db, [{ id: a, text: 'first turn', at: NOW - DAY + 10, replies: ['r'.repeat(1_000)] }, longTurn(b, 'second turn', 20, 16)]);
    const first = await run.material();
    const second = await run.material({ page: first.next_page!, revision: first.revision });
    expect(first.turns.map((turn) => turn.turn_key)).toEqual([a]);
    expect(second.turns[0]).toMatchObject({ turn_key: b, continues: true });

    await capture(db, 'long', [{ id: uuid(42), text: '増'.repeat(8_000), at: NOW - DAY + 30, parent: a }, { id: uuid(43), text: '増'.repeat(8_000), at: NOW - DAY + 31, parent: a }]);
    await publish(db, NOW + DAY + 1, run.bindings.BUCKET);

    expect(await run.material({ page: second.next_page!, revision: second.revision })).toMatchObject({ ok: false, code: MATERIAL_CHANGED });
    expect(await run.write([a, b])).toMatchObject({ ok: false, code: MATERIAL_UNREAD, next_page: second.next_page, revision: first.revision });

    const restarted = await run.material();
    expect(restarted.revision).not.toBe(first.revision);
    expect(await run.write([a, b])).toMatchObject({ ok: false, code: MATERIAL_UNREAD, next_page: 2, revision: restarted.revision });

    const { inputs } = await run.readAll();
    expect(inputs.get(b)).toBe(trimTurn((await documentTurnInput(run.env, 'project', 'long', b))!).text);
    expect(await run.write([a, b])).toEqual({ written: 1, changed_since_served: [a] });
    expect(await cardsWrittenBy(db, { projectId: 'project' }, (await getRun(db, { projectId: 'project' }, run.claimed.run.id))!)).toBe(true);
  });
});

it('credits material reads to the attempt that made them', () => {
  const read = { tokenId: 'attempt', revision: 'r', pages: 2, through: 2, items: 2 };
  expect(materialRead(JSON.stringify({ materialRead: read }), 'attempt')).toEqual(read);
  expect(materialRead(JSON.stringify({ materialRead: read }), 'next-attempt')).toBeNull();
});

it('cards a turn above the read cap as visibly partial and lets its session learn', async () => {
  await withDocumentStores(async db => {
    const key = uuid(805);
    const body = 'x'.repeat(DOCUMENT_PAGE_BYTES + 1);
    const run = await cardRun(db, [{ id: key, text: 'Read this full turn', at: NOW - DAY,
      replies: [body] }]);
    const material = await run.material();
    expect(material.turns[0]).toMatchObject({ partial_reason: 'source_cap' });
    expect(await run.write([key])).toMatchObject({ written: 1 });
    const status = await readLearningStatus(db, NOW + DAY, { projectId: 'project' });
    expect(status.partialTurns).toBe(1);
    expect(learningStatusLine(status, null)).toContain('1 turn summarized from only part of the turn');
    expect((await documentTurnDetail(run.env, { projectId: 'project' }, 'long', key))?.cardPartial).toBe(true);
    const duplicate = uuid(815);
    await capture(db, 'long', [{ id: duplicate, text: 'Read this full turn', at: NOW - DAY + 100, replies: [body] }]);
    await publish(db, NOW + DAY + HOUR, run.bindings.BUCKET);
    expect((await documentTurnDetail(run.env, { projectId: 'project' }, 'long', duplicate))?.cardPartial).toBe(true);
    const assignment = await buildLearningAssignment(db, 'project', 'long');
    expect(assignment?.turns.map(turn => turn.turnKey)).toEqual([key, duplicate]);
    await capture(db, 'long', [{ id: duplicate, text: 'Read this full turn', at: NOW - DAY + 100 }], 'project', NOW + DAY + HOUR);
    await publish(db, NOW + DAY + 2 * HOUR, run.bindings.BUCKET);
    expect(await buildCardInput({ db }, 'project', 'long', NOW + DAY + 3 * HOUR)).toBeNull();
    const different = uuid(816);
    await capture(db, 'long', [{ id: different, text: 'Read this full turn', at: NOW - DAY + 200, replies: [`${body.slice(0, -1)}y`] }]);
    await publish(db, NOW + DAY + 4 * HOUR, run.bindings.BUCKET);
    expect(await buildCardInput({ db }, 'project', 'long', NOW + DAY + 5 * HOUR)).toMatchObject({ counts: { turns: 1 } });
  });
});

it('keeps dry card reads from changing source disposition when the run fails', async () => {
  await withDocumentStores(async db => {
    const capped = uuid(820), reading = uuid(821);
    const run = await cardRun(db, [{ id: capped, text: 'Read this turn', at: NOW - DAY, replies: ['x'.repeat(TURN_SOURCE_MAX_BYTES + 1)] },
      { id: reading, text: 'Read this other turn', at: NOW - DAY + 1, replies: ['r'.repeat(100_000)] }]);
    await db.prepare('UPDATE agent_runs SET dry_run=1 WHERE id=?').bind(run.claimed.run.id).run();
    const disposition = async () => (await db.prepare('SELECT partial_reason,source_failures,source_run_id FROM turn_cards WHERE session_id=? ORDER BY turn_key').bind('long').all()).results;
    const before = await disposition();
    await run.material();
    const refusal = JSON.parse((await run.raw({ op: 'get', turn_key: capped })).content[0]!.text);
    expect(refusal).toMatchObject({ code: 'turn_source_partial' });
    expect(refusal.error).toContain('Next call: myco_run {"op":"report"}');
    expect(JSON.parse((await run.raw({ op: 'get', turn_key: reading })).content[0]!.text)).toMatchObject({ complete: false });
    await endLeasedRun(run.env, { principal: run.principal, now: NOW + DAY + 1 },
      { projectId: 'project', runId: run.claimed.run.id, attemptId: run.claimed.run.attemptId, status: 'failed', error: 'Read unfinished' });
    expect(await disposition()).toEqual(before);
  });
});

it('refuses an absent stored body by name and accepts the excerpt as a partial card', async () => {
  await withDocumentStores(async db => {
    const key = uuid(807);
    const run = await cardRun(db, [{ id: key, text: 'x'.repeat(300_000), at: NOW - DAY }]);
    await run.material();
    const page = (await (await SessionDocument.open(run.env, 'project', 'long'))!.ownerPages(key, 0, 1)).pages[0]!;
    const ref = page.records.find(record => record.id === key)!.bodies!.text!;
    const row = await liveChunk(db, { project: 'project', session: 'long', generation: 1 }, ref.chunk);
    await run.env.blobs.delete(row!.object_key!);
    expect(JSON.parse((await run.raw({ op: 'get', turn_key: key })).content[0]!.text)).toMatchObject({ code: 'source_body_unavailable' });
    expect(await run.write([key])).toMatchObject({ written: 1 });
    expect((await readLearningStatus(db, NOW, { projectId: 'project' })).partialTurns).toBe(1);
  });
});

it('says a started session was opened by another agent, in the excerpt and in the whole turn', async () => {
  await withDocumentStores(async db => {
    const key = uuid(809);
    const run = await cardRun(db, [{ id: key, text: 'Check the stock', at: NOW - DAY, replies: ['r'.repeat(20_000)] }]);
    await db.prepare("UPDATE sessions SET launch_parent_session_id='lead' WHERE session_id='long'").run();
    const excerpt = (await run.material()).turns[0]!.input;
    const { raw } = JSON.parse((await run.raw({ op: 'get', turn_key: key })).content[0]!.text) as { raw: string };
    for (const served of [excerpt, raw]) {
      expect(served).toContain('agent_dispatch');
      expect(served).toContain('Check the stock');
    }
  });
});

it('keeps a second unfinished read retryable and uses a partial card after three failed runs', async () => {
  await withDocumentStores(async db => {
    const key = uuid(803);
    const run = await cardRun(db, [{ id: key, text: 'Read a long reply', at: NOW - DAY, replies: ['r'.repeat(100_000)] }]);
    let claim = run.claimed, at = NOW + DAY;
    for (let failed = 0; failed < TURN_SOURCE_FAILURE_LIMIT; failed++) {
      const material = await run.harness.call(claim.run.runToken, 'myco_run_cards', { op: 'material' });
      expect((material.turns as CardMaterial[])[0]!.partial_reason).toBeUndefined();
      await run.harness.call(claim.run.runToken, 'myco_run_cards', { op: 'get', turn_key: key });
      await endLeasedRun(run.env, { principal: run.principal, now: at + 1 },
        { projectId: 'project', runId: claim.run.id, attemptId: claim.run.attemptId, status: 'failed', error: 'Read unfinished' });
      at += [HOUR, 6 * HOUR, DAY][failed]! + 1;
      const next = await run.harness.poll(at);
      if (!next.claimed) throw new Error('Retry was not offered');
      claim = next;
    }
    const material = await run.harness.call(claim.run.runToken, 'myco_run_cards', { op: 'material' });
    expect((material.turns as CardMaterial[])[0]).toMatchObject({ partial_reason: 'read_failed' });
    expect(await run.harness.call(claim.run.runToken, 'myco_run_cards', { op: 'write', revision: material.revision,
      cards: [{ turns: [key], signal: 'low', card: EMPTY_CARD }] })).toMatchObject({ written: 1 });
    expect(await buildLearningAssignment(db, 'project', 'long')).not.toBeNull();
  });
});

/** The worker ends the run it claimed at `now`. */
const end = (harness: Awaited<ReturnType<typeof cardWorker>>, { id: runId, attemptId }: { id: string; attemptId: string }, now: number, status: 'completed' | 'failed', error?: string, projectId = 'project') =>
  endLeasedRun(harness.env, { principal: harness.principal, now }, { projectId, runId, attemptId, status, ...(error === undefined ? {} : { error }) });

for (const atBatch of [false, true]) it(`refuses card writes retryably if the document leaves live after reading, including at the mutation boundary (atBatch: ${atBatch})`, async () => {
  await withDocumentStores(async db => {
    const turns = plainTurns(2, 1100);
    const run = await cardRun(db, turns);
    const material = await run.readAll();
    const pending = (await db.prepare("SELECT turn_key,state,input_hash,card FROM turn_cards ORDER BY turn_key").all()).results;
    const convert = async () => { await db.prepare("UPDATE session_documents SET state='convert' WHERE session_id='long'").run(); };
    const atWrite = changingAtStatement(db, 'learningCards.write', convert);
    if (atBatch) run.bindings.MYCO_DB = atWrite.store;
    else await convert();
    const response = await run.harness.request(run.claimed.run.runToken, 'myco_run_cards', { op: 'write', revision: material.revision,
      cards: turns.map(turn => ({ turns: [turn.id], signal: 'high', card: EMPTY_CARD })) });
    expect(await response.json()).toMatchObject({ result: { isError: true, structuredContent: { result: { code: 'tool_call_failed' } } } });
    expect(atWrite.landed()).toBe(atBatch);
    const held = await db.prepare("SELECT changes FROM turn_cards WHERE session_id='long' AND turn_key=?").bind(turns[0]!.id).first<{ changes: number }>();
    await commit(db, cardWriteStatement('project', 'long', { turnKey: turns[0]!.id, changes: held!.changes }, {
      value: EMPTY_CARD, signal: 'high', reason: 'model', sharedWith: null, covered: null, runId: run.claimed.run.id, model: 'fake',
    }, NOW + DAY), sessionProgressStatement('project', 'long', NOW + DAY));
    expect((await db.prepare("SELECT turn_key,state,input_hash,card FROM turn_cards ORDER BY turn_key").all()).results).toEqual(pending);
    expect(await db.prepare("SELECT pending_cards,due_cards FROM learning_sessions WHERE session_id='long'").first())
      .toEqual({ pending_cards: 2, due_cards: 0 });
    run.bindings.MYCO_DB = db;
    await db.prepare("UPDATE session_documents SET state='live' WHERE session_id='long'").run();
    await commit(db, forgetTurnStatement('project', 'long', { turnKey: turns[0]!.id, changes: held!.changes }));
    expect((await db.prepare("SELECT turn_key,state,input_hash,card FROM turn_cards ORDER BY turn_key").all()).results).toEqual(pending);
    const reread = await run.readAll();
    expect(await run.harness.call(run.claimed.run.runToken, 'myco_run_cards', { op: 'write', revision: reread.revision,
      cards: turns.map(turn => ({ turns: [turn.id], signal: 'high', card: EMPTY_CARD })) })).toEqual({ written: 2, changed_since_served: [] });
    expect((await db.prepare("SELECT state,input_hash IS NOT NULL AS hashed FROM turn_cards ORDER BY turn_key").all()).results)
      .toEqual([{ state: 'carded', hashed: 1 }, { state: 'carded', hashed: 1 }]);
    await run.harness.call(run.claimed.run.runToken, 'myco_run', { op: 'report', action: CARD_REPORT_ACTION, summary: 'carded after recovery', audit: RUN_AUDIT });
    expect(await end(run.harness, run.claimed.run, NOW + DAY + 1, 'completed')).toEqual({ ended: true, status: 'completed' });
  });
});

for (const task of ['turn-cards', 'extract-curate'] as const) it(`does not charge ${task} attempts or backoff for a runner sign-in failure`, async () => {
  await withDocumentStores(async db => {
    const harness = await cardWorker(db);
    const session = 'sign-in-work';
    await capture(db, session, [GOTCHAS[0]!]);
    await publish(db, NOW, harness.bindings.BUCKET);
    if (task === 'extract-curate') await cardAll(db, harness.bindings.BUCKET, session, NOW);
    const before = await db.prepare('SELECT failures,eligible_at,card_failures,card_retry_at FROM learning_sessions WHERE session_id=?')
      .bind(session).first();
    const turnsBefore = (await db.prepare('SELECT turn_key,due_at FROM turn_cards WHERE session_id=?').bind(session).all()).results;
    for (let index = 0; index < 5; index++) {
      // The sign-in stands down until its hourly recheck.
      const at = NOW + index * (HOUR + 10);
      const claim = await harness.poll(at);
      if (!claim.claimed) throw new Error(`sign-in attempt ${index} was not claimed: ${claim.reason}`);
      expect(claim.run.task).toBe(task);
      const fail = () => end(harness, claim.run, at + 1, 'failed', 'the harness stopped: error (login_missing; exit code 1)');
      expect(await fail()).toMatchObject({ ended: true, status: 'failed' });
      expect(await db.prepare('SELECT error_code FROM agent_runs WHERE id=?').bind(claim.run.id).first())
        .toEqual({ error_code: 'agent_not_signed_in' });
      expect(await db.prepare('SELECT failures,eligible_at,card_failures,card_retry_at FROM learning_sessions WHERE session_id=?')
        .bind(session).first()).toEqual(before);
      expect((await db.prepare('SELECT turn_key,due_at FROM turn_cards WHERE session_id=?').bind(session).all()).results).toEqual(turnsBefore);
      expect(await fail()).toMatchObject({ ended: false });
    }
  });
});
