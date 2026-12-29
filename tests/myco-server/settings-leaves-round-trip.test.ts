/**
 * The Settings leaves the dashboard edits, round-tripped one at a time.
 *
 * The silent-data-loss shape this guards is a write that carries a whole document:
 * one field saved, every sibling field overwritten with whatever the form happened
 * to hold. The 2.0 write path cannot take that shape — a write names one leaf and
 * carries one value — and this holds it: each of the leaves the dashboard exposes
 * is written in turn, and after every write each other leaf still reads back the
 * value it held.
 *
 * Driven over the HTTP route rather than against the writer, so the surface, the
 * validated operation and the store are all in the path a form actually takes.
 */
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { asOwner, asOwnerPut, OWNER_ENV } from './helpers/owner.js';

/**
 * The leaves §7.8 names as the 2.0 Settings surface, with a value each that
 * satisfies its rule: the session-start instructions, the raw
 * retention window, the import bounds, and the per-task ceilings.
 */
const LEAVES: ReadonlyArray<[leaf: string, value: unknown]> = [
  ['instructions.template', '# House rules\n\nRead the ledger first.'],
  ['sharing.terms', 'Client work stays off this server.'],
  ['retention.raw_days', 30],
  ['import.enabled', true],
  ['import.window_days', 45],
  ['import.max_sessions_per_harness', 25],
  ['agent.limits.concurrent_runs', 3],
  ['agent.budget.daily_usd', 23.50],
  ['agent.limits.task_concurrent_runs', 1],
  ['agent.limits.task_runs_per_hour', 6],
];

async function harness() {
  const fixture = sqliteEnv();
  const env = { ...fixture.env, ...OWNER_ENV };
  const put = async (leaf: string, value: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await worker.fetch(await asOwnerPut(fixture.db, `/api/settings/${encodeURIComponent(leaf)}`, { value }), env);
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  /** Every leaf the server holds a value for, by name. */
  const stored = async (): Promise<Map<string, unknown>> => {
    const res = await worker.fetch(await asOwner(fixture.db, '/api/settings'), env);
    const body = await res.json() as { leaves: Array<{ leaf: string; configured: boolean; value: unknown }> };
    return new Map(body.leaves.filter((l) => l.configured).map((l) => [l.leaf, l.value]));
  };
  return { ...fixture, env, put, stored };
}

describe('the Settings leaves the dashboard exposes', () => {
  it('writes one leaf at a time and leaves every sibling it already held intact', async () => {
    const { put, stored } = await harness();
    const expected = new Map<string, unknown>();
    for (const [leaf, value] of LEAVES) {
      const written = await put(leaf, value);
      expect({ leaf, status: written.status, applied: written.body.applied }).toEqual({ leaf, status: 200, applied: true });
      expected.set(leaf, value);
      // After each write, every leaf written so far still reads back its own value.
      expect({ leaf, stored: Object.fromEntries(await stored()) }).toEqual({ leaf, stored: Object.fromEntries(expected) });
    }
  });
});
