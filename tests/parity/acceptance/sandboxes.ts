import { expect } from 'bun:test';
import { MACHINE_SETTINGS_FEATURE, MACHINE_SETTINGS_HEADER } from '@goondocks/myco-shared/member-protocol';
import { exchangeJoinCode } from '@myco/member/join-code.js';
import { MEMBER_TOKEN_REFRESH_WINDOW_MS, MEMBER_TOKEN_TTL_MS } from '@myco-server-worker/auth/tokens.js';
import { assignRole, browser, client, type Person } from '../clients/identity.ts';
import { ageRows, lit, memberHeadersFor, type ParityTarget } from '../harness.ts';
import { succeeded } from './compare.ts';
import type { Persona, SignedIn } from './personas.ts';
import { raced, type Subject } from './races.ts';
import type { Walker } from './walk.ts';
import { posted, settleSignIns, type Held } from './worlds.ts';

/** The client's requests, from the address every client of the walk has. */
const dialled = ((input: string | URL | Request, init?: RequestInit) => {
  const request = new Request(input, init);
  request.headers.set('cf-connecting-ip', '1.2.3.4');
  return fetch(request);
}) as typeof fetch;

/** Signs a sandbox in to `target.projectId` as a sandbox's first hook does: an administrator issues its code for the person who sponsors it, and the client spends it. */
export async function sandboxOf(target: ParityTarget, sponsorId: string, machineId = `machine_${crypto.randomUUID()}`): Promise<SignedIn> {
  const { key } = await posted(target, '/api/enrollment', { memberId: sponsorId, projectId: target.projectId }, 201);
  const spent = await exchangeJoinCode({ serverUrl: target.url, key }, { machineId, runtimeKind: 'sandbox', forProject: true, fetch: dialled });
  if (!spent.ok) throw new Error(`the sandbox was not signed in: ${spent.code} ${spent.reason}`);
  expect(spent.answer).toMatchObject({ memberId: sponsorId, projectId: target.projectId });
  await settleSignIns(target);
  return { token: spent.answer.token, tokenId: spent.answer.tokenId, machineId };
}

type Standing = Record<'join' | 'leave', (projectId: string) => Promise<void>>;

/** A sandbox of `sponsor`, who belongs to the Project again each time and leaves it in front of the write. */
export const leavingSandbox = (target: ParityTarget, bound: Persona, sponsor: Pick<Person, 'id'>, { join }: Standing) => async (): Promise<Subject> => {
  await join(target.projectId);
  const { token, tokenId, machineId } = await sandboxOf(target, sponsor.id);
  return { persona: { ...bound, own: { ...bound.own, memberId: sponsor.id, machineId, tokenId }, bearer: projectId => memberHeadersFor(token, projectId) },
    ends: { change: 'remove', memberId: sponsor.id, projectId: target.projectId } };
};

/** A sandbox of `sponsor`, an administrator again each time and in no Project, who is demoted in front of the write. */
export const demotedSandbox = (target: ParityTarget, bound: Persona, sponsor: Pick<Person, 'id'>) => async (): Promise<Subject> => {
  expect((await assignRole(target, sponsor.id, 'admin')).status).toBe(200);
  const { token, tokenId, machineId } = await sandboxOf(target, sponsor.id);
  return { persona: { ...bound, own: { ...bound.own, memberId: sponsor.id, machineId, tokenId }, bearer: projectId => memberHeadersFor(token, projectId) },
    ends: { change: 'demote', memberId: sponsor.id } };
};

/** A machine's report is stored, and what it says of its settings is noted in a commit of its own: a sandbox that ended between the two is not noted, and is told no settings. */
export async function endedBeforeItsNote(walker: Walker, held: Held, sandboxed: () => Promise<Subject>): Promise<void> {
  let machineId = '';
  const subject = async () => { const each = await sandboxed(); machineId = each.persona.own.machineId; return each; };
  const { answer } = await raced({ walker, held, subject, name: 'POST /members/harnesses/report', statement: 'settings_contract_supported=1', headers: { [MACHINE_SETTINGS_HEADER]: MACHINE_SETTINGS_FEATURE } });
  expect({ succeeded: succeeded(answer), told: answer.text.includes('"machine"'), noted: await walker.target.sql(`SELECT settings_contract_supported AS noted FROM machine_claims WHERE machine_id = ${lit(machineId)}`) })
    .toEqual({ succeeded: true, told: false, noted: [{ noted: 0 }] });
}

/**
 * A sandbox keeps its one Project whatever becomes of its sponsor's role while they are a member of it, and ends with
 * their standing there: as they leave, or as they stop being an administrator who was no member. Nothing revives it, and a
 * renewed sign-in reaches no more than the one it replaces: `elsewhere` is a Project its sponsor is in and it is not.
 */
export async function followsItsSponsor(target: ParityTarget, sponsor: Pick<Person, 'id'>, { join, leave }: Standing, elsewhere: string): Promise<void> {
  const { projectId } = target, only = { persisted: true, projects: [expect.objectContaining({ projectId })] };
  const list = async ({ token }: Pick<SignedIn, 'token'>) => (await client(target, '/members/projects/list', {}, token)).body;
  const role = async (next: 'admin' | 'member') => expect((await assignRole(target, sponsor.id, next)).status).toBe(200);
  const ended = async (sandbox: Pick<SignedIn, 'token'>) => expect(await list(sandbox)).toMatchObject({ persisted: false });
  await join(projectId);
  const member = await sandboxOf(target, sponsor.id);
  for (const next of ['admin', 'member'] as const) {
    await role(next);
    expect(await list(member)).toEqual(only);
  }
  await join(elsewhere);
  await ageRows(target, { table: 'member_credentials', column: 'expires_at', byMs: MEMBER_TOKEN_TTL_MS - MEMBER_TOKEN_REFRESH_WINDOW_MS / 2, match: { id: member.tokenId } });
  const { body } = await client(target, '/tokens/refresh', {}, member.token), renewed = { token: String(body.token) };
  expect(body).toMatchObject({ refreshed: true });
  expect(await list(renewed)).toEqual(only);
  expect((await browser(target, '/mcp', memberHeadersFor(renewed.token, elsewhere), { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'myco_sessions', arguments: { project: elsewhere } } })).body)
    .toMatchObject({ result: { isError: true, structuredContent: { result: { error: 'Project not found' } } } });
  await leave(projectId);
  await ended(renewed);
  await role('admin');
  const administrators = await sandboxOf(target, sponsor.id);
  expect(await list(administrators)).toEqual(only);
  await ended(renewed);
  // With its sign-in still live, what its sponsor may reach is all that lets it in.
  const held = (value: 'admin' | 'member') => target.sql(`UPDATE members SET role = ${lit(value)} WHERE id = ${lit(sponsor.id)}`);
  await held('member');
  expect(await list(administrators)).toEqual({ persisted: true, projects: [] });
  await held('admin');
  await role('member');
  await ended(administrators);
  await join(projectId);
  for (const sandbox of [renewed, administrators]) await ended(sandbox);
}
