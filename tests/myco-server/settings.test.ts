/**
 * Deployment Settings — the one validated write path (#915 L2).
 *
 * Every write validates, authorizes, persists, records its actor, and re-arms.
 * Capability reads default on and preserve explicit per-Project opt-outs.
 */
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { settingsWriter, instructionsTemplate, DEPLOYMENT_LEAVES, INSTRUCTIONS_TEMPLATE_LEAF, PROJECT_CAPABILITIES, RETIRED_LEAVES } from '@myco-server-worker/core/settings.js';
import { INSTRUCTIONS_TEMPLATE_MAX_BYTES } from '@myco-server-worker/constants.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { issueMemberToken } from './helpers/member-token.js';
import { PROJECT_HEADER, PROTOCOL_HEADER, SERVER_PROTOCOL } from '@myco-server-worker/constants.js';
import { seededSqlite } from './helpers/d1.js';
import { envelope, sqliteEnv, uuid } from './helpers/fixtures.js';
import { schemaSqlite } from './helpers/schema-template.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { NEXT_CURATION_WHOLE_BASE } from '@myco-server-worker/db/schema-vNEXT-curation-whole-base.js';
import { changingAtStatement } from './helpers/store-faults.js';

function rig(opts: Parameters<typeof settingsWriter>[1] = {}) {
  const sqlite = seededSqlite();
  const db = sqliteRelationalStore(sqlite);
  return { sqlite, db, w: settingsWriter(db, { target: 'bun', ...opts }) };
}

