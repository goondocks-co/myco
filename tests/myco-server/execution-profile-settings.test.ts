import { describe, expect, it } from 'bun:test';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { seededSqlite } from './helpers/d1.js';

const rig = () => {
  const sqlite = seededSqlite();
  return settingsWriter(sqliteRelationalStore(sqlite));
};

describe('execution profile settings', () => {
  it('requires a task model pin to name its harness and preserves the prior document', async () => {
    const w = rig();
    const prior = { 'title-summary': { reasoningLevel: 'low', harness: 'claude-code', model: 'haiku' } };
    expect(await w.setLeaf('agent.tasks', prior, 'mem_1', 1)).toEqual({ applied: true });
    expect(await w.setLeaf('agent.tasks', { 'title-summary': { model: 'opus' } }, 'mem_1', 2))
      .toMatchObject({ applied: false, refusal: { reason: 'invalid_value' } });
    expect((await w.leaves())['agent.tasks']?.value).toEqual(prior);
  });
});
