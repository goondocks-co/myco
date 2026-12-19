import { expect } from 'bun:test';
import { MACHINE_SETTINGS_FEATURE, MACHINE_SETTINGS_HEADER } from '@goondocks/myco-shared/member-protocol';
import { MAX_PROJECTS } from '@myco-server-worker/constants.js';
import { assignRole, client } from '../clients/identity.ts';
import { archived as whileArchived, createProject } from '../clients/requests.ts';
import { lit, memberHeadersFor } from '../harness.ts';
import { carried, succeeded } from './compare.ts';
import type { Persona, SignedIn } from './personas.ts';
import { raced, type Subject } from './races.ts';
import { secretsOf, type Walker } from './walk.ts';
import type { Held } from './worlds.ts';

/** A sandbox credential for Project `own`, and the two Projects its person never joined. */
interface Sandbox { walker: Walker; own: Held; active: Held; archived: Held; bound: Persona }

const rootKey = (): string => crypto.randomUUID().replaceAll('-', '').slice(0, 16);
const unheld = (): string => `github.com/parity/${crypto.randomUUID()}`;
const ask = async ({ walker: { target }, own }: Sandbox, { token }: SignedIn, path: string, body: unknown): Promise<Record<string, any>> =>
  (await client(target, path, body, token, request => { request.headers.set('x-myco-project', own.projectId); return fetch(request); })).body;
const starts = (sandbox: Sandbox, machine: SignedIn, remote: string) => ask(sandbox, machine, '/context/session', { kind: 'start', sessionId: crypto.randomUUID(), remote: `https://${remote}` });
const meets = (sandbox: Sandbox, machine: SignedIn, remote: string) => ask(sandbox, machine, '/members/projects/resolve', { rootKey: rootKey(), label: 'met', remote: `https://${remote}` });
const looksUp = (sandbox: Sandbox, machine: SignedIn, remote: string) => ask(sandbox, machine, '/members/projects/by-remote', { remote });
/** Which Project a remote names: a lookup answers a sandbox only for its own. */
const holderOf = async ({ walker: { target } }: Sandbox, remote: string) => (await target.sql(`SELECT project_id AS id FROM project_remotes WHERE remote = ${lit(remote)}`)).map(({ id }) => id);
/** The sandbox on a machine of its own, and what ends its sign-in. */
export const sandboxed = ({ bound }: Sandbox) => async (): Promise<Subject> => {
  const { token, tokenId } = await bound.spare!();
  return { persona: { ...bound, bearer: projectId => memberHeadersFor(token, projectId) }, ends: { change: 'unbind', tokenId } };
};

/**
 * What the design hands to commit 8: a sandbox credential is admitted today where it should not be. Each entry holds the
 * exact answer the server gives now, so one that is closed fails here by name and comes off the list, which ends empty.
 */