describe('deployment settings', () => {
  it('patches the live task entry when a malformed entry is concurrently repaired', async () => {
    for (const tier of [null, 'high'] as const) {
      const r = rig();
      r.sqlite.run(`INSERT INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES ('agent.tasks',?,1,'historic')`, [
        JSON.stringify({ 'title-summary': 'broken', 'canopy-map': { schedule: { intervalSeconds: 600 } } }),
      ]);
      const repaired = {
        'title-summary': { reasoningLevel: 'low', schedule: { maxRunsPerDay: 7 }, harness: 'claude-code', model: 'sonnet' },
        'canopy-map': { schedule: { intervalSeconds: 600 } },
      };
      const raced = changingAtStatement(r.db, 'settings.put', () => {
        r.sqlite.run(`UPDATE deployment_settings SET value = ? WHERE leaf = 'agent.tasks'`, [JSON.stringify(repaired)]);
      });
      expect(await settingsWriter(raced.store).setTaskTier('title-summary', tier, 'mem_editor', 2)).toEqual({ applied: true });
      expect(raced.landed()).toBe(true);
      expect(JSON.parse((r.sqlite.query(`SELECT value FROM deployment_settings WHERE leaf='agent.tasks'`).get() as { value: string }).value))
        .toEqual({
          'title-summary': { ...(tier === null ? {} : { reasoningLevel: tier }), schedule: { maxRunsPerDay: 7 }, harness: 'claude-code', model: 'sonnet' },
          'canopy-map': { schedule: { intervalSeconds: 600 } },
        });
    }
  });

  it('keeps the last reset actor and time after the configured row is deleted', async () => {
    const r = rig();
    expect(await r.w.setLeaf('cortex.spores.max_per_prompt', 4, 'mem_writer', 1_000)).toEqual({ applied: true });
    expect(await r.w.resetLeaf('cortex.spores.max_per_prompt', 'mem_resetter', 2_000)).toEqual({ applied: true });
    expect((await r.w.leaves())['cortex.spores.max_per_prompt']).toBeUndefined();
    expect(r.sqlite.query(`SELECT reset_by, reset_at FROM deployment_setting_resets WHERE leaf='cortex.spores.max_per_prompt'`).get())
      .toEqual({ reset_by: 'mem_resetter', reset_at: 2_000 });
    expect(await r.w.resetLeaf('cortex.spores.max_per_prompt', 'mem_other', 3_000)).toEqual({ applied: true });
    expect(r.sqlite.query(`SELECT reset_by, reset_at FROM deployment_setting_resets WHERE leaf='cortex.spores.max_per_prompt'`).get())
      .toEqual({ reset_by: 'mem_other', reset_at: 3_000 });
  });

  it('sets a leaf, records who set it, and reads it back', async () => {
    const r = rig();
    expect(await r.w.setLeaf('cortex.spores.max_per_prompt', 5, 'mem_1', 1_000)).toEqual({ applied: true });
    expect(await r.w.leaves()).toEqual({ 'cortex.spores.max_per_prompt': { value: 5, updatedAt: 1_000, updatedBy: 'mem_1' } });
    expect(r.sqlite.query(`SELECT updated_by, updated_at FROM deployment_settings WHERE leaf='cortex.spores.max_per_prompt'`).get())
      .toEqual({ updated_by: 'mem_1', updated_at: 1_000 });
  });

  it('refuses a leaf that is not Deployment tier, storing nothing', async () => {
    const r = rig();
    // `capture.*` is member-local by the §7.8 ledger. A Deployment accepting it is
    // one machine's preference silently becoming everyone's.
    expect(await r.w.setLeaf('capture.buffer_max_events', 99, 'mem_1', 1_000))
      .toEqual({ applied: false, refusal: { reason: 'not_deployment_tier', leaf: 'capture.buffer_max_events' } });
    expect(await r.w.leaves()).toEqual({});
  });

  it('refuses an unknown leaf rather than storing a value nothing reads', async () => {
    const r = rig();
    expect(await r.w.setLeaf('not.a.setting', 1, 'mem_1', 1_000))
      .toMatchObject({ applied: false, refusal: { reason: 'not_deployment_tier' } });
  });

  it('replaces a leaf in place and carries the new actor', async () => {
    const r = rig();
    await r.w.setLeaf('instructions.template', 'first', 'mem_1', 1_000);
    await r.w.setLeaf('instructions.template', 'other', 'mem_2', 2_000);
    expect((await r.w.leaves())['instructions.template']?.value).toBe('other');
    expect((r.sqlite.query(`SELECT COUNT(*) c FROM deployment_settings`).get() as any).c).toBe(1);
    expect(r.sqlite.query(`SELECT updated_by FROM deployment_settings WHERE leaf='instructions.template'`).get()).toEqual({ updated_by: 'mem_2' });
  });

  it('does not persist or re-arm a write it refuses', async () => {
    // Order is the property: a write that persists before it authorizes has already
    // happened by the time it is refused.
    const rearmed: string[] = [];
    const r = rig({ authorize: async () => false, rearm: async ({ leaf }) => { rearmed.push(leaf); } });
    expect(await r.w.setLeaf('embedding.model', 'x', 'mem_1', 1_000))
      .toEqual({ applied: false, refusal: { reason: 'unauthorized', leaf: 'embedding.model' } });
    expect(await r.w.leaves()).toEqual({});
    expect(rearmed).toEqual([]);
  });

  it('re-arms after persisting, and only for a write that landed', async () => {
    const rearmed: string[] = [];
    const r = rig({ rearm: async ({ leaf }) => { rearmed.push(leaf); } });
    await r.w.setLeaf('agent.scheduled_tasks_enabled', false, 'mem_1', 1_000);
    await r.w.setLeaf('capture.buffer_max_events', 1, 'mem_1', 1_000);
    expect(rearmed).toEqual(['agent.scheduled_tasks_enabled']);
  });

  it('sends every authorization decision the leaf, the value and the actor', async () => {
    // The value travels with the decision: the requirement is derived from it, and a
    // redirect can hide inside a document leaf that names no gated leaf.
    const seen: Array<{ leaf: string; value?: unknown; actor: string }> = [];
    const r = rig({ authorize: async (c) => { seen.push(c); return true; } });
    await r.w.setLeaf('embedding.provider', 'ollama', 'mem_9', 1_000);
    await r.w.setCapability('proj_1', 'cortex', true, 'mem_9', 1_000);
    expect(seen).toEqual([
      { leaf: 'embedding.provider', value: 'ollama', actor: 'mem_9' },
      { leaf: 'project.cortex', actor: 'mem_9' },
    ]);
  });
});

