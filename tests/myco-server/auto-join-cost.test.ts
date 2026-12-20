/**
 * Auto-join's reads and writes (a repository a machine reports uncaptured, resolving a repository to its Project,
 * connecting one from "Needs you"), each with its decision, cost the same on D1 when a Deployment holds ten times the
 * reports and remotes.
 */
import { expect, it } from 'bun:test';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { commit } from '@myco-server-worker/db/index.js';
import { clearUncaptured, heldUncaptured, pruneUncaptured, recordUncaptured } from '@myco-server-worker/db/sessions/uncaptured-reports.js';
import { listUncaptured, UNCAPTURED_PAGE_LIMIT } from '@myco-server-worker/db/sessions/uncaptured-roots.js';
import { authorizeOperation } from '@myco-server-worker/auth/authorization.js';
import { handleResolveMemberProject } from '@myco-server-worker/api/member-projects.js';
import { handleConnectUncaptured } from '@myco-server-worker/api/uncaptured.js';
import { issueMemberToken } from './helpers/member-token.js';
import { d1TwoScale, eachUnit, expectTwoScale } from './helpers/two-scale.js';

const NOW = 4_000_000_000_000;
/** A root key for each run of a case: the warm-up, the small size and the large. */
const keyOf = (scale: number) => ['b', 'c', 'd'][scale + 1]!.repeat(16);

async function setup(db: RelationalStore) {
  await db.prepare("INSERT INTO members(id,label,created_at) VALUES('mem_1','member',1),('mem_2','other',1)").run();
  await db.prepare("INSERT INTO machine_claims(machine_id,member_id,claimed_at) VALUES('machine_1','mem_1',1)").run();
  ({ tokenId } = await issueMemberToken(db as never, { memberId: 'mem_1', machineId: 'machine_1' }, NOW));
  for (const project of ['proj_0', 'proj_1']) await db.prepare('INSERT INTO projects(project_id,name,created_at) VALUES(?,?,1)').bind(project, project).run();
  await db.prepare("INSERT INTO project_remotes(remote,project_id,first_seen_at) VALUES('github.com/acme/widget','proj_0',1)").run();
}

let tokenId = '';
/** A request decided and served on the measured store, for `mem_1` on `machine_1`. */
async function serve(db: RelationalStore, operation: typeof handleResolveMemberProject | typeof handleConnectUncaptured, body: Record<string, unknown>, rootKey?: string) {
  const decision = await authorizeOperation(db, operation.declaration, { kind: 'member', memberId: 'mem_1', tokenId, machineId: 'machine_1' },
    { body, params: rootKey === undefined ? {} : { machineId: 'machine_1', rootKey } }, NOW);
  if (decision.kind !== 'authorized') throw new Error(decision.code);
  return (await operation.invoke(decision, { env: { db, secrets: {} }, now: NOW, form: 'object', body } as never, () => NOW)).json();
}

/** Each unit is a repository this machine and another reported recently, a remote one of the Projects holds, and another member's machine told what to connect. */
async function grow(db: RelationalStore, from: number, to: number) {
  await eachUnit(db, from, to, `INSERT INTO machine_claims(machine_id,member_id,claimed_at) SELECT 'machine-u'||i,'mem_2',1 FROM n`);
  await eachUnit(db, from, to, `INSERT INTO machine_settings(machine_id,leaf,value,updated_at,updated_by)
    SELECT 'machine-u'||i,'capture.connect_roots',json_object(printf('%016x',i),''),1,'mem_2' FROM n`);
  await eachUnit(db, from, to, `INSERT INTO uncaptured_roots(machine_id,root_key,member_id,label,remote,reason,held,first_seen_at,last_seen_at)
    SELECT 'machine-'||(i%50),printf('%016x',i),'mem_2','repo '||i,'github.com/other/repo-'||i,'no_remote','held',?3,?3 FROM n`, NOW);
  await eachUnit(db, from, to, `INSERT INTO uncaptured_roots(machine_id,root_key,member_id,label,reason,held,first_seen_at,last_seen_at,folders)
    SELECT 'machine_1',printf('%032x',i),'mem_1','repo','archived','held',?3,?3-i,'[{"key":"aaaaaaaaaaaaaaaa","name":"work"}]' FROM n`, NOW);
  await eachUnit(db, from, to, `INSERT INTO project_remotes(remote,project_id,first_seen_at) SELECT 'github.com/acme/repo-'||i,'proj_'||(i%2),1 FROM n`);
}