const GAPS: Record<string, (sandbox: Sandbox) => Promise<void>> = {
  'a session start claims a remote nobody holds': async sandbox => {
    const machine = await sandbox.bound.spare!(), remote = unheld();
    expect(await starts(sandbox, machine, remote)).toMatchObject({ persisted: true });
    expect(await holderOf(sandbox, remote)).toEqual([sandbox.own.projectId]);
    expect(await looksUp(sandbox, machine, remote)).toEqual({ persisted: true, project: { projectId: sandbox.own.projectId, name: sandbox.own.projectId } });
  },
  'a session start leaves a remote another Project holds, which a lookup then tells from one nobody holds': async sandbox => {
    const machine = await sandbox.bound.spare!();
    for (const { remote, projectId } of [sandbox.active, sandbox.archived]) {
      expect(await starts(sandbox, machine, remote)).toMatchObject({ persisted: true });
      expect(await holderOf(sandbox, remote)).toEqual([projectId]);
      expect(await looksUp(sandbox, machine, remote)).toEqual({ persisted: true, project: null });
    }
  },
  'a session start claims a remote for an archived Project': async sandbox => {
    const machine = await sandbox.bound.spare!(), remote = unheld();
    await whileArchived(sandbox.walker.target, sandbox.own.projectId, async () => { expect(await starts(sandbox, machine, remote)).toMatchObject({ persisted: true }); });
    expect(await holderOf(sandbox, remote)).toEqual([sandbox.own.projectId]);
  },
  'a repository with a remote nobody holds is given a new Project': async sandbox => {
    const remote = unheld(), answer = await meets(sandbox, await sandbox.bound.spare!(), remote);
    expect(answer).toEqual({ persisted: true, projectId: expect.any(String), name: 'met', created: true });
    expect(await holderOf(sandbox, remote)).toEqual([answer.projectId]);
  },
  'a change of its person’s role leaves the credential bound': async sandbox => {
    const { walker: { target }, bound, own } = sandbox, machine = await bound.spare!(), list = () => ask(sandbox, machine, '/members/projects/list', {});
    const only = { persisted: true, projects: [expect.objectContaining({ projectId: own.projectId })] };
    for (const role of ['admin', 'member'] as const) {
      expect((await assignRole(target, bound.own.memberId, role)).status).toBe(200);
      expect(await list()).toEqual(only);
    }
  },
  'a machine’s settings are still noted once its binding ended in front of the note': async sandbox => {
    const { answer, stored } = await raced({ walker: sandbox.walker, held: sandbox.own, subject: sandboxed(sandbox), name: 'POST /members/harnesses/report',
      statement: 'settings_contract_supported=1', headers: { [MACHINE_SETTINGS_HEADER]: MACHINE_SETTINGS_FEATURE } });
    expect({ succeeded: succeeded(answer), noted: stored.some(row => row.startsWith('machine_claims + ') && row.includes('"settings_contract_supported":1')) }).toEqual({ succeeded: true, noted: true });
  },
};

/** Holds each gap to its answer. */
export async function stillOwed(sandbox: Sandbox): Promise<void> {
  const { coverage } = sandbox.walker;
  for (const [gap, holds] of Object.entries(GAPS)) {
    try { await coverage.gap(holds(sandbox)); } catch (error) {
      coverage.fail(gap, sandbox.bound.name, `no longer answers as listed: take it off the list if commit 8 closed it: ${(error as Error).message.replace(/\s+/g, ' ').slice(0, 300)}`);
    }
  }
}

/** A repository whose remote another Project holds joins nothing, and is told the same whether that Project is archived or not, and nothing of it. */
export async function heldAddress(sandbox: Sandbox): Promise<void> {
  const machine = await sandbox.bound.spare!();
  for (const other of [sandbox.active, sandbox.archived]) {
    const answer = await meets(sandbox, machine, other.remote);
    expect(answer).toEqual({ persisted: false, code: 'no_project', reason: 'Project not found' });
    expect(carried(JSON.stringify(answer), secretsOf(other))).toEqual([]);
  }
}

/** A Deployment that holds as many Projects as it may says so, naming the ceiling every Deployment has and neither how many it holds nor whose they are. */
export async function projectCeiling(sandbox: Sandbox): Promise<void> {
  // How many more Projects the Deployment takes, which no one list counts.
  const { walker: { target }, bound } = sandbox, [{ held }] = await target.sql('SELECT COUNT(*) AS held FROM projects WHERE archived_at IS NULL') as [{ held: number }];
  for (let left = MAX_PROJECTS - held; left > 0; left -= 50)
    for (const { status } of await Promise.all(Array.from({ length: Math.min(50, left) }, () => createProject(target, `p-${crypto.randomUUID()}`, 'filler')))) expect(status).toBe(201);
  expect(await meets(sandbox, await bound.spare!(), unheld())).toEqual({ persisted: false, code: 'refused', reason: 'this server already holds 1000 projects; an admin can archive one from the dashboard' });
}