describe('task document repair', () => {
  const stored = {
    'cortex-instructions': { schedule: { maxRunsPerDay: 3 } },
    'title-summary': { schedule: { enabled: true }, reasoningLevel: 'high', forgottenField: 'old' },
    'extract-curate': { harness: 'missing-harness', model: 'missing-model', schedule: { intervalSeconds: 600, forgottenScheduleField: 1 } },
    'container-smoke': { provider: 'anthropic', model: 'old-probe-model' },
  };

  it('clears only fields without consumers, records the actor, rearms once, and then stays idle', async () => {
    const rearmed: string[] = [];
    const r = rig({ rearm: async ({ leaf }) => { rearmed.push(leaf); } });
    r.sqlite.run(`INSERT INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES ('agent.tasks',?,1,'historic')`, [JSON.stringify(stored)]);
    expect(await r.w.repairTaskDocument('mem_repair', 2)).toEqual({ applied: true });
    expect((await r.w.leaves())['agent.tasks']).toEqual({ value: {
      'title-summary': { schedule: { enabled: true }, reasoningLevel: 'high' },
    }, updatedAt: 2, updatedBy: 'mem_repair' });
    expect(rearmed).toEqual(['agent.tasks']);
    expect(await r.w.repairTaskDocument('mem_repair_again', 3)).toEqual({ applied: true });
    expect((await r.w.leaves())['agent.tasks']?.updatedBy).toBe('mem_repair');
    expect(rearmed).toEqual(['agent.tasks']);
  });

  it('refuses unauthorized and malformed repair without touching the row', async () => {
    const r = rig({ authorize: async () => false });
    r.sqlite.run(`INSERT INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES ('agent.tasks',?,1,'historic')`, [JSON.stringify(stored)]);
    expect(await r.w.repairTaskDocument('mem_unauthorized', 2)).toEqual({ applied: false, refusal: { reason: 'unauthorized', leaf: 'agent.tasks' } });
    expect((await r.w.leaves())['agent.tasks']?.value).toEqual(stored);
    r.sqlite.run(`UPDATE deployment_settings SET value = '[]' WHERE leaf = 'agent.tasks'`);
    expect(await settingsWriter(r.db).repairTaskDocument('mem_repair', 3))
      .toEqual({ applied: false, refusal: { reason: 'invalid_value', leaf: 'agent.tasks', detail: 'the task overrides held by the server are not an object' } });
    expect((await r.w.leaves())['agent.tasks']?.value).toEqual([]);
  });

  it('refuses a race and keeps the concurrently written sibling document', async () => {
    const r = rig();
    r.sqlite.run(`INSERT INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES ('agent.tasks',?,1,'historic')`, [JSON.stringify(stored)]);
    const latest = { ...stored, 'title-summary': { schedule: { enabled: true, intervalSeconds: 60 }, reasoningLevel: 'low' } };
    const raced = changingAtStatement(r.db, 'settings.put', () => {
      r.sqlite.run(`UPDATE deployment_settings SET value = ?, updated_at = 2, updated_by = 'mem_sibling' WHERE leaf = 'agent.tasks'`, [JSON.stringify(latest)]);
    });
    const rearmed: string[] = [];
    expect(await settingsWriter(raced.store, { rearm: async ({ leaf }) => { rearmed.push(leaf); } }).repairTaskDocument('mem_repair', 3))
      .toMatchObject({ applied: false, refusal: { reason: 'conflict', leaf: 'agent.tasks', actual: 2, expected: 1 } });
    expect(raced.landed()).toBe(true);
    expect((await r.w.leaves())['agent.tasks']).toEqual({ value: latest, updatedAt: 2, updatedBy: 'mem_sibling' });
    expect(rearmed).toEqual([]);
  });
});