it('auto-join reports, resolutions and connections cost D1 the same as reports and remotes grow', async () => {
  expectTwoScale(await d1TwoScale({
    sizes: [500, 5_000],
    setup,
    grow,
    cases: [
      // A page tells of every waiting repository's folder, so it reads each once, with the connection chosen for it and that Project.
      { name: 'the first page of a member\'s waiting repositories', extra: 3 * 4_500, run: async (db, { scale, store }) => {
        await store.prepare(`INSERT OR REPLACE INTO machine_settings(machine_id,leaf,value,updated_at,updated_by)
          SELECT 'machine_1','capture.connect_roots',json_group_object(root_key,'proj_1'),1,'mem_1' FROM uncaptured_roots WHERE member_id='mem_1'`).run();
        const { rows, waiting } = await listUncaptured(db, { memberId: 'mem_1', admitted: { kind: 'unrestricted' }, now: NOW });
        expect([rows.length, waiting.length, rows[0]!.reason]).toEqual([UNCAPTURED_PAGE_LIMIT, scale === 1 ? 5_000 : 500, 'refused']);
        await store.prepare("DELETE FROM machine_settings WHERE machine_id='machine_1'").run();
      } },
      { name: 'report, hold and forget a repository', run: async (db, { scale }) => {
        const key = keyOf(scale);
        await commit(db, recordUncaptured({ machineId: 'machine_1', memberId: 'mem_1', rootKey: key, label: 'widget', remote: null, reason: 'no_remote', held: 'held', sessions: 1, folders: [], now: NOW }));
        await commit(db, heldUncaptured('machine_1', key, 'full'));
        await commit(db, clearUncaptured('machine_1', key));
      } },
      { name: 'prune stale reports', run: async (db) => expect(await pruneUncaptured(db, NOW, 100)).toBe(0) },
      {
        name: 'resolve a repository',
        // It creates two Projects, and the check of each one's first member reads a row more or less by where its random id lands.
        extra: 2,
        run: async (db, { scale, store }) => {
          const resolve = (remote?: string) => serve(db, handleResolveMemberProject, { rootKey: keyOf(scale), label: 'widget', remote });
          const told = (project: string) => store.prepare(`INSERT OR REPLACE INTO machine_settings(machine_id,leaf,value,updated_at,updated_by)
            VALUES('machine_1','capture.connect_roots',?,1,'mem_1')`).bind(JSON.stringify({ [keyOf(scale)]: project })).run();
          await told('');
          expect(await resolve('https://github.com/acme/widget')).toMatchObject({ projectId: 'proj_0', created: false });
          expect(await resolve(`https://github.com/acme/new-${scale + 1}`)).toMatchObject({ created: true });
          expect(await resolve()).toMatchObject({ created: true });
          expect(await resolve()).toMatchObject({ persisted: true, created: false });
        },
      },
      { name: 'connect a reported repository', run: async (db, { scale, store }) => {
        await store.prepare("DELETE FROM machine_settings WHERE machine_id='machine_1'").run();
        await commit(store, recordUncaptured({ machineId: 'machine_1', memberId: 'mem_1', rootKey: keyOf(scale), label: 'widget', remote: `github.com/acme/found-${scale + 1}`, reason: 'outside_folders', held: 'held', sessions: 1, folders: [], now: NOW }));
        expect(await serve(db, handleConnectUncaptured, { projectId: 'proj_0' }, keyOf(scale))).toMatchObject({ connected: true, projectId: 'proj_0' });
      } },
    ],
    warm: true,
  }));
}, 180_000);
