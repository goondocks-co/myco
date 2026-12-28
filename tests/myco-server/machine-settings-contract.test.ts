import { writeInstallMarker } from '@myco/install/managed-binary.js';
import { setUpdatePreferences } from '@myco/member/automatic-update-state.js';
import { effectiveUpdateChannel } from '@myco/upgrade/check-cache.js';
import fs from 'node:fs';
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from '../support/fenced-fs.mjs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { DEPLOYMENT_TARGETS, type DeploymentTarget } from '@goondocks/myco-shared/settings-contract';
import { MACHINE_SETTINGS_FEATURE, MACHINE_SETTINGS_HEADER, MACHINE_SETTINGS_REVISION_HEADER, MACHINE_SETTINGS_ORDER_HEADER, MACHINE_SETTINGS_INVALIDATED_HEADER } from '@goondocks/myco-shared/member-protocol';
import { readClaimedMachineSettings, type MachineLeaf } from '@myco-server-worker/core/machine-settings.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { serverEnvFromBunConfig } from '@myco-server-worker/platform/bun/env.js';
import { issueMemberToken } from './helpers/member-token.js';
import { cacheMachineSettings, machineSettingsHeaders, machinePlanDirs, machineAutoJoinLeaves, forgetConnectRoot } from '@myco/member/machine-settings.js';
import { sessionStartEvent } from '@myco/member/envelope.js';
import { tempStager } from '../member/helpers/server.js';

import { asOwner, asOwnerPut, OWNER_ENV } from './helpers/owner.js';
import { memberPost, sqliteEnv } from './helpers/fixtures.js';

