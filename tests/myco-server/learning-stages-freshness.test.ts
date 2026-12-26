import { HELD_BY_WORDS, holdSentence } from '@goondocks/myco-shared/run-holds';
import { QUEUE_REASON_WORDS } from '@goondocks/myco-shared/runner-fleet';
import { pulledStages } from '@myco-server-worker/core/pulled-stages.js';
import { recordQueueHolder } from '@myco-server-worker/db/runs/queue.js';
import { recordPulledBudgetHold } from '@myco-server-worker/db/runs/pulled-budget-hold.js';
import { readDeploymentStatus } from '@myco-server-worker/core/deployment-status.js';
import { budgetSummaryLine } from '@goondocks/myco-shared/budget-status';
import { readSessionWaits } from '@myco-server-worker/read/work-holds.js';
import { readWorkNow } from '@myco-server-worker/read/work-now.js';
import { getRunDetail } from '@myco-server-worker/read/runs.js';
import { runStaleSweep, QUEUE_MAX_AGE_MS } from '@myco-server-worker/core/jobs-run.js';
import { LEARNING_WINDOW_MS } from '@myco-server-worker/db/runs/learning-policy.js';
import { advanceLearningDeadlines, LEARNING_ADVANCE_PAGE, nameHandStartSession } from '@myco-server-worker/db/learning/ready.js';
import { dispatchTask } from '@myco-server-worker/core/harness.js';
import { learningStatusLine } from '@myco-server-worker/core/learning-sessions.js';
import { expect, it } from 'bun:test';
import { commit } from '@myco-server-worker/db/index.js';
import { forgetTurnStatement } from '@myco-server-worker/db/learning/cards.js';
import { sessionProgressStatement } from '@myco-server-worker/db/learning/progress.js';
import { cardWriteStatement, type CardMaterial } from '@myco-server-worker/core/turn-cards.js';
import { readLearningStatus } from '@myco-server-worker/core/learning-sessions.js';
import { withDocumentStores } from './helpers/document-stores.js';
import { changingAtStatement } from './helpers/store-faults.js';
import { uuid } from './helpers/fixtures.js';
import { offeredHarness } from './helpers/offered-harness.js';
import { reportRunnerContact, runnerCredential } from './helpers/worker-principal.js';
import { WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import { endLeasedRun } from '@myco-server-worker/core/harness.js';
import { CARD_REPORT_ACTION, EXTRACTION_REPORT_ACTION } from '@myco-server-worker/core/run-postconditions.js';
import { RUN_AUDIT } from '../helpers/run-audit.ts';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { NOW, HOUR, DAY, capture, publish, cardAll, GOTCHAS, EMPTY_CARD, cardWorker, cardRun, plainTurns } from './helpers/learning-stages.ts';

/** The worker ends the run it claimed at `now`. */
const end = (harness: Awaited<ReturnType<typeof cardWorker>>, { id: runId, attemptId }: { id: string; attemptId: string }, now: number, status: 'completed' | 'failed', error?: string, projectId = 'project') =>
  endLeasedRun(harness.env, { principal: harness.principal, now }, { projectId, runId, attemptId, status, ...(error === undefined ? {} : { error }) });

it('admits long-idle sessions just before the learning window ends', async () => {
  await withDocumentStores(async db => {
    const harness = await cardWorker(db);
    await settingsWriter(db).setLeaf('agent.titling_idle_close_minutes', 1440, 'owner', NOW);
    const receipt = NOW;
    await capture(db, 'quiet-clamp', [{ id: uuid(995), text: 'Admit the quiet deadline within the source window', at: NOW }], 'project', receipt);
    await publish(db, receipt + HOUR / 4, harness.bindings.BUCKET);
    const deadline = NOW + 23 * HOUR;
    expect(await db.prepare("SELECT quiet_at,source_activity_at FROM learning_sessions WHERE session_id='quiet-clamp'").first())
      .toEqual({ quiet_at: deadline, source_activity_at: NOW });
    expect(await harness.poll(deadline - 1)).toMatchObject({ claimed: false });
    const claimed = await harness.poll(deadline + HOUR / 2);
    if (!claimed.claimed) throw new Error('clamped quiet deadline missed source freshness');
    expect(await harness.call(claimed.run.runToken, 'myco_run_cards', { op: 'material' })).toMatchObject({ session_id: 'quiet-clamp' });
  });
});

for (const mode of ['not-live', 'recovered-before-write', 'changed-after-read']) it(`keeps pending turns when the document is not live at material read or at the forget write (mode: ${mode})`, async () => {
  await withDocumentStores(async db => {
    const changesAfterRead = mode === 'changed-after-read';
    const keys = [uuid(1001), uuid(1002)];
    const run = await cardRun(db, keys.map((id, n) => ({ id, text: 'Keep this pending turn until its document is live', at: NOW - DAY + 10 + n })));
    if (changesAfterRead) {
      const missing = uuid(1003);
      await db.prepare("INSERT INTO turn_cards(project_id,session_id,turn_key,created_at,due_at) VALUES('project','long',?,10,?)").bind(missing, NOW).run();
      await db.prepare("UPDATE agent_runs SET run_context=json_set(run_context,'$.assignment.turns',json(?)) WHERE id=?")
        .bind(JSON.stringify([{ turnKey: missing, changes: 0 }]), run.claimed.run.id).run();
      keys.push(missing);
    }
    const before = (await db.prepare("SELECT turn_key,state,changes FROM turn_cards ORDER BY turn_key").all()).results;
    if (!changesAfterRead) await db.prepare("UPDATE session_documents SET state='convert' WHERE session_id='long'").run();
    const material = await run.material();
    expect(material.turns).toEqual([]);
    if (changesAfterRead) await db.prepare("UPDATE session_documents SET state='convert' WHERE session_id='long'").run();
    if (mode === 'recovered-before-write') await db.prepare("UPDATE session_documents SET state='live' WHERE session_id='long'").run();
    const answer = await run.harness.request(run.claimed.run.runToken, 'myco_run_cards', { op: 'write', revision: material.revision, cards: [] });
    if (mode === 'recovered-before-write') {
      expect(await answer.json()).toMatchObject({ result: { structuredContent: { result: { written: 0, changed_since_served: [] } } } });
    } else expect(await answer.json()).toMatchObject({ result: { isError: true, structuredContent: { result: { code: 'tool_call_failed' } } } });
    expect((await db.prepare("SELECT turn_key,state,changes FROM turn_cards ORDER BY turn_key").all()).results).toEqual(before);
    await run.harness.call(run.claimed.run.runToken, 'myco_run', { op: 'report', action: CARD_REPORT_ACTION, summary: 'document not live', audit: RUN_AUDIT });
    expect(await end(run.harness, run.claimed.run, NOW + DAY + 1, 'completed')).toEqual({ ended: true, status: 'failed' });
    expect(await db.prepare("SELECT pending_cards,card_failures,card_retry_at FROM learning_sessions WHERE session_id='long'").first())
      .toEqual({ pending_cards: keys.length, card_failures: 1, card_retry_at: NOW + DAY + 1 + HOUR });
    await db.prepare("UPDATE session_documents SET state='live' WHERE session_id='long'").run();
    const retry = await run.harness.poll(NOW + DAY + 1 + HOUR);
    if (!retry.claimed) throw new Error('document recovery did not retry card work');
    const recovered = await run.harness.call(retry.run.runToken, 'myco_run_cards', { op: 'material' });
    expect((recovered.turns as CardMaterial[]).map(turn => turn.turn_key)).toEqual(keys.slice(0, 2));
  });
}, 60_000);

it('retains the shared idle wait for a late-received session inside the learning window', async () => {
  await withDocumentStores(async db => {
    const harness = await cardWorker(db);
    const source = NOW - 3 * DAY;
    await capture(db, 'past-fresh', [{ id: uuid(1010), text: 'Wait for this historical session to become quiet', at: source }], 'project', NOW);
    await publish(db, NOW + HOUR / 4, harness.bindings.BUCKET);
    expect(await db.prepare("SELECT quiet_at FROM learning_sessions WHERE session_id='past-fresh'").first()).toEqual({ quiet_at: NOW + 2 * HOUR });
    expect(await harness.poll(NOW + HOUR)).toMatchObject({ claimed: false });
    const claim = await harness.poll(NOW + 2 * HOUR);
    if (!claim.claimed) throw new Error('quiet historical session not claimed');
    expect(await harness.call(claim.run.runToken, 'myco_run_cards', { op: 'material' })).toMatchObject({ session_id: 'past-fresh' });
    await db.prepare("UPDATE sessions SET ended_at=? WHERE session_id='past-fresh'").bind(NOW + HOUR).run();
    expect(await db.prepare("SELECT quiet_at FROM learning_sessions WHERE session_id='past-fresh'").first()).toEqual({ quiet_at: 0 });
  });
});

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

for (const wrote of [true, false]) it(wrote ? 'completes a card run whose cards were all stored before the Project turned learning off, though the switch stopped its last record'
  : 'fails a card run that never wrote, though every turn it was given has since changed and another run carded one', async () => {
  await withDocumentStores(async db => {
    const turns = plainTurns(2, 1150);
    const run = await cardRun(db, turns);
    const { revision } = await run.readAll();
    const off = changingAtStatement(db, 'runs.attributeWrite', () => settingsWriter(db).setCapability('project', 'vault_evolution', false, 'owner', NOW));
    run.bindings.MYCO_DB = off.store;
    if (wrote) expect(await run.harness.call(run.claimed.run.runToken, 'myco_run_cards', { op: 'write', revision,
      cards: turns.map(turn => ({ turns: [turn.id], signal: 'high', card: EMPTY_CARD })) })).toMatchObject({ code: 'tool_call_failed' });
    else await db.prepare("UPDATE turn_cards SET changes=changes+1,run_id='another_run',state=CASE turn_key WHEN ?1 THEN 'carded' ELSE state END").bind(turns[0].id).run();
    expect(off.landed()).toBe(wrote);
    await run.harness.call(run.claimed.run.runToken, 'myco_run', { op: 'report', action: CARD_REPORT_ACTION, summary: 'carded', audit: RUN_AUDIT });
    expect(await end(run.harness, run.claimed.run, NOW + DAY + 1, 'completed')).toEqual({ ended: true, status: wrote ? 'completed' : 'failed' });
  });
});

it('retains learning claim deadlines when hash mismatches cover zero, rather than reclaiming every poll', async () => {
  await withDocumentStores(async db => {
    const harness = await cardWorker(db);
    for (const [index, timing] of ['before-material', 'before-complete', 'at-batch', 'no-due'].entries()) {
      const session = `empty-learning-${timing}`;
      const turn = uuid(1110 + index);
      await capture(db, session, [{ id: turn, text: 'Keep the backoff when this card no longer matches', at: NOW }], 'project', NOW);
      await db.prepare("UPDATE sessions SET ended_at=? WHERE session_id=?").bind(NOW, session).run();
      await publish(db, NOW + HOUR / 4, harness.bindings.BUCKET);
      await cardAll(db, harness.bindings.BUCKET, session, NOW + HOUR / 4);
      await db.prepare("UPDATE learning_sessions SET handoff='retained handoff' WHERE session_id=?").bind(session).run();
      let at = NOW + HOUR;
      for (let attempt = 0; attempt < 3; attempt++) {
        const claim = await harness.poll(at);
        if (!claim.claimed) throw new Error('learning retry was not claimed at its deadline');
        expect(claim.run.task).toBe('extract-curate');
        const held = await db.prepare("SELECT eligible_at,failures FROM learning_sessions WHERE session_id=?").bind(session).first<{ eligible_at: number; failures: number }>();
        const mismatch = async () => { await db.prepare("UPDATE turn_cards SET input_hash=NULL WHERE session_id=?").bind(session).run(); };
        if (timing === 'before-material') await mismatch();
        await harness.call(claim.run.runToken, 'myco_run_learning', { op: 'material' });
        if (timing === 'before-complete' || timing === 'no-due') await mismatch();
        if (timing === 'no-due') await db.prepare("UPDATE learning_sessions SET due_cards=0 WHERE session_id=?").bind(session).run();
        const atCompletion = changingAtStatement(db, 'runs.learningCompleted', mismatch);
        if (timing === 'at-batch') harness.bindings.MYCO_DB = atCompletion.store;
        expect(await harness.call(claim.run.runToken, 'myco_run_learning', { op: 'complete', handoff: 'discard empty handoff' }))
          .toEqual({ completed: true, covered: 0 });
        expect(atCompletion.landed()).toBe(timing === 'at-batch');
        harness.bindings.MYCO_DB = db;
        expect(await db.prepare("SELECT eligible_at,failures,handoff FROM learning_sessions WHERE session_id=?").bind(session).first())
          .toEqual({ ...held!, handoff: 'retained handoff' });
        await harness.call(claim.run.runToken, 'myco_run', { op: 'report', action: EXTRACTION_REPORT_ACTION, summary: 'no matching cards', audit: RUN_AUDIT });
        expect(await end(harness, claim.run, at + 1, attempt === 1 ? 'failed' : 'completed')).toEqual({ ended: true, status: attempt === 1 ? 'failed' : 'completed' });
        for (const now of [at + 2, at + 2000, held!.eligible_at - 1]) expect(await harness.poll(now)).toMatchObject({ claimed: false });
        const hash = await db.prepare("SELECT input_hash AS hash FROM session_prompts WHERE session_id=? AND prompt_id=?").bind(session, turn).first<{ hash: string }>();
        await db.prepare("UPDATE turn_cards SET input_hash=? WHERE session_id=?").bind(hash!.hash, session).run();
        await db.prepare("UPDATE learning_sessions SET due_cards=1 WHERE session_id=?").bind(session).run();
        at = held!.eligible_at;
      }
    }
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

it('retains earlier card failure backoff after a runner sign-in failure', async () => {
  await withDocumentStores(async db => {
    const harness = await cardWorker(db);
    await capture(db, 'prior-backoff', [GOTCHAS[0]!]);
    await publish(db, NOW, harness.bindings.BUCKET);
    const failed = await harness.poll(NOW);
    if (!failed.claimed) throw new Error('no initial card claim');
    await end(harness, failed.run, NOW + 1, 'failed', 'model failed');
    const before = await db.prepare("SELECT card_failures,card_retry_at FROM learning_sessions WHERE session_id='prior-backoff'").first();
    const claim = await harness.poll(NOW + HOUR + 1);
    if (!claim.claimed) throw new Error('no card retry');
    await end(harness, claim.run, NOW + HOUR + 2, 'failed', 'the harness stopped: error (login_missing)');
    expect(await db.prepare("SELECT card_failures,card_retry_at FROM learning_sessions WHERE session_id='prior-backoff'").first()).toEqual(before);
  });
});

it('closes old work without retrying it and admits a resumed session after new capture', async () => {
  await withDocumentStores(async db => {
    const harness = await cardWorker(db);
    await capture(db, 'aged', [{ id: uuid(1200), text: 'Learn the cause of this failure', at: NOW - 5 * HOUR }]);
    await publish(db, NOW + HOUR, harness.bindings.BUCKET);
    const first = await harness.poll(NOW + HOUR);
    if (!first.claimed) throw new Error('initial card work was not claimed');
    await end(harness, first.run, NOW + HOUR + 1, 'failed', 'model unavailable');
    const at = NOW + LEARNING_WINDOW_MS - 4 * HOUR;
    await advanceLearningDeadlines(db, at, { page: LEARNING_ADVANCE_PAGE, age: true });
    const status = await readLearningStatus(db, at);
    expect(status).toMatchObject({ agedOutSessions: 1, turnsAwaitingCards: 0, dueCards: 0, dueSessions: 0 });
    expect(learningStatusLine(status, null)).not.toContain('not learned');
    expect(await harness.poll(at)).toMatchObject({ claimed: false });
    expect(await harness.poll(at + 1)).toMatchObject({ claimed: false });
    await capture(db, 'aged', [{ id: uuid(1201), text: 'Learn this new failure after resuming', at }], 'project', at);
    await publish(db, at + 3 * HOUR, harness.bindings.BUCKET);
    expect(await readLearningStatus(db, at + 3 * HOUR)).toMatchObject({ turnsAwaitingCards: 2, agedOutSessions: 0 });
    const resumed = await harness.poll(at + 3 * HOUR);
    if (!resumed.claimed) throw new Error('resumed source was not admitted');
    const material = await harness.call(resumed.run.runToken, 'myco_run_cards', { op: 'material' });
    expect(material).toMatchObject({ session_id: 'aged' });
    expect((material.turns as { turn_key: string }[]).map(turn => turn.turn_key)).toEqual([uuid(1200), uuid(1201)]);
  });
});

it('cards pending turns before learning an aged-out session named by a hand start', async () => {
  await withDocumentStores(async db => {
    const harness = await cardWorker(db);
    await capture(db, 'named-aged', [{ id: uuid(1210), text: 'Keep the explicit recovery decision', at: NOW - 5 * HOUR }]);
    await publish(db, NOW + HOUR, harness.bindings.BUCKET);
    const at = NOW + LEARNING_WINDOW_MS - 4 * HOUR;
    await advanceLearningDeadlines(db, at, { page: LEARNING_ADVANCE_PAGE, age: true });
    expect(await harness.poll(at)).toMatchObject({ claimed: false });
    expect(await dispatchTask(harness.env, 'extract-curate', 'project', {
      serverUrl: 'https://myco.test', actor: 'clock', params: { session_id: 'named-aged' },
    }, at)).toMatchObject({ dispatched: true });
    expect(await harness.poll(at + 1)).toMatchObject({ claimed: false });
    await capture(db, 'later', [{ ...GOTCHAS[0]!, id: uuid(1212), at: at - 5 * HOUR }], 'other', at - 5 * HOUR);
    await publish(db, at - 4 * HOUR, harness.bindings.BUCKET);
    await cardAll(db, harness.bindings.BUCKET, 'later', at - 2 * HOUR, 'other');
    await settingsWriter(db).setLeaf('agent.scheduled_tasks_enabled', false, 'owner', at);
    expect(await dispatchTask(harness.env, 'extract-curate', 'project', {
      serverUrl: 'https://myco.test', actor: 'mem_worker', params: { session_id: 'named-aged' },
    }, at)).toMatchObject({ dispatched: true });
    expect(await dispatchTask(harness.env, 'extract-curate', 'other', {
      serverUrl: 'https://myco.test', actor: 'mem_worker', params: { session_id: 'later' },
    }, at + 1)).toMatchObject({ dispatched: true });
    const later = await harness.poll(at + 2);
    if (!later.claimed) throw new Error('waiting summaries blocked later queued work');
    expect(later.run.task).toBe('extract-curate');
    expect(await harness.call(later.run.runToken, 'myco_run_learning', { op: 'material' }, 'other')).toMatchObject({ session_id: 'later' });
    await harness.call(later.run.runToken, 'myco_run_learning', { op: 'complete', handoff: '' }, 'other');
    await harness.call(later.run.runToken, 'myco_run', { op: 'report', action: EXTRACTION_REPORT_ACTION, summary: 'learned', audit: RUN_AUDIT }, 'other');
    expect(await end(harness, later.run, at + 3, 'completed', undefined, 'other')).toMatchObject({ ended: true, status: 'completed' });
    const card = await harness.poll(at + 4);
    if (!card.claimed) throw new Error('manual learning did not admit prerequisite cards');
    expect(card.run.task).toBe('turn-cards');
    const material = await harness.call(card.run.runToken, 'myco_run_cards', { op: 'material' });
    expect(await harness.call(card.run.runToken, 'myco_run_cards', { op: 'write', revision: material.revision,
      cards: [{ turns: [uuid(1210)], signal: 'high', card: EMPTY_CARD }] })).toMatchObject({ written: 1 });
    await harness.call(card.run.runToken, 'myco_run', { op: 'report', action: CARD_REPORT_ACTION, summary: 'carded', audit: RUN_AUDIT });
    expect(await end(harness, card.run, at + 5, 'completed')).toMatchObject({ ended: true, status: 'completed' });
    const claim = await harness.poll(at + 6);
    if (!claim.claimed) throw new Error(`named hand start did not claim the aged-out session: ${claim.reason}`);
    expect(claim.run.task).toBe('extract-curate');
    expect(await harness.call(claim.run.runToken, 'myco_run_learning', { op: 'material' })).toMatchObject({ session_id: 'named-aged' });
    expect(await harness.call(claim.run.runToken, 'myco_run_learning', { op: 'complete', handoff: '' })).toMatchObject({ completed: true, covered: 1 });
    expect((await readLearningStatus(db, at + 7)).agedOutSessions).toBe(0);
    expect(await db.prepare("SELECT covered FROM turn_cards WHERE session_id='named-aged'").first()).toEqual({ covered: 1 });
  });
});

it('learns from the newest unlearned session when a hand start names none, summarizing its turns first while automatic work is off', async () => {
  await withDocumentStores(async db => {
    const harness = await cardWorker(db);
    await capture(db, 'older', [{ id: uuid(1230), text: 'Keep the older decision', at: NOW - 7 * HOUR }]);
    await capture(db, 'newer', [{ id: uuid(1231), text: 'Keep the newer decision', at: NOW - 5 * HOUR }]);
    await publish(db, NOW + HOUR, harness.bindings.BUCKET);
    await settingsWriter(db).setLeaf('agent.scheduled_tasks_enabled', false, 'owner', NOW + HOUR);
    for (const [index, session] of ['newer', 'older'].entries()) {
      const at = NOW + HOUR + 10 * (index + 1);
      expect(await dispatchTask(harness.env, 'extract-curate', 'project', { serverUrl: 'https://myco.test', actor: 'mem_worker' }, at)).toMatchObject({ dispatched: true });
      const { id } = (await db.prepare("SELECT id FROM agent_runs WHERE task='extract-curate' AND status='queued'").first<{ id: string }>())!;
      // Two runners may meet one request: both read the session it was given.
      const named = [await nameHandStartSession(db, 'project', id, at), await nameHandStartSession(db, 'project', id, at)];
      expect(named.map(spec => JSON.parse(spec!).params.session_id)).toEqual([session, session]);
      const card = await harness.poll(at + 1);
      if (!card.claimed) throw new Error('the hand start did not summarize its session');
      const material = await harness.call(card.run.runToken, 'myco_run_cards', { op: 'material' });
      expect([card.run.task, material.session_id]).toEqual(['turn-cards', session]);
      await harness.call(card.run.runToken, 'myco_run_cards', { op: 'write', revision: material.revision, cards: [{ turns: [uuid(1231 - index)], signal: 'high', card: EMPTY_CARD }] });
      await harness.call(card.run.runToken, 'myco_run', { op: 'report', action: CARD_REPORT_ACTION, summary: 'carded', audit: RUN_AUDIT });
      await end(harness, card.run, at + 2, 'completed');
      const learning = await harness.poll(at + 3);
      if (!learning.claimed) throw new Error('the hand start was not run after its summaries');
      expect([learning.run.task, (await harness.call(learning.run.runToken, 'myco_run_learning', { op: 'material' })).session_id]).toEqual(['extract-curate', session]);
      await harness.call(learning.run.runToken, 'myco_run_learning', { op: 'complete', handoff: '' });
      await harness.call(learning.run.runToken, 'myco_run', { op: 'report', action: EXTRACTION_REPORT_ACTION, summary: 'learned', audit: RUN_AUDIT });
      await end(harness, learning.run, at + 4, 'completed');
    }
  });
});

it('says what holds back a session’s summaries, and names no time for them while something does', async () => {
  await withDocumentStores(async db => {
    const harness = await cardWorker(db);
    await capture(db, 'held', [{ id: uuid(1240), text: 'Keep this decision', at: NOW - 5 * HOUR }]);
    await publish(db, NOW + HOUR, harness.bindings.BUCKET);
    const everywhere = { kind: 'unrestricted' } as const;
    const said = async (at: number) => {
      const { summariesWait } = await readSessionWaits(harness.env, { projectId: 'project', sessionId: 'held', now: at, includeSignIn: true });
      const row = (await readWorkNow(harness.env, everywhere, everywhere, at, true)).waiting.find(item => item.key === 'learning');
      return { summariesWait, timed: row?.nextAt != null };
    };
    const at = NOW + HOUR;
    expect(await said(at)).toEqual({ summariesWait: QUEUE_REASON_WORDS.no_runner, timed: false });
    await reportRunnerContact(db, { credentialId: harness.principal.credentialId, machineId: 'm1', offers: [offeredHarness('claude-code')], capabilities: WORKER_CAPABILITIES, reason: 'no_work', now: at });
    expect(await said(at)).toEqual({ summariesWait: null, timed: true });
    await db.prepare(`INSERT INTO agent_runs(project_id,id,agent_id,task,status,origin,queued_at) VALUES('project','title','myco-agent','title-summary','queued','automatic',?)`).bind(at).run();
    await recordQueueHolder(db, { projectId: 'project' }, 'title', 'budget', { usd: 1, at });
    expect(await said(at), 'a title the budget holds holds no summaries').toEqual({ summariesWait: null, timed: true });
    await db.prepare("DELETE FROM agent_runs WHERE id='title'").run();
    await recordPulledBudgetHold(db, { level: pulledStages().find(stage => stage.task === 'turn-cards')!.level, task: 'turn-cards', requiredUsd: 1, at });
    expect(await said(at)).toEqual({ summariesWait: HELD_BY_WORDS.budget, timed: false });
    await recordPulledBudgetHold(db, { level: pulledStages().find(stage => stage.task === 'turn-cards')!.level, task: 'turn-cards', requiredUsd: 900.001, at });
    const tooSmall = 'The next turn summary run needs a daily budget of at least $900.01, and the budget is $20.00. An admin can raise it under Settings → Agents.';
    expect(await said(at)).toEqual({ summariesWait: tooSmall, timed: false });
    // With the budget spent too, every page still names the budget it needs, and none says waiting brings it back.
    await db.prepare("INSERT INTO agent_runs(project_id,id,agent_id,task,status,origin,started_at,completed_at) VALUES('project','spent','myco-agent','title-summary','completed','automatic',?1,?1)").bind(at).run();
    await db.prepare("INSERT INTO agent_run_attempts(project_id,run_id,attempt_id,leased_by,claimed_at,cost_usd,cost_source) VALUES('project','spent','spent','fixture',?,25,'actual')").bind(at).run();
    await db.prepare("INSERT INTO project_capabilities(project_id,capability,enabled,updated_at,updated_by) VALUES('project','spore_curation',1,1,'owner')").run();
    await db.prepare("INSERT INTO spore_curation_work(project_id,cluster_key,members,due_at) VALUES('project','group','[]',?)").bind(at).run();
    const { waiting } = await readWorkNow(harness.env, everywhere, everywhere, at, true);
    expect(Object.fromEntries(waiting.map(item => [item.key, item.why]))).toMatchObject({ budget: tooSmall, learning: expect.stringMatching(/^1 turn waiting [^;]*\. The next turn summary run needs/),
      'curation:project': `A group of overlapping spores is due. ${tooSmall}` });
    const { budget, learning } = await readDeploymentStatus(harness.env, { memberId: 'mem_1', admin: true, admitted: everywhere, now: at });
    expect(learning).toMatchObject({ held: true, readyProjects: 1, line: expect.stringMatching(/quiet for 2 hours; spent \$25\.00 of \$20\.00 in the last 24 hours\. The next turn summary run needs/) });
    expect(budgetSummaryLine(budget!)).toContain('Turn-cards needs a budget of at least $900.01 to run.');
    // A member is told on both pages that it waits, with no amount and no other task's run.
    const generic = 'Waiting on the work budget. An admin can see why under Settings → Agents.';
    const member = await readWorkNow(harness.env, everywhere, everywhere, at, false);
    expect(member.waiting.find(item => item.key === 'curation:project')?.why).toBe(`A group of overlapping spores is due. ${generic}`);
    expect(JSON.stringify(member)).not.toMatch(/\$|turn summary/);
    expect((await readSessionWaits(harness.env, { projectId: 'project', sessionId: 'held', now: at, includeSignIn: false })).summariesWait).toBe(generic);
    // Summaries go to another agent's machine alone: their refusal holds them, and not the curation this one can take.
    const other = await runnerCredential(db, 'm2', at);
    await reportRunnerContact(db, { credentialId: other.tokenId, machineId: 'm2', offers: [offeredHarness('codex')], capabilities: WORKER_CAPABILITIES, reason: 'no_work', now: at });
    await settingsWriter(db).setLeaf('agent.tasks.turn-cards.harness', 'codex', 'owner', at);
    expect((await said(at)).summariesWait).toBe(tooSmall);
    expect((await readWorkNow(harness.env, everywhere, everywhere, at, true)).waiting.find(item => item.key === 'curation:project')?.why)
      .toBe('A group of overlapping spores is due; it starts when the server next checks, inside the daily budget.');
    await settingsWriter(db).setLeaf('agent.scheduled_tasks_enabled', false, 'owner', at);
    expect(await said(at)).toEqual({ summariesWait: expect.stringContaining('isn’t set to learn by itself'), timed: false });
  });
});

it('names a manual request waiting for summaries and its own expiry', async () => {
  await withDocumentStores(async db => {
    const harness = await cardWorker(db);
    await capture(db, 'waiting', [{ id: uuid(1220), text: 'Keep this decision', at: NOW }], 'project', NOW);
    await publish(db, NOW + HOUR, harness.bindings.BUCKET);
    const request = await dispatchTask(harness.env, 'extract-curate', 'project', {
      serverUrl: 'https://myco.test', actor: 'mem_worker', params: { session_id: 'waiting' },
    }, NOW + HOUR);
    if (!request.dispatched) throw new Error('manual request was refused');
    expect(await harness.poll(NOW + HOUR + 1)).toMatchObject({ claimed: false });
    const detail = await getRunDetail(db, { projectId: 'project' }, request.runId!, NOW + HOUR + 1, 'mem_worker');
    expect(holdSentence(detail!.run.waitReason)).toBe('Waiting for this session’s turns to be summarized.');
    await runStaleSweep(harness.env, NOW + HOUR + QUEUE_MAX_AGE_MS);
    expect((await getRunDetail(db, { projectId: 'project' }, request.runId!, NOW + HOUR + QUEUE_MAX_AGE_MS, 'mem_worker'))?.run)
      .toMatchObject({ status: 'failed', errorCode: 'cards_wait_expired', error: 'Its turns were not summarized within a day.' });
  });
});
