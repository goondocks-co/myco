import { describe, expect, it } from 'bun:test';
import { commit } from '@myco-server-worker/db/index.js';
import { settlePublication } from '@myco-server-worker/db/documents/publication.js';
import { readKpis, type KpiWindow } from '@myco-server-worker/db/insights/kpis.js';

import { rig, NOW, PROJECT, OTHER } from './helpers/kpi-fixture.js';

const readyKpis = async (db: ReturnType<typeof rig>['db'], opts: { window: KpiWindow; now: number }) => {
  const answer = await readKpis(db, opts);
  expect(answer.state).toBe('ready');
  if (answer.state !== 'ready') throw new Error('KPI projection is building');
  return answer;
};

const all = (db: ReturnType<typeof rig>['db']) => readyKpis(db, { window: null, now: NOW });

describe('the measures', () => {

  it('never credits one Project\'s record to another Project\'s prompt', async () => {
    const r = rig();
    r.session('s1');
    r.session('s1', { project: OTHER });
    r.prompt('p1', 's1');
    r.prompt('p1', 's1', { project: OTHER });
    r.sporeInjection('s1', 'p1', ['sp1']);
    const report = await all(r.db);
    expect(report.sporeServeRate).toEqual({ value: 0.5, sampleSize: 2 });
  });

  it('excludes plan writes and withdraws both measures when a hook-only document settles empty', async () => {
    const r = rig();
    r.session('s1', { agent: null });
    r.session('s2');
    r.sessionInjection('s1', 'cortex');
    r.call('c1', 's1', { tool: 'myco_plans', op: 'list' });
    r.call('c2', 's1', { tool: 'myco_plans', op: 'get' });
    // The absent op is the tool's own default, which is `list`.
    r.call('c3', 's1', { tool: 'myco_plans', op: null });
    r.call('c4', 's1', { tool: 'myco_plans', op: 'save' });
    // A deletion is a write. An op the allow-list does not name is never a read.
    r.call('c5', 's1', { tool: 'myco_plans', op: 'delete' });
    r.call('c6', 's1', { tool: 'myco_plans', op: 'some_op_added_later' });
    r.call('c7', 's2', { tool: 'myco_search', op: 'search' });
    r.session('empty', { content: false, agent: null });
    r.call('c8', 'empty', { tool: 'myco_plans', op: 'get' });
    const report = await all(r.db);
    expect(report.planReadsPerSession).toEqual({ value: 1.5, sampleSize: 2 });
    expect(report.sessionStartPresent).toEqual({ value: 0.5, sampleSize: 2 });
    await commit(r.db, settlePublication(PROJECT, 's1', null, null, null));
    expect(await all(r.db)).toMatchObject({
      planReadsPerSession: { value: 0, sampleSize: 1 },
      sessionStartPresent: { value: 0, sampleSize: 1 },
    });
  });
});
