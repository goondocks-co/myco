/**
 * Agent runs through the product surface.
 *
 * A project that has run nothing answers an empty page, and 404 names only a
 * project this caller may not see. A failed run is visible as failed with its
 * record. Nothing the harness stored for its own use — the resolved provider
 * configuration in `checkpoints` and `execution_overrides` among it — leaves
 * through these reads.
 */
import { describe, expect, it } from 'bun:test';
import { sqliteEnv } from './helpers/fixtures.js';
import { asOwner, OWNER_ENV } from './helpers/owner.js';
import worker from '@myco-server-worker/index.js';

const AGENT = 'agent_1';
const NOW = 1_700_000_000_000;
const CANARY = 'sk-canary';

interface RunSeed {
  id: string;
  project?: string;
  status?: string;
  task?: string;
  startedAt?: number;
  completedAt?: number | null;
  error?: string | null;
  checkpoints?: string | null;
  resumeStatus?: string | null;
}

async function harness() {
  const fixture = sqliteEnv();
  const env = { ...fixture.env, ...OWNER_ENV };
  for (const project of ['proj_1', 'proj_2']) {
    fixture.sqlite.query(`INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES (?, ?, ?)`).run(project, project, NOW);
  }
  fixture.sqlite.query(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES (?, 'a', 'built-in', 1, ?)`).run(AGENT, NOW);
  const seed = (run: RunSeed) => {
    fixture.sqlite.query(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at, completed_at, error, checkpoints, resume_status,
        execution_overrides, run_context, cost_data, tokens_used, cost_usd, cost_source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1234, 0.5, 'actual')`)
      .run(run.project ?? 'proj_1', run.id, AGENT, run.task ?? 'digest', run.status ?? 'completed', run.startedAt ?? NOW, run.completedAt ?? null,
        run.error ?? null, run.checkpoints ?? null, run.resumeStatus ?? null,
        JSON.stringify({ provider: { apiKey: CANARY } }), `context ${CANARY}`, JSON.stringify({ apiKey: CANARY }));
  };
  const get = async (path: string): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await worker.fetch(await asOwner(fixture.db, path), env);
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  return { ...fixture, env, get, seed };
}

const ids = (body: Record<string, unknown>): string[] => (body.rows as { id: string }[]).map((r) => r.id);

describe('an empty answer is not a missing one', () => {
  it('answers 404 for a run held under another project, never that project\'s row', async () => {
    const { get, seed } = await harness();
    seed({ id: 'run_other', project: 'proj_2' });
    expect((await get('/api/projects/proj_1/runs/run_other')).status).toBe(404);
    expect(ids((await get('/api/projects/proj_1/runs')).body)).toEqual([]);
  });
});

describe('nothing stored for the harness leaves through the reads', () => {
  it('answers list and detail with no provider key, no provider configuration, and no run context, wherever the row holds them', async () => {
    const { get, seed } = await harness();
    seed({
      id: 'r_secret',
      checkpoints: JSON.stringify({ schemaVersion: 2, harness: 'h', providerConfig: { type: 'openai', apiKey: CANARY }, phases: { p: { status: 'completed', updatedAt: 1 } } }),
    });
    const list = JSON.stringify((await get('/api/projects/proj_1/runs')).body);
    const detail = JSON.stringify((await get('/api/projects/proj_1/runs/r_secret')).body);
    for (const [name, text] of [['list', list], ['detail', detail]] as const) {
      expect({ name, canary: text.includes(CANARY), providerConfig: text.includes('providerConfig'), context: text.includes('context '), checkpoints: text.includes('checkpoints') })
        .toEqual({ name, canary: false, providerConfig: false, context: false, checkpoints: false });
    }
    expect(detail).toContain('"phases":[{"name":"p"');
  });
});