const ROOT_KEY = 'a'.repeat(64);
/** Every sign-in so far is bound to one Project. */
const BIND = "UPDATE member_credentials SET rotates=0,purpose='sandbox',bound_project_id='proj_1',source_enrollment_id='e'";
const temporary: string[] = [];
afterAll(() => { for (const dir of temporary) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => { const dir = mkdtempSync(path.join(tmpdir(), 'myco-machine-contract-')); temporary.push(dir); return dir; };

async function rig(target: DeploymentTarget, clock: () => number = Date.now) {
  const fixture = sqliteEnv();
  const env = target === 'cloudflare'
    ? serverEnvFromBindings({ ...fixture.env, ...OWNER_ENV }, fixture.deferred)
    : serverEnvFromBunConfig({ sqlite: fixture.sqlite, blobDir: path.join(scratch(), 'blobs'), ...OWNER_ENV });
  const server = createServer({ now: clock, sourceOf: () => '1.2.3.4', fetchImpl: fetch });
  const request = (request: Request) => server.handleRequest(request, env);
  fixture.sqlite.run(`INSERT INTO machine_claims(machine_id, member_id, claimed_at, folders_asked) VALUES ('machine_1', 'mem_machine_1', 1, 1)`);
  const { token } = await issueMemberToken(env.db, { machineId: 'machine_1', memberId: 'mem_machine_1' }, Date.now());
  const home = scratch();
  const rows = async () => {
    const response = await request(await asOwner(fixture.db, '/api/machines/machine_1/settings'));
    expect(response.status).toBe(200);
    return ((await response.json()) as { leaves: MachineLeaf[] }).leaves.filter(row => row.leaf.startsWith('capture.'));
  };
  const sync = async (as = token, held = home) => {
    const response = await request(memberPost(as, {}, '/members/settings', machineSettingsHeaders('https://s', held)));
    expect(response.status).toBe(200);
    expect(response.headers.get('x-myco-features')).toContain(MACHINE_SETTINGS_FEATURE);
    const body = await response.json() as { machine: unknown };
    expect(cacheMachineSettings('https://s', body.machine, held)).toBe(true);
    return body.machine;
  };
  const set = async (leaf: string, value: unknown, reset = false) => request(await asOwnerPut(fixture.db, `/api/machines/machine_1/settings/${leaf}`, { value, reset }));
  return { ...fixture, env, request, token, home, rows, sync, set };
}

describe('machine settings effective contract', () => {

  for (const target of DEPLOYMENT_TARGETS) {

    it(`${target}: confirms an older delivered snapshot after a newer one was sent, without regressing a later report`, async () => {
      const r = await rig(target);
      const serve = async (headers: Record<string, string>) => (await (await r.request(memberPost(r.token, {}, '/members/settings', headers))).json() as { machine: { revision: string } }).machine;
      const advertise = { [MACHINE_SETTINGS_HEADER]: MACHINE_SETTINGS_FEATURE };
      expect((await r.set('capture.plan_dirs', ['first/plans'])).status).toBe(200);
      const first = await serve(advertise);
      expect((await r.set('capture.plan_dirs', ['second/plans'])).status).toBe(200);
      const second = await serve(advertise);
      cacheMachineSettings('https://s', first, r.home);
      const firstReport = machineSettingsHeaders('https://s', r.home);
      await serve(firstReport);
      const row = async () => (await r.rows()).find((leaf) => leaf.leaf === 'capture.plan_dirs')!;
      expect(await row()).toMatchObject({ application: 'pending', appliedRevision: first.revision, effective: ['first/plans'], nextEffective: ['second/plans'], storedApplies: false });
      cacheMachineSettings('https://s', second, r.home);
      await serve(machineSettingsHeaders('https://s', r.home));
      expect(await row()).toMatchObject({ application: 'applied', appliedRevision: second.revision, effective: ['second/plans'], storedApplies: true });
      await serve(firstReport);
      expect(await row()).toMatchObject({ application: 'applied', appliedRevision: second.revision, effective: ['second/plans'] });
      cacheMachineSettings('https://s', first, r.home);
      await serve(machineSettingsHeaders('https://s', r.home));
      expect(await row()).toMatchObject({ application: 'pending', appliedRevision: first.revision, effective: machinePlanDirs('https://s', r.home), nextEffective: ['second/plans'], storedApplies: false });
    });

    it(`${target}: withdraws confirmed values after a local edit and fences delayed acknowledgments and invalidations`, async () => {
      const r = await rig(target);
      r.sqlite.run(`INSERT INTO machine_settings(machine_id, leaf, value, updated_at, updated_by) VALUES ('machine_1', 'capture.connect_roots', ?, 1, 'test')`, [JSON.stringify({ [ROOT_KEY]: 'proj_1' })]);
      await r.sync();
      await r.sync();
      const oldReport = machineSettingsHeaders('https://s', r.home);
      expect((await r.rows())[0]!.application).toBe('applied');
      forgetConnectRoot('https://s', ROOT_KEY, r.home);
      expect(machineAutoJoinLeaves('https://s', r.home).connectRoots).toEqual({});
      const invalidated = machineSettingsHeaders('https://s', r.home);
      expect(invalidated[MACHINE_SETTINGS_INVALIDATED_HEADER]).toBe('1');
      expect(invalidated[MACHINE_SETTINGS_REVISION_HEADER]).toBeUndefined();
      await r.request(memberPost(r.token, {}, '/members/settings', { [MACHINE_SETTINGS_INVALIDATED_HEADER]: '1', [MACHINE_SETTINGS_ORDER_HEADER]: invalidated[MACHINE_SETTINGS_ORDER_HEADER]! }));
      expect((await r.rows())[0]!.application).toBe('applied');
      await r.request(memberPost(r.token, {}, '/members/settings', invalidated));
      expect((await r.rows()).every((leaf) => leaf.application === 'unreported' && leaf.effective === null)).toBe(true);
      await r.request(memberPost(r.token, {}, '/members/settings', oldReport));
      expect((await r.rows()).every((leaf) => leaf.application === 'unreported' && leaf.effective === null)).toBe(true);
      await r.sync();
      expect((await r.rows())[0]!.application).toBe('unreported');
      await r.sync();
      expect((await r.rows()).find((leaf) => leaf.leaf === 'capture.connect_roots')!).toMatchObject({ application: 'applied', effective: machineAutoJoinLeaves('https://s', r.home).connectRoots, storedApplies: true });
      await r.request(memberPost(r.token, {}, '/members/settings', invalidated));
      expect((await r.rows())[0]!.application).toBe('applied');
    });

    it(`${target}: names a connection only to a Project its reader may see, in the exchange, a delivery and the applied value`, async () => {
      const r = await rig(target);
      const roots = { [ROOT_KEY]: 'proj_1', ['b'.repeat(64)]: 'proj_2', ['c'.repeat(64)]: '' };
      const { ['b'.repeat(64)]: _hidden, ...seen } = roots;
      const store = (value: string) => r.sqlite.run(`INSERT OR REPLACE INTO machine_settings(machine_id,leaf,value,updated_at,updated_by) VALUES('machine_1','capture.connect_roots',?,1,'test')`, [value]);
      const sent = (block: unknown) => (block as { leaves: Record<string, unknown> }).leaves['capture.connect_roots'];
      const row = async (projectIds: string[]) => (await readClaimedMachineSettings(r.env.db, { machineId: 'machine_1', memberId: 'mem_machine_1', admitted: { kind: 'named', projectIds }, now: Date.now() }))!.filter(leaf => leaf.leaf === 'capture.connect_roots').map(leaf => [leaf.state, leaf.application, leaf.stored, leaf.appliedValue])[0]!;
      store(JSON.stringify(roots));
      expect(sent(await r.sync())).toEqual(roots);
      await r.sync();
      expect(await row(['proj_1', 'proj_2'])).toEqual(['active', 'applied', roots, roots]);
      // A value confirmed while the reader saw both Projects names the second to them no longer, and is not called applied.
      expect(await row(['proj_1'])).toEqual(['inactive', 'pending', seen, seen]);
      r.sqlite.run(BIND);
      expect(sent(await r.sync())).toEqual(seen);
      const event = sessionStartEvent({ agent: 'codex', sessionId: crypto.randomUUID(), stage: tempStager().stage }, { startedAt: Date.now() });
      const delivered = await (await r.request(memberPost(r.token, event.envelope, '/events', { [MACHINE_SETTINGS_HEADER]: MACHINE_SETTINGS_FEATURE }))).json() as { persisted: boolean; machine: unknown };
      expect([delivered.persisted, sent(delivered.machine)]).toEqual([true, seen]);
      const started = await (await r.request(memberPost(r.token, { sessionId: crypto.randomUUID(), kind: 'start' }, '/context/session'))).json() as { persisted: boolean; machine: unknown };
      expect([started.persisted, sent(started.machine)]).toEqual([true, seen]);
      store('{bad');
      expect((await row(['proj_1']))[0]).toBe('invalid');
    });

    it(`${target}: refuses to clear a valid server-written connection document`, async () => {
      const r = await rig(target);
      const value = { [ROOT_KEY]: 'proj_1' };
      r.sqlite.run(`INSERT INTO machine_settings(machine_id, leaf, value, updated_at, updated_by) VALUES ('machine_1', 'capture.connect_roots', ?, 1, 'test')`, [JSON.stringify(value)]);
      expect((await r.set('capture.connect_roots', null, true)).status).toBe(400);
      expect((r.sqlite.query(`SELECT value FROM machine_settings WHERE machine_id = 'machine_1' AND leaf = 'capture.connect_roots'`).get() as { value: string }).value).toBe(JSON.stringify(value));
    });

    it(`${target}: preserves malformed JSON and reports the fallback that the member uses`, async () => {
      const r = await rig(target);
      r.sqlite.run(`INSERT INTO machine_settings(machine_id, leaf, value, updated_at, updated_by) VALUES ('machine_1', 'capture.plan_dirs', '{bad', 1, 'test')`);
      await r.sync();
      const row = (await r.rows()).find((answer) => answer.leaf === 'capture.plan_dirs')!;
      expect(row).toMatchObject({ stored: '{bad', effective: null, nextEffective: [], state: 'invalid', storedApplies: false });
      await r.sync();
      expect((await r.rows()).find((answer) => answer.leaf === 'capture.plan_dirs')!.effective).toEqual(machinePlanDirs('https://s', r.home));
      expect((r.sqlite.query(`SELECT value FROM machine_settings WHERE machine_id = 'machine_1' AND leaf = 'capture.plan_dirs'`).get() as { value: string }).value).toBe('{bad');
    });
  }
});

it('consumes only the confirmed request and never replays it after local receipts are lost', async () => {
  const serverNow = Date.now() + 1_000;
  const r = await rig('bun', () => serverNow);
  writeInstallMarker(r.home, { channel: 'alpha', source: 'curl', bin: path.join(r.home, 'bin', 'myco') });
  expect((await r.set('capture.plan_dirs', ['plans'])).status).toBe(200);
  await r.sync(); await r.sync();
  const capture = await r.rows();
  expect(capture.every(row => row.application === 'applied')).toBe(true);
  expect((await r.set('update.channel', 'beta')).status).toBe(200);
  expect(await r.rows()).toEqual(capture);
  expect(await r.sync()).toMatchObject({ serverNow, updateRequests: { 'update.channel': { savedAt: serverNow } } });
  expect(await r.rows()).toEqual(capture);
  expect(effectiveUpdateChannel(r.home)).toBe('beta');
  expect((await r.set('update.channel', 'stable')).status).toBe(200);
  expect(await r.rows()).toEqual(capture);
  expect(await r.sync()).toMatchObject({ updateRequests: { 'update.channel': { value: 'stable' } } });
  expect(effectiveUpdateChannel(r.home)).toBe('stable');
  expect(await r.sync()).toHaveProperty('updateRequests', {});
  expect(await r.rows()).toEqual(capture);
  expect((await r.set('update.channel', null, true)).status).toBe(200);
  expect(await r.rows()).toEqual(capture);
  setUpdatePreferences(r.home, { channel: 'alpha' });
  fs.writeFileSync(path.join(r.home, 'install-update.json'), JSON.stringify({ automaticUpdates: true }));
  expect(await r.sync()).toHaveProperty('updateRequests', {});
  expect(effectiveUpdateChannel(r.home)).toBe('alpha');
});
