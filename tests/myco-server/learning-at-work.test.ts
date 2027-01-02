import { afterAll, afterEach, beforeAll, expect, it, setSystemTime } from 'bun:test';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { endLeasedRun } from '@myco-server-worker/core/harness.js';
import { CARD_REPORT_ACTION, EXTRACTION_REPORT_ACTION } from '@myco-server-worker/core/run-postconditions.js';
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
  const turn = async (at: number) => {
    setSystemTime(at);
    const id = uuid(900 + order.length);
    order.push(id);
    await capture(db, 'busy', [{ id, text: `Work on part ${order.length}`, at, replies: ['Done.'] } satisfies Turn], 'project', at);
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
  });
});
