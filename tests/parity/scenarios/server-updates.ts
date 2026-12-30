import { createHash } from 'node:crypto';
import { takeClaimSql, releaseClaimSql } from '@goondocks/myco-server/hosted';
import { MACHINE_SETTINGS_FEATURE, MACHINE_SETTINGS_HEADER, MACHINE_UPDATE_HEADER, SERVER_UPDATE_CONSENT_PATH } from '@goondocks/myco-shared/member-protocol';
import { expect } from 'bun:test';
import {
  acceptServerUpdateSql, automaticRequestSql, bindOperatorSql, observeReleaseSql, recordLookSql, refuseServerUpdateSql,
  renderOperatorSql, reportServerUpdateSql, type Identity, type OperatorSql, type ServerUpdateState,
} from '@goondocks/myco-shared/server-update';
import { browser, client, deviceMachine, person } from '../clients/identity.ts';
import { owner, putSetting, resetSetting } from '../clients/requests.ts';
import { MEMBER_ID, type ParityScenario, type ParityTarget } from '../harness.ts';

const path = '/api/server/update';
const automaticLeaf = 'server.update.automatic';
const channelLeaf = 'server.update.channel';
const binding = { machineId: 'operator', memberId: MEMBER_ID, fingerprint: 'bound', servingVersion: 'v1', servingRelease: '2.0.0-alpha.9' };
const ask = { channel: 'alpha', release: '2.0.0-beta.1' } as const;
const dedicated = { timeoutMs: 60_000 };

function boundGeneration([row]: Record<string, unknown>[]) {
  if (typeof row?.generation !== 'string') throw new Error('Missing operator generation');
  return row.generation;
}

async function setup(target: ParityTarget, machine = binding) {
  const execute = async (command: OperatorSql | null) => {
    if (!command) return [];
    return target.name === 'selfhosted' ? target.sql(command.sql, command.values) : target.sql(renderOperatorSql(command));
  };
  const read = async () => (await owner<ServerUpdateState>(target, path)).body;
  const request = (body: unknown = ask) => owner(target, path, { method: 'POST', body: JSON.stringify(body) });
  const bind = (value: typeof binding, prior?: Identity) => execute(bindOperatorSql(value, Date.now(), prior));
  const observed = { ...machine, generation: boundGeneration(await bind(machine)), configuredChannel: ask.channel, newestRelease: null };
  await putSetting(target, channelLeaf, ask.channel);
  const status = (await owner(target, '/api/status')).body;
  const claim = { owner: 'attempt', deploymentId: target.deploymentId };
  const fence = () => target.sql(takeClaimSql({ ...claim, fromSchema: status.schema.expected }));
  const release = () => target.sql(releaseClaimSql({ ...claim, schema: status.schema.expected }));
  return { observed, execute, request, read, bind, fence, release, status };
}

