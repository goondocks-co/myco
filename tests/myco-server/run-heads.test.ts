import { claimedEntry } from './helpers/agents-list.js';
import { expect, it } from 'bun:test';
import { budgetFixture } from './helpers/budget-fixture.js';
import { dispatchLoad, admissionReady } from '@myco-server-worker/db/runs/live.js';
import { recordQueueHolder } from '@myco-server-worker/db/runs/queue.js';
import { todayQueued } from '@myco-server-worker/db/runs/now.js';
import { catchUpProjections } from '@myco-server-worker/db/projections/catchup.js';

import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { readWorkNow } from '@myco-server-worker/read/work-now.js';

import { schemaD1Root } from './helpers/schema-template.js';
import { resetProjectionCatchup } from './helpers/projection-rebuild.js';

it('guards simultaneous claims with one resolved concurrency limit and releases capacity once', async () => {
  const f = await budgetFixture();
  try {
    f.serverEnv.fleet = 3;
    await settingsWriter(f.db).setLeaf('agent.limits.concurrent_runs', 1, 'mem_worker', f.now);
    const a = f.queue('a', 'manual'), b = f.queue('b', 'manual');
    const outcomes = await Promise.all([f.claim(a), f.claim(b)]);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(await dispatchLoad(f.db, 'title-summary', f.now)).toMatchObject({ liveRuns: 1 });
    const claimed = outcomes.find(row => row !== null)!;
    f.sqlite.run("UPDATE agent_runs SET status='completed' WHERE project_id=? AND id=?", [claimed.projectId, claimed.id]);
    f.sqlite.run("UPDATE agent_runs SET status='completed' WHERE project_id=? AND id=?", [claimed.projectId, claimed.id]);
    expect(await dispatchLoad(f.db, 'title-summary', f.now)).toMatchObject({ liveRuns: 0 });
    expect(await f.claim(claimed.id === a.id ? b : a)).not.toBeNull();
  } finally { f.sqlite.close(); }
});

it('rolls back admission counts and queue consumption when a companion write fails', async () => {
  const f = await budgetFixture();
  try {
    f.queue('atomic', 'manual');
    await expect(f.db.batch([
      f.db.prepare("UPDATE agent_runs SET status='running' WHERE project_id='proj_1' AND id='atomic' RETURNING id"),
      f.db.prepare("INSERT INTO projects(project_id,name,created_at) VALUES('proj_1','duplicate',1)"),
    ])).rejects.toThrow();
    expect(await dispatchLoad(f.db, 'title-summary', f.now)).toMatchObject({ liveRuns: 0 });
    expect(await todayQueued(f.db, { projectId: 'proj_1' })).toMatchObject([{ count: 1, oldest_id: 'atomic' }]);
  } finally { f.sqlite.close(); }
});

it('settles one same-run claim and preserves every admission fact on refusal on SQLite and D1', async () => {
  const { Miniflare, convertV4MiniflareOptions } = await import('miniflare');
  const { completeBudgetMigration } = await import('@myco-server-worker/db/meta/budget-activation.js');
  const { claimQueuedRun } = await import('@myco-server-worker/core/worker-claim.js');
  const { PROFILE } = await import('./helpers/budget-fixture.js');
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: 'export default {fetch(){return new Response(null)}}',
    compatibilityDate: '2026-07-01', d1Databases: ['DB'], resourcePersistencePath: await schemaD1Root() }));
  const f = await budgetFixture();
  try {
    await settingsWriter(f.db).setLeaf('agent.limits.concurrent_runs', 1, 'mem_worker', f.now);
    const candidate = f.queue('contended', 'manual'), waiting = f.queue('waiting', 'manual');
    const d1 = await mf.getD1Database('DB');
    for (const table of ['members', 'member_credentials', 'runners', 'runner_credentials', 'projects', 'agents', 'project_capabilities', 'project_settings', 'deployment_settings', 'agent_runs']) {
      for (const row of f.sqlite.query<Record<string,unknown>,[]>(`SELECT * FROM ${table}`).all()) {
        const columns = Object.keys(row);
        await d1.prepare(`INSERT OR REPLACE INTO ${table}(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`).bind(...Object.values(row)).run();
      }
    }
    await completeBudgetMigration(d1, f.now);
    for (const db of [f.db, d1]) {
      const claim = (run: typeof candidate) => claimQueuedRun({ ...f.serverEnv, db }, run,
        { worker: f.principal, leaseExpiresAt: f.now + 60_000, harness: 'codex', entry: claimedEntry('codex'), profile: PROFILE, now: f.now });
      const results = await Promise.all([claim(candidate), claim(candidate)]);
      expect(results.filter(result => result !== null)).toHaveLength(1);
      expect((await db.prepare("SELECT run_id FROM agent_run_attempts WHERE run_id='contended'").all()).results).toEqual([{ run_id: 'contended' }]);
      const snapshot = async () => Promise.all(['run_live', 'task_due', 'task_runtime', 'admission_contribution'].map(async table =>
        (await db.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all()).results));
      const before = await snapshot();
      expect(await claim(waiting)).toBeNull();
      expect(await snapshot()).toEqual(before);
      expect((await db.prepare("SELECT run_id FROM agent_run_attempts WHERE run_id='waiting'").all()).results).toEqual([]);
    }
  } finally { f.sqlite.close(); await mf.dispose(); }
}, 60_000);

it('shows the real wait after catch-up readies a run refused while the queue builds', async () => {
  const f = await budgetFixture();
  try {
    const { claimNextRun } = await import('@myco-server-worker/core/harness.js');
    const { offeredHarness } = await import('./helpers/offered-harness.js');
    f.queue('building-manual', 'manual');
    await resetProjectionCatchup(f.db);
    const { recordQueued } = await import('@myco-server-worker/db/runs/claim.js');
    expect(await recordQueued(f.db, { projectId: 'proj_1' }, {
      id: 'new-dispatch', agentId: 'myco-agent', task: 'title-summary', provider: null, model: null,
      heldBy: 'queue_building', queuedAt: f.now, dispatchSpec: JSON.stringify({ actor: 'mem_worker' }),
    })).toBe(true);
    await recordQueueHolder(f.db, { projectId: 'proj_1' }, 'new-dispatch', 'queue_building');
    expect(await claimNextRun(f.serverEnv, {
      principal: f.principal, harnesses: [offeredHarness('codex')], now: f.now,
    })).toEqual({ claimed: false, reason: 'at_limit' });
    expect((await readWorkNow(f.serverEnv, { kind: 'named', projectIds: ['proj_1'] }, { kind: 'named', projectIds: ['proj_1'] }, f.now, false)).waiting)
      .toContainEqual(expect.objectContaining({ count: null, why: 'Waiting for the work queue to be ready.' }));
    await catchUpProjections(f.db);
    expect(await admissionReady(f.db)).toBe(true);
    const waiting = (await readWorkNow(f.serverEnv, { kind: 'named', projectIds: ['proj_1'] }, { kind: 'named', projectIds: ['proj_1'] }, f.now, false)).waiting;
    expect(waiting).toContainEqual(expect.objectContaining({ count: 2, why: expect.stringContaining('runner') }));
    expect(waiting.some(row => row.why.includes('queue to be ready'))).toBe(false);
  } finally { f.sqlite.close(); }
});