describe('project capability admission', () => {
  it('reads capability defaults for a Project with no rows', async () => {
    const r = rig();
    expect(await r.w.capabilities('proj_1')).toEqual({ cortex: true, canopy: true, vault_evolution: true, spore_curation: false });
    for (const c of PROJECT_CAPABILITIES) expect(await r.w.capabilityEnabled('proj_1', c)).toBe(!c.startsWith('spore_curation'));
  });

  it('switches off one capability without changing the others', async () => {
    const r = rig();
    expect(await r.w.setCapability('proj_1', 'cortex', false, 'mem_1', 1_000)).toEqual({ applied: true });
    expect(await r.w.capabilities('proj_1')).toEqual({ cortex: false, canopy: true, vault_evolution: true, spore_curation: false });
  });

  it('withdraws an admitted capability', async () => {
    const r = rig();
    await r.w.setCapability('proj_1', 'canopy', true, 'mem_1', 1_000);
    await r.w.setCapability('proj_1', 'canopy', false, 'mem_2', 2_000);
    expect(await r.w.capabilityEnabled('proj_1', 'canopy')).toBe(false);
    expect(r.sqlite.query(`SELECT updated_by FROM project_capabilities WHERE project_id='proj_1' AND capability='canopy'`).get())
      .toEqual({ updated_by: 'mem_2' });
  });

  it('keeps one Project\'s opt-out from disabling another', async () => {
    const r = rig();
    await r.w.setCapability('proj_1', 'canopy', false, 'mem_1', 1_000);
    expect(await r.w.capabilityEnabled('proj_2', 'canopy')).toBe(true);
  });

  it('refuses a capability it does not define', async () => {
    const r = rig();
    expect(await r.w.setCapability('proj_1', 'made_up', true, 'mem_1', 1_000))
      .toEqual({ applied: false, refusal: { reason: 'unknown_capability', capability: 'made_up' } });
  });
});

describe('a Project created by ingest', () => {
  it('has every capability on without materializing rows', async () => {
    const e = sqliteEnv();
    const token = (await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now())).token;
    const res = await worker.fetch(new Request('https://s/events', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'cf-connecting-ip': '1.2.3.4', [PROJECT_HEADER]: 'proj_brand_new', [PROTOCOL_HEADER]: String(SERVER_PROTOCOL) },
      body: JSON.stringify(envelope({ eventId: uuid(77) })),
    }), e.env);
    expect((await res.json() as Record<string, unknown>).persisted).toBe(true);
    expect(e.sqlite.query(`SELECT 1 FROM projects WHERE project_id='proj_brand_new'`).get()).not.toBeNull();

    const w = settingsWriter(e.db);
    expect(await w.capabilities('proj_brand_new')).toEqual({ cortex: true, canopy: true, vault_evolution: true, spore_curation: false });
    // And nothing wrote a row on its behalf.
    expect((e.sqlite.query(`SELECT COUNT(*) c FROM project_capabilities`).get() as any).c).toBe(0);
  });
});

describe('the deployment leaf registry', () => {
  it('names only leaves the §7.8 ledger assigns to the Deployment tier', () => {
    const fs = require('node:fs') as typeof import('node:fs');
    const ledger = fs.readFileSync('docs/architecture/myco-2.0.md', 'utf8');
    const deployment = new Set<string>();
    const dropped = new Set<string>();
    for (const line of ledger.split('\n')) {
      const m = line.match(/^\| `([^`]+)` \| \w+ \| Deployment \|/);
      if (m) deployment.add(m[1]);
      const d = line.match(/^\| `([^`]+)` \| DROP \| — \| — \|/);
      if (d) dropped.add(d[1]);
    }
    expect(deployment.size).toBeGreaterThan(20);
    // Both directions: the runtime cannot accept a leaf the ledger did not assign
    // here, and cannot silently ignore one it did.
    expect(DEPLOYMENT_LEAVES.filter((leaf) => dropped.has(leaf))).toEqual([]);
    expect([...RETIRED_LEAVES]).toEqual([]);
    expect([...DEPLOYMENT_LEAVES].sort()).toEqual([...deployment].sort());
  });
});