export const admission: ParityScenario = {
  name: 'server updates: only one verified attempt can accept and settle outside maintenance', dedicated,
  async run(target) {
    const { observed, execute, request, bind, read, fence, release, status } = await setup(target);
    expect(status.release).toBe('source');
    const { id } = (await request()).body;
    expect((await request()).body.cause).toBe('request_open');
    const held = { ...observed, ...ask, id, attempt: 'one' };
    const accept = (values = held) => execute(acceptServerUpdateSql(values, Date.now()));
    await fence();
    expect((await owner(target, '/api/status')).status).toBe(503);
    expect(await (await fetch(target.url + '/health')).json()).toEqual({ ok: true, release: status.release });
    expect(await accept()).toEqual([]);
    await release();
    expect(await accept({ ...held, servingVersion: 'v0' })).toEqual([]);
    expect(await accept({ ...held, servingRelease: '2.0.0-alpha.8' })).toEqual([]);
    expect(await accept({ ...held, fingerprint: 'other' })).toEqual([]);
    const attempts = [held, { ...held, attempt: 'two' }];
    const race = await Promise.all(attempts.map(accept));
    expect(race.flat()).toEqual([{ id }]);
    const winner = attempts[race.findIndex(rows => rows.length)]!;
    const report = (attempt = winner) => execute(reportServerUpdateSql(attempt, { result: 'updated', successor: 'v2' }, Date.now()));
    expect(await report(attempts[race.findIndex(rows => !rows.length)])).toEqual([]);
    expect(await bind({ ...binding, machineId: 'other' }, observed)).toEqual([]);
    await fence();
    expect(await report()).toEqual([]);
    await release();
    await execute(reportServerUpdateSql(winner, { result: 'recovery_needed', reason: 'recovery_required' }, Date.now()));
    expect((await read()).lastRequest).toMatchObject({ state: 'accepted', result: 'recovery_needed',
      nextStep: expect.stringContaining(`myco server update --target ${target.name === 'selfhosted' ? 'local' : 'cloudflare'} on`) });
    expect(await report()).toEqual([{ id }]);
    expect(await report()).toEqual([]);
    expect(await bind(binding, observed)).toEqual([]);
    const generation = boundGeneration(await bind({ ...binding, servingVersion: 'v3', servingRelease: ask.release },
      { ...observed, servingVersion: 'v2', servingRelease: ask.release }));
    expect(generation).not.toBe(held.generation);
    const equal = { ...held, generation, id: (await request()).body.id, attempt: 'equal', servingVersion: 'v3', servingRelease: ask.release };
    expect(await accept(equal)).toEqual([{ id: equal.id }]);
    expect(await execute(reportServerUpdateSql({ ...equal, generation: held.generation }, { result: 'no_update' }, Date.now()))).toEqual([]);
    const unchanged = () => execute(reportServerUpdateSql(equal, { result: 'no_update' }, Date.now()));
    await fence();
    expect(await unchanged()).toEqual([]);
    await release();
    expect(await unchanged()).toEqual([{ id: equal.id }]);
  },
};

export const refusal: ParityScenario = {
  name: 'server updates: the bound operator can decline stale requests and refuse during maintenance', dedicated,
  async run(target) {
    const { observed, request, execute, read, fence, release } = await setup(target);
    expect((await request({ ...ask, release: '02.0.0' })).body.cause).toBe('invalid_release');
    expect((await request({ ...ask, release: '2.0.0-alpha.8' })).body).toEqual({
      error: 'update_conflict', cause: 'older_release', serving: binding.servingRelease, requested: '2.0.0-alpha.8', channel: 'alpha',
    });
    const held = { ...observed, ...ask, id: (await request()).body.id, attempt: 'channel' };
    await putSetting(target, channelLeaf, 'beta');
    expect(await execute(acceptServerUpdateSql(held, Date.now()))).toEqual([]);
    expect(await execute(refuseServerUpdateSql(held, 'wrong_channel', Date.now()))).toEqual([{ id: held.id }]);
    await putSetting(target, channelLeaf, 'alpha');
    const declined = { ...held, id: (await request({ ...ask, release: '2.0.1' })).body.id, attempt: "it's ?1 \\ $&" };
    await fence();
    await target.sql(renderOperatorSql(refuseServerUpdateSql(declined, 'login_required', Date.now())));
    await release();
    expect((await read()).lastRequest).toMatchObject({ result: 'refused', reason: 'login_required',
      nextStep: "Renew this machine's login and try again.", acceptedAt: null });
    expect(await target.sql('SELECT attempt FROM server_update_requests WHERE id=?1', [declined.id])).toEqual([{ attempt: declined.attempt }]);
  },
};

