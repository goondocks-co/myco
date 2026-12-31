import { offerCurationCluster } from '@myco-server-worker/db/spores/curation-discovery.js';
import { readCurationWork, commitCurationClose } from '@myco-server-worker/db/spores/curation-work.js';
import { readSignals } from '@myco-server-worker/core/signals/answer.js';
import { expect, test } from 'bun:test';
import { curationFixture as fixture, keepAnswer, scope } from './helpers/curation.js';
import { discoverSporeClusters, curationAssignment } from '@myco-server-worker/core/spore-curation.js';
import { expireLeases, endLeasedRun } from '@myco-server-worker/core/harness.js';
import { getRun } from '@myco-server-worker/db/runs/lifecycle.js';
import { settingsWriter } from '@myco-server-worker/core/settings.js';

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function claimed(f: Fixture, now = f.now) {
  const claim = await f.poll(now);
  if (!claim.claimed) throw new Error('group not claimed');
  const run = (await getRun(f.db, scope, claim.run.id))!;
  return { ...claim.run, members: curationAssignment(run.runContext)!.members.map(member => member.id) };
}
async function keep(f: Fixture, now = f.now) {
  const run = await claimed(f, now);
  expect(await f.call(run.runToken, 'myco_run_curation', keepAnswer(run.members))).toMatchObject({ completed: true });
  await endLeasedRun(f.env, { principal: f.principal, now: now + 1 }, { ...scope, runId: run.id, attemptId: run.attemptId, status: 'completed' });
  return run.members;
}

test('three interrupted attempts close a poison group and release seeds for a new overlap', async () => {
  const f = await fixture();
  try {
    await f.enable(); await f.add('a'); await f.add('b'); await f.discover();
    for (let attempt = 0; attempt < 3; attempt++) {
      const now = f.now + attempt * 8 * 3_600_000, run = await claimed(f, now);
      f.sqlite.run('UPDATE agent_runs SET lease_expires_at=? WHERE id=?', [now + 1, run.id]);
      await expireLeases(f.env, now + 1);
      expect((await readSignals(f.env, now + 1)).items.filter(item => item.kind === 'outcome_failed')).toMatchObject(attempt < 2 ? [] : [{ task: 'curate-spores', runId: run.id }]);
      await discoverSporeClusters(f.env, now + 2);
    }
    expect(f.sqlite.query('SELECT decision,reason FROM spore_curation_work').get()).toEqual({ decision: 'failed', reason: 'Curation stopped after 3 attempts without a decision' });
    const reopenedAt = f.now + 25 * 3_600_000;
    f.sqlite.run("UPDATE spore_curation_work SET decision=NULL,final_members=NULL,failures=0,due_at=?,run_id=NULL", [reopenedAt]);
    const opening = f.sqlite.query<{ cluster_key: string; members: string }, []>('SELECT cluster_key,members FROM spore_curation_work').get()!;
    await offerCurationCluster(f.db, 'proj_1', { key: opening.cluster_key, members: JSON.parse(opening.members) }, reopenedAt);
    const reopened = await claimed(f, reopenedAt);
    f.sqlite.run('UPDATE agent_runs SET lease_expires_at=? WHERE id=?', [reopenedAt + 1, reopened.id]);
    await expireLeases(f.env, reopenedAt + 1);
    expect((await getRun(f.db, scope, reopened.id))?.status).toBe('skipped');
    await discoverSporeClusters(f.env, reopenedAt + 2);

    const work = (await readCurationWork(f.db, 'proj_1', curationAssignment((await getRun(f.db, scope, reopened.id))!.runContext)!.key))!;
    await commitCurationClose(f.db, { projectId: 'proj_1', work, decision: 'failed', reason: 'Closed assignment', now: reopenedAt + 2 });
    await f.add('c'); await f.discover();
    expect((await claimed(f, reopenedAt + 3)).members.sort()).toEqual(['a','b','c']);
  } finally { f.sqlite.close(); }
});

test('daily allowance admits first attempts while an existing group may retry beyond that allowance', async () => {
  const f = await fixture();
  try {
    await f.enable(); await settingsWriter(f.db).setProjectLeaf('proj_1', 'agent.spore_curation.daily_runs', 1, 'test', f.now);
    await f.add('a'); await f.add('b'); await f.discover(); const run = await claimed(f);
    await endLeasedRun(f.env, { principal: f.principal, now: f.now + 1 }, { ...scope, runId: run.id, attemptId: run.attemptId, status: 'failed' });
    await f.add('c', [0, 1]); await f.add('d', [0, 1]); await f.discover();
    expect(await f.poll(f.now + 3)).toMatchObject({ claimed: false });
    expect((await keep(f, f.now + 8 * 3_600_000)).sort()).toEqual(['a', 'b']);
    expect(await f.poll(f.now + 8 * 3_600_000 + 2)).toMatchObject({ claimed: false });
    await settingsWriter(f.db).setProjectLeaf('proj_1', 'agent.spore_curation.daily_runs', 2, 'test', f.now);
    expect((await keep(f)).sort()).toEqual(['c', 'd']);
  } finally { f.sqlite.close(); }
});

test('a note that found no group costs no search for a day, unless a full group had no room for it', async () => {
  const f = await fixture();
  try {
    const minute = 60_000, walk = async (now: number) => { for (let wake = 0; wake < 4; wake++) await discoverSporeClusters(f.env, now); };
    await f.enable(); await f.add('apart', [0, 1], f.now + 3 * minute); await f.add('no-room', [1, 0], f.now + 3 * minute); await walk(f.now + minute);
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) await f.add(id);
    await walk(f.now + 4 * minute);
    expect(await keep(f, f.now + 5 * minute)).not.toContain('no-room');
    f.visits.length = 0; await walk(f.now + 6 * minute);
    expect(f.visits).toEqual(['no-room']);
    expect(await keep(f, f.now + 7 * minute)).toContain('no-room');
    f.visits.length = 0; await f.add('unlike', [-1, 0]); await walk(f.now + 25 * 60 * minute);
    expect(f.visits).toEqual(['unlike', 'apart']);
  } finally { f.sqlite.close(); }
});
