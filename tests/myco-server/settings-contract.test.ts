import { describe, expect, it } from 'bun:test';
import { DEPLOYMENT_TARGETS } from '@goondocks/myco-shared/settings-contract';
import { issueMemberToken } from './helpers/member-token.js';
import { cacheMachineSettings, machineAutoJoinLeaves, machinePlanDirs, machinePromptFileRoots } from '@myco/member/machine-settings.js';
import { memberPost } from './helpers/fixtures.js';
import { asOwnerPut } from './helpers/owner.js';
import { NOW, ORIGIN, scratch, rigFor, json } from '../meta/boundaries/settings-contract-fixture.js';

describe('machine leaves', () => {
  for (const target of DEPLOYMENT_TARGETS) {
    it(`a dashboard write reaches the machine's own reading on ${target}, and a server-written leaf refuses it`, async () => {
      const r = rigFor(target);
      r.sqlite.run(`INSERT OR IGNORE INTO machine_claims (machine_id, member_id, claimed_at, folders_asked) VALUES ('machine_1', 'mem_machine_1', ?, 1)`, [NOW]);
      const home = scratch();
      const { token } = await issueMemberToken(r.env.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
      const sync = async () => cacheMachineSettings(ORIGIN, (await json(await r.fetch(memberPost(token, {}, '/members/settings')))).machine, home);
      const set = async (leaf: string, value: unknown) => r.fetch(await asOwnerPut(r.env.db, `/api/machines/machine_1/settings/${leaf}`, { value }));
      await sync();
      const before = { plans: machinePlanDirs(ORIGIN, home), roots: machineAutoJoinLeaves(ORIGIN, home).autoJoinRoots, promptRoots: machinePromptFileRoots(ORIGIN, home) };
      expect((await set('capture.plan_dirs', ['docs/plans'])).status).toBe(200);
      expect((await set('capture.auto_join_roots', ['~/Work'])).status).toBe(200);
      expect((await set('capture.prompt_file_roots', ['~/tasks'])).status).toBe(200);
      expect((await set('capture.prompt_file_roots', ['~'])).status).toBe(400);
      expect((await set('capture.plan_dirs', ['/'])).status).toBe(400);
      expect((await set('capture.connect_roots', { ['a'.repeat(64)]: 'proj_1' })).status).toBe(400);
      await sync();
      expect({ plans: machinePlanDirs(ORIGIN, home), roots: machineAutoJoinLeaves(ORIGIN, home).autoJoinRoots, promptRoots: machinePromptFileRoots(ORIGIN, home) }).toEqual({ plans: ['docs/plans'], roots: ['~/Work'], promptRoots: ['~/tasks'] });
      expect(before).toEqual({ plans: [], roots: [], promptRoots: [] });
      expect((await set('capture.plan_dirs', [])).status).toBe(200);
      await sync();
      expect(machinePlanDirs(ORIGIN, home)).toEqual([]);
    });
  }
});