export const policy: ParityScenario = {
  name: 'server updates: the last answered look says what is newest and automatic retries need a new policy or a person', dedicated,
  async run(target) {
    const { observed, read, execute, request } = await setup(target);
    const current = { ...observed, newestRelease: ask.release };
    const automatic = (id: string, later = 0) => execute(automaticRequestSql(current, id, Date.now() + later));
    await execute(observeReleaseSql(observed, binding.servingRelease, Date.now()));
    const equal = { ...observed, newestRelease: binding.servingRelease };
    await putSetting(target, automaticLeaf, true);
    expect(await execute(automaticRequestSql(equal, 'equal', Date.now()))).toEqual([]);
    await execute(observeReleaseSql(equal, ask.release, Date.now()));
    expect(await execute(observeReleaseSql(equal, '2.0.0-alpha.11', Date.now()))).toEqual([]);
    // A release that is out no longer is offered to no one, whether an older one or none is left.
    for (const left of [binding.servingRelease, null]) {
      await execute(observeReleaseSql(current, left, Date.now()));
      expect((await read()).newestRelease).toBe(left);
      expect(await automatic('withdrawn')).toEqual([]);
      await execute(observeReleaseSql({ ...current, newestRelease: left }, ask.release, Date.now()));
    }
    await execute(observeReleaseSql(current, '2.0.0-alpha.1', Date.now()));
    expect((await read()).newestRelease, 'what is older than the server runs is no news').toBeNull();
    await execute(observeReleaseSql(observed, ask.release, Date.now()));
    await automatic('first');
    await putSetting(target, channelLeaf, 'alpha');
    const waiting = await read();
    expect(waiting.lastRequest).toMatchObject({ state: 'pending', id: 'first', policyRevision: waiting.policyRevision });
    await putSetting(target, automaticLeaf, false);
    expect((await read()).lastRequest?.state).toBe('cancelled');
    expect(await automatic('off')).toEqual([]);
    await putSetting(target, automaticLeaf, true);
    await automatic('channel');
    await putSetting(target, channelLeaf, 'beta');
    expect((await read()).lastRequest).toMatchObject({ id: 'channel', state: 'cancelled' });
    expect((await read()).newestRelease).toBe(ask.release);
    await putSetting(target, channelLeaf, 'alpha');
    await automatic('next');
    const held = { ...current, ...ask, id: 'next', attempt: 'held' };
    await execute(acceptServerUpdateSql(held, Date.now()));
    const abandon = (attempt: string) => execute(reportServerUpdateSql({ ...held, attempt }, { result: 'abandoned', reason: 'abandoned' }, Date.now()));
    expect(await abandon('other')).toEqual([]);
    expect(await abandon('held')).toEqual([{ id: held.id }]);
    expect(await automatic('retry')).toEqual([]);
    await putSetting(target, automaticLeaf, true);
    expect(await automatic('revised')).toEqual([{ id: 'revised' }]);
    await execute(refuseServerUpdateSql({ ...held, id: 'revised', attempt: 'refuse' }, 'missing_permission', Date.now()));
    expect(await automatic('blocked')).toEqual([]);
    const personRequest = { ...held, id: (await request()).body.id, attempt: 'person' };
    await execute(refuseServerUpdateSql(personRequest, 'unavailable', Date.now()));
    expect((await read()).lastRequest).toMatchObject({ id: personRequest.id, policyRevision: null, result: 'refused' });
    expect(await automatic('retry-person')).toEqual([]);
    const manual = await request();
    expect(manual.status).toBe(200);
    await owner(target, path + '/cancel', { method: 'POST', body: JSON.stringify(manual.body) });
    expect((await read()).lastRequest).toMatchObject({ id: manual.body.id, state: 'cancelled', reason: null });
    expect(await automatic('cancelled'), 'a person said not now').toEqual([]);
    expect(await automatic('requested', 86_400_001)).toEqual([{ id: 'requested' }]);
    await execute(observeReleaseSql(current, '2.1.0-alpha.1', Date.now()));
    await resetSetting(target, channelLeaf);
    expect((await read()).lastRequest).toMatchObject({ id: 'requested', state: 'cancelled' });
    await putSetting(target, channelLeaf, 'stable');
    const stable = { ...current, newestRelease: '2.1.0-alpha.1', configuredChannel: 'stable' } as const;
    await execute(observeReleaseSql(stable, '2.0.1', Date.now()));
    expect((await read()).newestRelease).toBe('2.0.1');
    expect(await execute(automaticRequestSql({ ...stable, newestRelease: '2.0.1' }, 'stable', Date.now()))).toEqual([{ id: 'stable' }]);
  },
};

