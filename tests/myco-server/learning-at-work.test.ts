import { afterAll, afterEach, beforeAll, expect, it, setSystemTime } from 'bun:test';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { endLeasedRun } from '@myco-server-worker/core/harness.js';
import { CARD_REPORT_ACTION, EXTRACTION_REPORT_ACTION } from '@myco-server-worker/core/run-postconditions.js';
import { advanceLearningDeadlines } from '@myco-server-worker/db/learning/ready.js';
import { RUN_AUDIT } from '../helpers/run-audit.ts';
import { schemaD1Root, schemaSqlite } from './helpers/schema-template.js';
import { documentFileStores } from './helpers/document-stores.js';
import { capture, cardWorker, DAY, EMPTY_CARD, HOUR, NOW, publish, type Turn } from './helpers/learning-stages.ts';
import { uuid } from './helpers/fixtures.js';

const withDocumentStores = documentFileStores(4);
beforeAll(async () => { schemaSqlite().close(); await schemaD1Root(); });
afterEach(() => { setSystemTime(); });
afterAll(() => withDocumentStores.close());

/** A session and the one runner that serves it: what each pass summarized and learned, by the session's turns. */
async function workingSession(db: RelationalStore) {
  const worker = await cardWorker(db);
  const order: string[] = [];
  const number = (key: string) => order.indexOf(key) + 1;
  const turn = async (at: number, over: Partial<Turn> = {}) => {
    setSystemTime(at);
    const id = uuid(900 + order.length);
    order.push(id);
    await capture(db, 'busy', [{ id, text: `Work on part ${order.length}`, at, replies: ['Done.'], ...over } satisfies Turn], 'project', at);
  };
  /** Everything a runner is given at this instant, each run done and closed before the next is asked for. */
  const serve = async (at: number) => {
    setSystemTime(at);
    await publish(db, at, worker.bindings.BUCKET);
    const learned: number[][] = [], summarized: number[] = [];
    for (;;) {
      const claimed = await worker.poll(at);
      if (!claimed.claimed) return { summarized: summarized.sort((a, b) => a - b), learned };
      const { run } = claimed;
      const cards = run.task === 'turn-cards';
      const tool = cards ? 'myco_run_cards' : 'myco_run_learning';
      const material = await worker.call(run.runToken, tool, { op: 'material' }) as { revision: string; turns?: { turn_key: string }[]; cards?: { turn_key: string }[] };
      const keys = (material.turns ?? material.cards!).map((entry) => entry.turn_key);
      if (cards) {
        await worker.call(run.runToken, tool, { op: 'write', revision: material.revision, cards: keys.map((key) => ({ turns: [key], signal: 'low', card: EMPTY_CARD })) });
        summarized.push(...keys.map(number));
      } else {
        expect(await worker.call(run.runToken, tool, { op: 'complete', handoff: 'next' })).toMatchObject({ completed: true });
        learned.push(keys.map(number));
      }
      await worker.call(run.runToken, 'myco_run', { op: 'report', action: cards ? CARD_REPORT_ACTION : EXTRACTION_REPORT_ACTION, summary: 'done', audit: RUN_AUDIT });
      await endLeasedRun(worker.env, { principal: worker.principal, now: at }, { projectId: 'project', runId: run.id, attemptId: run.attemptId, status: 'completed' });
    }
  };
  return { turn, serve };
}

const turns = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, at) => from + at);