/**
 * A leaf that carries a rule refuses a value that violates it, at the write.
 *
 * The rule lives on the leaf's declaration, so the refusal is the same whatever
 * surface asked. A leaf shipped with its rule from its first commit has no
 * stored value that predates it, which is what lets its reader parse without a
 * fallback branch.
 */
describe('the instructions template leaf', () => {
  const NOW = 1_700_000_000_000;

  it('accepts Markdown at the ceiling and refuses a byte past it', async () => {
    const { db, w } = rig();
    const atCap = 'a'.repeat(INSTRUCTIONS_TEMPLATE_MAX_BYTES);
    expect(await w.setLeaf(INSTRUCTIONS_TEMPLATE_LEAF, atCap, 'member_1', NOW)).toEqual({ applied: true });
    expect(await instructionsTemplate(db)).toBe(atCap);

    const over = 'a'.repeat(INSTRUCTIONS_TEMPLATE_MAX_BYTES + 1);
    const refused = await w.setLeaf(INSTRUCTIONS_TEMPLATE_LEAF, over, 'member_1', NOW);
    expect(refused).toEqual({ applied: false, refusal: { reason: 'invalid_value', leaf: INSTRUCTIONS_TEMPLATE_LEAF, detail: `expected at most ${INSTRUCTIONS_TEMPLATE_MAX_BYTES} bytes, got ${INSTRUCTIONS_TEMPLATE_MAX_BYTES + 1}` } });
    expect(await instructionsTemplate(db)).toBe(atCap);
  });

  it('measures the ceiling in bytes, not characters', async () => {
    const { w } = rig();
    // Four bytes each, so a quarter of the ceiling in characters exceeds it.
    const wide = '𝄞'.repeat(INSTRUCTIONS_TEMPLATE_MAX_BYTES / 2);
    const answered = await w.setLeaf(INSTRUCTIONS_TEMPLATE_LEAF, wide, 'member_1', NOW);
    expect(answered.applied).toBe(false);
  });

  it('refuses a value that is not Markdown text', async () => {
    const { db, w } = rig();
    for (const value of [42, true, null, { a: 1 }, ['a'], 'has a \u0000 control byte']) {
      const answered = await w.setLeaf(INSTRUCTIONS_TEMPLATE_LEAF, value, 'member_1', NOW);
      expect({ value, applied: answered.applied }).toEqual({ value, applied: false });
    }
    expect(await instructionsTemplate(db)).toStartWith('## Myco-enabled project');
  });

  it('answers Myco’s own text where the Deployment has written none', async () => {
    const { db } = rig();
    expect(await instructionsTemplate(db)).toStartWith('## Myco-enabled project');
  });

  it('refuses a value that breaks a live leaf\'s rule, storing nothing', async () => {
    const { w } = rig();
    expect(await w.setLeaf('worker.harness', { anything: [1, 2] }, 'member_1', NOW))
      .toEqual({ applied: false, refusal: { reason: 'invalid_value', leaf: 'worker.harness', detail: 'expected an agent a machine can run, or none' } });
    expect(await w.leaves()).toEqual({});
  });
});

