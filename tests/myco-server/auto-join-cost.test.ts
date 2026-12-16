/**
 * Auto-join's reads and writes (a repository a machine reports uncaptured, resolving a repository to its Project, what a
 * machine is told it connected) cost the same on D1 when a Deployment holds ten times the reports and remotes.
 */
import { expect, it } from 'bun:test';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { commit } from '@myco-server-worker/db/index.js';
import { clearUncaptured, heldUncaptured, pruneUncaptured, recordUncaptured } from '@myco-server-worker/db/sessions/uncaptured-reports.js';
import { remoteProjectId } from '@myco-server-worker/db/storage/project-remotes.js';
import { joinRepository } from '@myco-server-worker/db/storage/projects.js';
import { connectMachineRoot } from '@myco-server-worker/core/machine-settings.js';
import { readRootDocuments } from '@myco-server-worker/db/settings/machines.js';
import { d1TwoScale, eachUnit, expectTwoScale } from './helpers/two-scale.js';

const NOW = 1_800_000_000_000;
/** A root key for each run of a case: the warm-up, the small size and the large. */
const keyOf = (scale: number) => ['b', 'c', 'd'][scale + 1]!.repeat(16);

async function setup(db: RelationalStore) {
  await db.prepare("INSERT INTO members(id,label,created_at) VALUES('mem_1','member',1),('mem_2','other',1)").run();
  await db.prepare("INSERT INTO machine_claims(machine_id,member_id,claimed_at) VALUES('machine_1','mem_1',1)").run();
  for (const project of ['proj_0', 'proj_1']) await db.prepare('INSERT INTO projects(project_id,name,created_at) VALUES(?,?,1)').bind(project, project).run();
  await db.prepare("INSERT INTO project_remotes(remote,project_id,first_seen_at) VALUES('github.com/acme/widget','proj_0',1)").run();
}

/** Each unit is a repository another machine reported recently, a remote one of the Projects holds, and another member's machine told what to connect. */
async function grow(db: RelationalStore, from: number, to: number) {
  await eachUnit(db, from, to, `INSERT INTO machine_claims(machine_id,member_id,claimed_at) SELECT 'machine-u'||i,'mem_2',1 FROM n`);
  await eachUnit(db, from, to, `INSERT INTO machine_settings(machine_id,leaf,value,updated_at,updated_by)
    SELECT 'machine-u'||i,'capture.connect_roots',json_object(printf('%016x',i),''),1,'mem_2' FROM n`);
  await eachUnit(db, from, to, `INSERT INTO uncaptured_roots(machine_id,root_key,member_id,label,remote,reason,held,first_seen_at,last_seen_at)
    SELECT 'machine-'||(i%50),printf('%016x',i),'mem_2','repo '||i,'github.com/other/repo-'||i,'no_remote','held',?3,?3 FROM n`, NOW);
  await eachUnit(db, from, to, `INSERT INTO project_remotes(remote,project_id,first_seen_at) SELECT 'github.com/acme/repo-'||i,'proj_'||(i%2),1 FROM n`);
}

it('auto-join reports, resolutions and connections cost D1 the same as reports and remotes grow', async () => {
  expectTwoScale(await d1TwoScale({
    sizes: [500, 5_000],
    setup,
    grow,
    cases: [
      { name: 'report, hold and forget a repository', run: async (db, { scale }) => {
        const key = keyOf(scale);
        await commit(db, recordUncaptured({ machineId: 'machine_1', memberId: 'mem_1', rootKey: key, label: 'widget', remote: null, reason: 'no_remote', held: 'held', sessions: 1, now: NOW }));
        await commit(db, heldUncaptured('machine_1', key, 'full'));
        await commit(db, clearUncaptured('machine_1', key));
      } },
      { name: 'prune stale reports', run: async (db) => expect(await pruneUncaptured(db, NOW, 100)).toBe(0) },
      {
        name: 'resolve a repository',
        run: async (db, { scale }) => {
          const member = { memberId: 'mem_1', tokenId: null };
          expect(await joinRepository(db, { remote: 'github.com/acme/widget', name: 'widget', projectId: 'proj_unused', now: 1 }, member)).toMatchObject({ projectId: 'proj_0', created: false });
          expect(await joinRepository(db, { remote: `github.com/acme/new-${scale + 1}`, name: 'new', projectId: `proj_new_${scale + 1}`, now: 1 }, member)).toMatchObject({ created: true });
        },
      },
      { name: 'remote holder', run: async (db) => expect(await remoteProjectId(db, 'github.com/acme/widget')).toBe('proj_0') },
      { name: 'connect a machine root', run: async (db, { scale }) => {
        await connectMachineRoot(db, 'machine_1', keyOf(scale), '', 'mem_1', 1);
        await readRootDocuments(db, 'machine_1', 'mem_1');
      } },
    ],
    warm: true,
  }));
}, 180_000);
