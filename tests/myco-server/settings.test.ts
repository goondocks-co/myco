/**
 * The one validated write path of Deployment settings: a refused or raced write changes nothing, and a sibling written
 * meanwhile is kept.
 */
import { describe, expect, it } from 'bun:test';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { seededSqlite } from './helpers/d1.js';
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
});

describe('task document repair', () => {
  const stored = {
    'cortex-instructions': { schedule: { maxRunsPerDay: 3 } },
    'title-summary': { schedule: { enabled: true }, reasoningLevel: 'high', forgottenField: 'old' },
    'extract-curate': { harness: 'missing-harness', model: 'missing-model', schedule: { intervalSeconds: 600, forgottenScheduleField: 1 } },
    'container-smoke': { provider: 'anthropic', model: 'old-probe-model' },
  };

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

  it('keeps one Project\'s opt-out from disabling another', async () => {
    const r = rig();
    await r.w.setCapability('proj_1', 'canopy', false, 'mem_1', 1_000);
    expect(await r.w.capabilityEnabled('proj_2', 'canopy')).toBe(true);
  });
});
