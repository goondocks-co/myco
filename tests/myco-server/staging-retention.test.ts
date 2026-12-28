/**
 * Which staged recovery payloads a Deployment keeps, and what the job that releases them asks for.
 *
 * Selection is pure, so the policy is under test here without a store: what survives, what goes, and in what
 * order. The producer is a stand-in that records the requests it receives; the deletion itself, its ordering and
 * its tombstone are proven against the real Durable Object and bucket in the runtime harness.
 *
 * The one case an owner feels is the last good staging: at every policy value, including one, a complete staging
 * survives the attempt that would replace it.
 */
import { expect, it } from 'bun:test';
import { acquireRecoveryHold, releaseRecoveryHold } from '@myco-server-worker/db/recovery/holds.js';
import {
  keptStagings,
  KEEP_STAGINGS_SETTING,
  prunableStagings,
  stagingPruneDue,
  stagingPrunePolicy,
  type RetainedStaging,
} from '@myco-server-worker/core/staging-retention.js';
import type { StagingPrunePolicy, StagingPruneRequest } from '@myco-server-worker/core/recovery-producer.js';
import { sqliteEnv } from './helpers/fixtures.js';

/** One attempt as retention reads it, with nothing of it released yet. */
const attempt = (id: number, stage: string, holdToken: string | null = null, pruneStartedAt: number | null = null): RetainedStaging =>
  ({ id, stage, holdToken, pruneStartedAt });

const complete = (...ids: number[]): RetainedStaging[] => ids.map((id) => attempt(id, 'complete'));

it('counts the newest complete staging toward the policy, and keeps one at every value', () => {
  // One is the floor: a value below it is clamped rather than obeyed, so no policy releases the last good staging.
  for (const keep of [1, 0, -4, 0.5]) expect(prunableStagings(complete(1, 2, 3), keep)).toEqual([1, 2]);
  expect(prunableStagings(complete(7), 1)).toEqual([]);
});

it('keeps the last good staging while the attempt that would replace it is still running', () => {
  // The ordinary cadence: yesterday's complete staging and today's attempt, at the tightest policy there is.
  for (const stage of ['export', 'download', 'inventory', 'copy', 'unconfirmed', 'failed']) {
    expect(prunableStagings([attempt(1, 'complete'), attempt(2, stage)], 1)).toEqual([]);
  }
});

it('releases nothing whose state says its payload is still wanted', () => {
  const rows = [
    attempt(1, 'complete'), attempt(2, 'complete'),
    attempt(3, 'export'), attempt(4, 'download'), attempt(5, 'inventory'), attempt(6, 'copy'),
    attempt(7, 'unconfirmed'), attempt(8, 'downloaded'), attempt(9, 'complete'),
  ];
  // Advancing, publication-uncertain and legacy download-only attempts are none of retention's business.
  expect(prunableStagings(rows, 1)).toEqual([1, 2]);
});

it('releases nothing carrying a hold the Deployment holds open', () => {
  const rows = [attempt(1, 'complete', 'tok-1'), attempt(2, 'complete', 'tok-2'), attempt(3, 'complete', 'tok-3')];
  expect(prunableStagings(rows, 1, ['tok-1'])).toEqual([2]);
  expect(prunableStagings(rows, 1, ['tok-1', 'tok-2'])).toEqual([]);
});

/** A Deployment with a producer that records what retention asks of it. */
async function deployment(options: { keep?: number | string; pending?: number; refuse?: string; hang?: boolean } = {}) {
  const fixture = sqliteEnv();
  if (options.keep !== undefined) {
    fixture.sqlite.query('INSERT INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES (?, ?, 1, \'mem_machine_1\')')
      .run(KEEP_STAGINGS_SETTING, JSON.stringify(options.keep));
  }
  const asked: StagingPruneRequest[] = [];
  const read: StagingPrunePolicy[] = [];
  let pending = options.pending ?? 0;
  const port = {
    admission: { ready: true as const },
    admit: async () => { throw new Error('this test admits nothing'); },
    settleHold: async () => ({ state: 'retired' as const }),
    status: async () => { throw new Error('this test reads no status'); },
    noteSchemaDrift: async () => { throw new Error('this test fails no attempt'); },
    pendingStagingPrunes: async (policy: StagingPrunePolicy) => {
      read.push(policy);
      if (options.hang === true) return new Promise<number>(() => {});
      return pending;
    },
    pruneStagings: async (request: StagingPruneRequest) => {
      asked.push(request);
      const released = options.refuse === undefined ? Math.min(pending, 1) : 0;
      pending -= released;
      return {
        releasedFiles: released * 3, releasedStagings: released, pending,
        refused: options.refuse ?? null,
      };
    },
  };
  const env = { ...fixture.serverEnv, recovery: port } as never as Parameters<typeof stagingPruneDue>[0];
  return { fixture, env, asked, read, close: () => fixture.sqlite.close() };
}

it('reads the leaf as a count, and a count its rule refuses as keep everything', async () => {
  for (const [stored, expected] of [[1, 1], [5, 5], [0, null], [-2, null], ['two', null], [3.7, null]] as Array<[number | string, number | null]>) {
    const d = await deployment({ keep: stored });
    try {
      expect(await keptStagings((d.env as unknown as { db: Parameters<typeof keptStagings>[0] }).db)).toBe(expected);
    } finally { d.close(); }
  }
});

it('protects the holds this Deployment holds open, and stops protecting a released one', async () => {
  const d = await deployment({ keep: 1 });
  try {
    const db = (d.env as unknown as { db: Parameters<typeof acquireRecoveryHold>[0] }).db;
    await acquireRecoveryHold(db, 'tok-producer', 1_000);
    await acquireRecoveryHold(db, 'tok-operator', 1_000, 'operator');
    const policy = (await stagingPrunePolicy(d.env as never))!;
    expect([policy.keep, [...policy.protect].sort()]).toEqual([1, ['tok-operator', 'tok-producer']]);

    await releaseRecoveryHold(db, 'tok-producer', 2_000, 'retired');
    expect((await stagingPrunePolicy(d.env as never))!.protect).toEqual(['tok-operator']);
  } finally { d.close(); }
});
