import { setAgents } from './helpers/agents-list.js';
import { queuedWaits } from '@myco-server-worker/db/runs/queue.js';
import { runnerCredential, runnerWorker } from './helpers/worker-principal.js';
import { afterEach, describe, expect, it } from 'bun:test';
import { claimNextRun } from '@myco-server-worker/core/harness.js';
import { type OfferedHarness } from '@myco-server-worker/core/worker-selection.js';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { sqliteEnv, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { connectRepository, githubFixture, withApp } from './helpers/github-app.js';
import { capabilitiesRequiredBy } from '@goondocks/myco-shared/repository';
import { type Database } from 'bun:sqlite';
import { NEXT_RETIRED_RUNNER_HARNESSES } from '@myco-server-worker/db/schema-vNEXT-retired-runner-harnesses.js';
import { applySchemaSteps } from './helpers/migrate.js';
import { schemaSqlite } from './helpers/schema-image.js';
import { sqliteD1 } from './helpers/d1.js';

const NOW = 4_000_000_000_000;
const OFFER = { id: 'claude-code', authenticated: true, profile: { model: 'flag' as const, efforts: ['low', 'medium', 'high', 'xhigh'] } };
const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); });

async function rig(workerLogin = true, sqlite?: Database) {
  const f = sqliteEnv({ workerLogin, sqlite });
  cleanups.push(() => f.sqlite.close());
  turnOnGatedCapabilities(f.sqlite, ['proj_1']);
  await ensureMember(f.db, 'mem_worker', NOW, 'admin', 'worker');
  const token = await runnerCredential(f.db, 'fixture', NOW);
  f.sqlite.run(`INSERT INTO agents (id,name,source,enabled,created_at) VALUES ('myco-agent','a','built-in',1,?)`, [NOW]);
  await connectRepository(withApp(f.serverEnv, githubFixture()), 'proj_1', { actor: 'mem_worker', now: NOW });
  const queue = (id: string, task = 'vault-seed') => f.sqlite.run(`INSERT INTO agent_runs
    (project_id,id,agent_id,task,status,queued_at,held_by,instruction,run_context)
    VALUES ('proj_1',?,'myco-agent',?,'queued',?,'worker','read the project','{}')`, [id, task, NOW]);
  const claim = (harnesses: readonly OfferedHarness[] = [OFFER], capabilities: readonly string[] = capabilitiesRequiredBy('vault-seed')) => claimNextRun(f.serverEnv, { principal: runnerWorker(token.tokenId, 'fixture'), harnesses, capabilities, now: NOW });
  const writer = settingsWriter(f.db);
  return { ...f, queue, claim, writer, token };
}

async function holds(r:Awaited<ReturnType<typeof rig>>,ids:readonly string[]) {
  const waits=await queuedWaits(r.db,{projectId:'proj_1'},ids);
  return ids.map(id=>({id,held_by:waits.get(id)?.reason ?? null}));
}
async function hold(r:Awaited<ReturnType<typeof rig>>,id:string) {
  return {held_by:(await holds(r,[id]))[0]!.held_by};
}

describe('task execution profiles', () => {

  it('holds work after upgrading a server that named only retired agents, instead of sending it to any agent', async () => {
    const sqlite = schemaSqlite({ through: NEXT_RETIRED_RUNNER_HARNESSES - 1 });
    sqlite.run("INSERT INTO projects (project_id,name,created_at) VALUES ('proj_1','a',0)");
    sqlite.run("INSERT INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES ('worker.harness_fallback',?,1,'fixture')", [JSON.stringify(['cursor', 'grok-build'])]);
    await applySchemaSteps(sqliteD1(sqlite));
    const r = await rig(true, sqlite);
    r.queue('fallback_only');
    expect(await r.claim()).toMatchObject({ claimed: false });
    expect(await hold(r, 'fallback_only')).toEqual({ held_by: 'agent_not_listed:' });
  });

  it('keeps a pinned task waiting for its agent until a list names another, which then runs its own model', async () => {
    const r = await rig();
    await r.writer.setLeaf('agent.tasks', { 'vault-seed': { harness: 'opencode', model: 'anthropic/claude-pinned', reasoningLevel: 'high' } }, 'mem_worker', NOW);
    r.queue('fallback');
    expect(await r.claim()).toMatchObject({ claimed: false });
    expect(await hold(r, 'fallback')).toEqual({ held_by: 'agent_missing:opencode' });
    await setAgents(r.db, [{ agent: 'claude-code' }], NOW);
    expect(await r.claim()).toMatchObject({ claimed: true, run: { harness: 'claude-code', profile: { tier: 'high', model: 'opus', effort: 'high', sources: { model: 'default' } } } });
  });

  it('refuses older and unsupported offers before minting a run credential and names the hold', async () => {
    for (const offer of [{ id: 'claude-code', authenticated: true }, { ...OFFER, profile: { model: 'none' as const, efforts: ['medium'] } }]) {
      const r = await rig();
      r.queue('run_held');
      const before = r.sqlite.query(`SELECT COUNT(*) AS n FROM member_credentials`).get();
      expect(await r.claim([offer])).toEqual({ claimed: false, reason: 'no_harness' });
      expect(await hold(r,'run_held')).toEqual({ held_by: 'profile_unsupported:claude-code' });
      expect(r.sqlite.query(`SELECT COUNT(*) AS n FROM member_credentials`).get()).toEqual(before);
    }
  });
});