describe('obsolete capability contracts', () => {
  it('upgrades curation admission while preserving the retired switch’s stored history', async () => {
    const sqlite = schemaSqlite({through:NEXT_CURATION_WHOLE_BASE-1});
    const w = settingsWriter(sqliteRelationalStore(sqlite));
    try {
      sqlite.run("INSERT INTO projects(project_id,name,created_at) VALUES('proj_1','Project',1)");
      sqlite.run("INSERT INTO project_capabilities(project_id,capability,enabled,updated_at,updated_by) VALUES('proj_1','spore_curation_backfill',1,1,'historic')");
      await w.setCapability('proj_1','spore_curation',true,'owner',2);
      for (const sql of SCHEMA_STEPS.find(step=>step.version===NEXT_CURATION_WHOLE_BASE)!.statements) sqlite.exec(sql);
      expect(await w.setCapability('proj_1','spore_curation_backfill',false,'mem_1',3)).toEqual({applied:false,refusal:{reason:'unknown_capability',capability:'spore_curation_backfill'}});
      expect(await w.capabilities('proj_1')).toEqual({cortex:true,canopy:true,vault_evolution:true,spore_curation:true});
      expect(await w.retiredCapabilities('proj_1')).toEqual({spore_curation_backfill:true});
      expect(sqlite.query("SELECT enabled,updated_by FROM project_capabilities WHERE capability='spore_curation_backfill'").get()).toEqual({enabled:1,updated_by:'historic'});
      expect(sqlite.query("SELECT dirty,pending_at FROM spore_curation_changes WHERE project_id='proj_1'").get()).toEqual({dirty:1,pending_at:2});
    } finally { sqlite.close(); }
  });
});

describe('retired per-task provider preferences', () => {
  it('refuses new provider selectors but preserves stored selectors while editing supported siblings', async () => {
    const r = rig();
    const historical = { 'title-summary': { provider: { type: 'anthropic' }, schedule: { enabled: true } } };
    r.sqlite.run(`INSERT INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('agent.tasks', ?, 1, 'historic')`, [JSON.stringify(historical)]);
    expect(await r.w.setLeaf('agent.tasks', { 'title-summary': { provider: 'openai' } }, 'mem_1', 2))
      .toMatchObject({ applied: false, refusal: { reason: 'invalid_value' } });
    expect((await r.w.leaves())['agent.tasks'].value).toEqual(historical);
    const fresh = rig();
    expect(await fresh.w.setLeaf('agent.tasks', { 'title-summary': { provider: 'anthropic' } }, 'mem_1', 1)).toMatchObject({ applied: false, refusal: { reason: 'invalid_value' } });
    expect(await r.w.setLeaf('agent.tasks', { 'title-summary': { reasoningLevel: 'high', schedule: historical['title-summary'].schedule } }, 'mem_1', 2)).toEqual({ applied: true });
    expect((await r.w.leaves())['agent.tasks'].value).toEqual({ 'title-summary': { ...historical['title-summary'], reasoningLevel: 'high' } });
  });
});


it('keeps container preferences intact while accepting unchanged historical provider keys', async () => {
  const r = rig();
  const historic = { 'container-smoke': { harness: 'claude-code', model: 'haiku' }, 'title-summary': { provider: 'anthropic', reasoningLevel: 'low' } };
  r.sqlite.run(`INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES ('agent.tasks',?,1,'historic')`, [JSON.stringify(historic)]);
  expect(await r.w.setLeaf('agent.tasks', { ...historic, 'container-smoke': { harness: 'claude-code', model: 'sonnet' } }, 'mem_1', 2)).toMatchObject({ applied: false });
  expect(await r.w.setLeaf('agent.tasks', { 'title-summary': historic['title-summary'] }, 'mem_1', 2)).toMatchObject({ applied: true });
  expect(await r.w.setLeaf('agent.tasks', { 'title-summary': { reasoningLevel: 'high' } }, 'mem_1', 2)).toEqual({ applied: true });
  expect((await r.w.leaves())['agent.tasks'].value).toEqual({ ...historic, 'title-summary': { provider: 'anthropic', reasoningLevel: 'high' } });
  await r.w.resetLeaf('agent.tasks', 'mem_1', 3);
  expect((await r.w.leaves())['agent.tasks']).toBeUndefined();
});