export const hint: ParityScenario = {
  name: 'server updates: only the bound machine gets a hint and rebind cancels pending work', dedicated,
  async run(target) {
    const operator = await deviceMachine(target, target.ownerHeaders());
    const other = await person(target, '72007');
    const member = await deviceMachine(target, other.session);
    const enable = { proof: crypto.randomUUID(), revision: 0 };
    const fingerprint = createHash('sha256').update(JSON.stringify([enable.proof, enable.revision])).digest('hex');
    const { read, request, bind, execute, observed: prior } = await setup(target, { ...binding, fingerprint, machineId: member.machineId, memberId: member.memberId });
    const consent = (token: string, proof = enable.proof) =>
      client(target, SERVER_UPDATE_CONSENT_PATH, { ...enable, proof }, token);
    expect((await consent(member.token)).body).toMatchObject({ persisted: false, code: 'not_admin' });
    expect((await read()).automatic).toBe(false);
    expect((await consent(operator.token)).body.persisted).toBe(false);
    const bound = { ...binding, fingerprint, machineId: operator.machineId, memberId: operator.memberId };
    const observed = { ...bound, generation: boundGeneration(await bind(bound, prior)), configuredChannel: ask.channel, newestRelease: null };
    expect((await consent(operator.token, crypto.randomUUID())).body.persisted).toBe(false);
    expect((await consent(operator.token)).body.enabled).toBe(true);
    expect((await read()).automatic).toBe(true);
    expect((await consent(operator.token)).body).toMatchObject({ persisted: false, code: 'conflict', refusal: { actual: 1, expected: 0, next: expect.stringContaining('dashboard') } });
    expect((await browser(target, path, other.session, ask)).status).toBe(403);
    const manual = await request();
    expect((await read()).lastRequest).toMatchObject({ requestedBy: operator.memberId, state: 'pending' });
    const contact = await browser(target, '/members/settings', {
      ...target.memberHeaders(), authorization: `Bearer ${operator.token}`, [MACHINE_SETTINGS_HEADER]: MACHINE_SETTINGS_FEATURE,
      [MACHINE_UPDATE_HEADER]: JSON.stringify({ order: 1, release: '2.0.0', values: {} }),
    }, {});
    expect(contact.body.serverUpdatePending).toBe(true);
    expect((await read()).operator?.memberRelease).toBe('2.0.0');
    expect((await client(target, '/members/settings', {}, other.token)).body.serverUpdatePending).toBeUndefined();
    expect((await owner(target, path + '/cancel', { method: 'POST', body: JSON.stringify(manual.body) })).status).toBe(200);
    expect(await execute(acceptServerUpdateSql({ ...observed, ...ask, id: manual.body.id, attempt: 'cancelled' }, Date.now()))).toEqual([]);
    const pending = await request();
    const generation = boundGeneration(await bind(binding, observed));
    expect((await read()).lastRequest).toMatchObject({ id: pending.body.id, state: 'cancelled' });
    expect((await client(target, SERVER_UPDATE_CONSENT_PATH, { proof: enable.proof, revision: 1 }, operator.token)).body).toMatchObject({ persisted: false, code: 'unauthorized' });
    const stale = { ...observed, ...ask, id: (await request()).body.id, attempt: 'former' };
    expect(await execute(observeReleaseSql(observed, ask.release, Date.now()))).toEqual([]);
    expect(await execute(acceptServerUpdateSql(stale, Date.now()))).toEqual([]);
    expect(await execute(refuseServerUpdateSql(stale, 'unavailable', Date.now()))).toEqual([]);
    expect((await read()).lastRequest).toMatchObject({ id: stale.id, state: 'pending' });
    expect(await target.sql('SELECT previous_machine, machine_id FROM server_operator_changes ORDER BY id')).toEqual([
      { previous_machine: member.machineId, machine_id: operator.machineId },
      { previous_machine: operator.machineId, machine_id: binding.machineId },
    ]);
    const decline = { proof: crypto.randomUUID(), revision: 1, automatic: false };
    await bind({ ...bound, fingerprint: createHash('sha256').update(JSON.stringify([decline.proof, decline.revision, false])).digest('hex') }, { ...binding, generation });
    expect((await client(target, SERVER_UPDATE_CONSENT_PATH, { ...decline, automatic: true }, operator.token)).body.persisted).toBe(false);
    expect((await client(target, SERVER_UPDATE_CONSENT_PATH, decline, operator.token)).body).toMatchObject({ persisted: true, enabled: false });
    expect((await read()).automatic).toBe(false);
  },
};

