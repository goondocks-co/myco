/**
 * The Project's plans, read as one list and as the measures surface reads them.
 *
 * Two surfaces are held here: the plan list a reader browses, and the measures
 * route. Both are owner reads over rows the Deployment already holds, and both
 * must tell an empty Project apart from one this caller may not see.
 */
import { describe, expect, it } from 'bun:test';
import { sqliteEnv } from './helpers/fixtures.js';
import { asOwner, OWNER_ENV } from './helpers/owner.js';
import worker from '@myco-server-worker/index.js';
import { catchUpProjections } from '@myco-server-worker/db/projections/catchup.js';
import { resetProjectionCatchup } from './helpers/projection-rebuild.js';

const NOW = 1_700_000_000_000;

async function harness() {
  const fixture = sqliteEnv();
  const env = { ...fixture.env, ...OWNER_ENV };
  fixture.sqlite.query(`INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES ('proj_1', 'proj_1', ?)`).run(NOW);
  const get = async (path: string): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await worker.fetch(await asOwner(fixture.db, path), env);
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const plan = (key: string, over: { status?: string; title?: string; content?: string; session?: string; at?: number } = {}) => {
    const at = over.at ?? NOW;
    fixture.sqlite.query(`INSERT INTO plans (project_id, plan_key, session_id, event_id, machine_id, title, content, content_hash, status, created_at, updated_at, token_id, received_at)
                          VALUES ('proj_1', ?, ?, ?, 'm1', ?, ?, ?, ?, ?, ?, 'tok_1', ?)`)
      .run(key, over.session ?? 'sess_1', `ev_${key}`, over.title ?? `Plan ${key}`, over.content ?? null, `hash_${key}`, over.status ?? 'active', at, at, at);
  };
  return { ...fixture, env, get, plan };
}

describe('a Project\'s plans', () => {
  it('answers 200 with an empty list for a Project that has written none, and 404 for one this caller cannot see', async () => {
    const { get } = await harness();
    const empty = await get('/api/projects/proj_1/plans');
    expect({ status: empty.status, plans: (empty.body.plans as unknown[]).length }).toEqual({ status: 200, plans: 0 });
    expect((await get('/api/projects/absent/plans')).status).toBe(404);
  });
});

describe('the measures route', () => {

  it('withholds figures until catch-up is complete and reports phase progress', async () => {
    const { get, db, sqlite } = await harness();
    try {
      await resetProjectionCatchup(db);
      sqlite.exec("UPDATE projection_catchup SET done=1 WHERE projection='kpi' AND phase='sessions'");
      const { status, body } = await get('/api/kpis?window=7');
      expect(status).toBe(200);
      expect(Object.keys(body).sort()).toEqual(['asOf', 'metricVersion', 'progress', 'since', 'state', 'windowDays', 'windowEnd', 'windowStart']);
      expect(body.state).toBe('building');
      expect(body.progress).toEqual({ completed: 1, total: 7 });
      while ((await catchUpProjections(db)).more);
      const ready = await get('/api/kpis?window=7');
      expect(ready.body.state).toBe('ready');
      expect(ready.body.promptsServed).toBe(0);
      sqlite.exec("DELETE FROM projection_catchup WHERE projection='kpi' AND phase='sessions'");
      const missing = await get('/api/kpis?window=7');
      expect(missing.body.state).toBe('building');
      expect(missing.body.progress).toEqual({ completed: 6, total: 7 });
    } finally { sqlite.close(); }
  });
});
