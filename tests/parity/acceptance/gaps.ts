import { expect } from 'bun:test';
import { MACHINE_SETTINGS_FEATURE, MACHINE_SETTINGS_HEADER } from '@goondocks/myco-shared/member-protocol';
import { assignRole, client } from '../clients/identity.ts';
import { succeeded } from './compare.ts';
import type { Persona } from './personas.ts';
import { raced, type Subject } from './races.ts';
import type { Walker } from './walk.ts';
import type { Held } from './worlds.ts';
import { memberHeadersFor } from '../harness.ts';

/** A sandbox credential for Project `own`. */
export interface Sandbox { walker: Walker; own: Held; bound: Persona }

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
  'a change of its person’s role leaves the credential bound': async ({ walker: { target }, bound, own }) => {
    const { token } = await bound.spare!(), list = async () => (await client(target, '/members/projects/list', {}, token)).body;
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