it('learns from a session that never pauses every eight hours, its finished turns once each, and the rest when it is quiet', async () => {
  await withDocumentStores(async (db) => {
    const session = await workingSession(db);
    const start = NOW - 2 * DAY;
    const passes: { hours: number; summarized: number[]; learned: number[][] }[] = [];
    let at = start;
    for (; at <= start + 17 * HOUR; at += HOUR) {
      await session.turn(at);
      const pass = await session.serve(at);
      if (pass.summarized.length + pass.learned.length > 0) passes.push({ hours: (at - start) / HOUR, ...pass });
    }
    // The turn just begun is the ninth at eight hours and the seventeenth at sixteen.
    expect(passes).toEqual([
      { hours: 8, summarized: turns(1, 8), learned: [turns(1, 8)] },
      { hours: 16, summarized: turns(9, 16), learned: [turns(9, 16)] },
    ]);

    const last = at - HOUR;
    expect(await session.serve(last + HOUR)).toEqual({ summarized: [], learned: [] });
    expect(await session.serve(last + 2 * HOUR)).toEqual({ summarized: turns(17, 18), learned: [turns(17, 18)] });

    // Work begun again long after is not owed a pass for the time it was away.
    await session.turn(last + DAY);
    expect(await session.serve(last + DAY)).toEqual({ summarized: [], learned: [] });
    expect(await session.serve(last + DAY + 2 * HOUR)).toEqual({ summarized: [19], learned: [[19]] });

    // A turn that itself ran past the wait is learned from as soon as it ends.
    await session.turn(last + 3 * DAY);
    await session.serve(last + 3 * DAY);
    await session.turn(last + 3 * DAY + 10 * HOUR);
    expect(await session.serve(last + 3 * DAY + 10 * HOUR)).toEqual({ summarized: [20], learned: [[20]] });

    // So is one that began after a turn with nothing in it, however often it is looked at meanwhile.
    const again = last + 6 * DAY;
    await session.serve(again - DAY);
    await session.turn(again, { origin: 'system', text: '<task-notification><status>completed</status></task-notification>', replies: ['Noted.'] });
    await session.serve(again);
    await session.turn(again + HOUR / 6);
    await session.serve(again + HOUR / 6);
    await session.turn(again + 9 * HOUR, { parent: uuid(922) });
    await session.serve(again + 9 * HOUR);
    await session.turn(again + 10 * HOUR);
    expect(await session.serve(again + 10 * HOUR)).toEqual({ summarized: [23], learned: [[23]] });
  });
});

it('learns from another session while the one at work waits for a summary that failed', async () => {
  await withDocumentStores(async (db) => {
    const worker = await cardWorker(db);
    const start = NOW - DAY;
    const turn = (sessionId: string, serial: number, at: number) => {
      setSystemTime(at);
      return capture(db, sessionId, [{ id: uuid(serial), text: `Work on part ${serial}`, at, replies: ['Done.'] }], 'project', at);
    };
    /** The next run a runner is given, and the one session it is about. */
    const next = async (at: number) => {
      const claimed = await worker.poll(at);
      if (!claimed.claimed) return null;
      const tool = claimed.run.task === 'turn-cards' ? 'myco_run_cards' : 'myco_run_learning';
      const material = await worker.call(claimed.run.runToken, tool, { op: 'material' }) as { revision: string; session_id: string; turns?: { turn_key: string }[] };
      return { ...claimed.run, tool, ...material };
    };
    const summarize = async (run: NonNullable<Awaited<ReturnType<typeof next>>>, at: number) => {
      await worker.call(run.runToken, run.tool, { op: 'write', revision: run.revision, cards: run.turns!.map(({ turn_key }) => ({ turns: [turn_key], signal: 'low', card: EMPTY_CARD })) });
      await worker.call(run.runToken, 'myco_run', { op: 'report', action: CARD_REPORT_ACTION, summary: 'done', audit: RUN_AUDIT });
      await endLeasedRun(worker.env, { principal: worker.principal, now: at }, { projectId: 'project', runId: run.id, attemptId: run.attemptId, status: 'completed' });
    };
    await turn('quiet', 950, start);
    for (let hour = 0; hour <= 8; hour++) {
      await turn('busy', 960 + hour, start + hour * HOUR);
      await publish(db, start + hour * HOUR, worker.bindings.BUCKET);
    }
    const due = start + 8 * HOUR;
    for (const sessionId of ['busy', 'quiet']) {
      const run = (await next(due))!;
      expect(run).toMatchObject({ task: 'turn-cards', session_id: sessionId });
      await summarize(run, due);
    }
    await advanceLearningDeadlines(db, due);
    // The turn at work pauses for ten minutes, so its summary is due before its session may be learned from.
    const paused = due + HOUR / 4;
    setSystemTime(paused);
    await publish(db, paused, worker.bindings.BUCKET);
    const failing = (await next(paused))!;
    expect(failing).toMatchObject({ task: 'turn-cards', session_id: 'busy' });
    await endLeasedRun(worker.env, { principal: worker.principal, now: paused }, { projectId: 'project', runId: failing.id, attemptId: failing.attemptId, status: 'failed' });
    expect(await next(paused)).toMatchObject({ task: 'extract-curate', session_id: 'quiet' });
  });
});