export const look: ParityScenario = {
  name: 'server updates: a look is one ask however often it is made, reaches only the server’s own machine, and holds back no update', dedicated,
  async run(target) {
    const ask = () => owner(target, path + '/look', { method: 'POST', body: '{}' });
    expect(await ask()).toMatchObject({ status: 409, body: { cause: 'no_operator' } });
    const operator = await deviceMachine(target, target.ownerHeaders());
    const other = await person(target, '72009');
    const member = await deviceMachine(target, other.session);
    const bound = { ...binding, machineId: operator.machineId, memberId: operator.memberId };
    const { observed, read, execute, bind, request } = await setup(target, bound);
    const told = async (token: string) => {
      const { serverLookAsked, serverUpdatePending } = (await client(target, '/members/settings', {}, token)).body;
      return { serverLookAsked, serverUpdatePending };
    };
    const quiet = { serverLookAsked: undefined, serverUpdatePending: undefined };
    const { askedAt } = (await ask()).body;
    expect(await read(), 'choosing a channel asked for the look').toMatchObject({ lastLook: null, lookAskedAt: askedAt });
    expect((await browser(target, path + '/look', other.session, {})).status).toBe(403);
    expect(await told(operator.token)).toEqual({ ...quiet, serverLookAsked: true });
    expect(await told(member.token)).toEqual(quiet);
    const waiting = await request();
    expect(waiting.status, 'an update can be asked for while a look waits').toBe(200);
    expect(await told(operator.token)).toEqual({ ...quiet, serverUpdatePending: true });
    await owner(target, path + '/cancel', { method: 'POST', body: JSON.stringify(waiting.body) });

    const at = Date.now();
    expect(await execute(recordLookSql({ ...observed, lookAskedAt: askedAt, configuredChannel: 'beta' }, null, at, true)), 'a look on a channel the server left').toEqual([]);
    expect(await execute(recordLookSql({ ...observed, lookAskedAt: askedAt, fingerprint: 'other' }, null, at, true)), 'a machine that is not the operator').toEqual([]);
    expect((await read()).lookAskedAt).toBe(askedAt);
    await execute(recordLookSql({ ...observed, lookAskedAt: null }, '2.0.0-alpha.9', at - 1, true));
    expect(await read(), 'a look that began before it was asked for').toMatchObject({ lastLook: { at: at - 1 }, lookAskedAt: askedAt });
    await execute(recordLookSql({ ...observed, lookAskedAt: askedAt }, '2.0.0-alpha.9', at, true));
    expect(await read()).toMatchObject({ lastLook: { at, channel: 'alpha', release: '2.0.0-alpha.9' }, lookAskedAt: null, operator: { picksUp: true } });
    expect(await told(operator.token)).toEqual(quiet);

    const again = (await ask()).body.askedAt;
    expect(again).toBeGreaterThan(askedAt);
    await putSetting(target, channelLeaf, 'alpha');
    expect((await read()).lookAskedAt, 'saving the channel it has asks for nothing').toBe(again);
    await putSetting(target, channelLeaf, 'beta');
    expect((await read()).lookAskedAt).toBeGreaterThan(again);
    const lookAskedAt = (await read()).lookAskedAt ?? null;
    await execute(recordLookSql({ ...observed, configuredChannel: 'beta', lookAskedAt }, null, at + 1, true));
    expect(await read()).toMatchObject({ lastLook: { at: at + 1, channel: 'beta', release: null }, lookAskedAt: null });
    await bind({ ...binding, machineId: 'next' }, observed);
    expect(await read(), 'another machine has not looked').toMatchObject({ lastLook: null, lookAskedAt: null, operator: { picksUp: null } });
  },
};
