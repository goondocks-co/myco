import { expect } from 'bun:test';
import type { Action, SubjectKind } from '@myco-server-worker/auth/policy.js';
import { RUN_TOOL_MAP } from '@myco-server-worker/mcp/run-allowlist.js';
import { blob, transcript } from '../clients/capture.ts';
import { asMember } from '../clients/runs.ts';
import { owner } from '../clients/requests.ts';
import { assignRole, deviceMachine, person } from '../clients/identity.ts';
import type { ParityTarget } from '../harness.ts';
import { documentsPublished, MEMBER_ID, memberHeadersFor } from '../harness.ts';
import type { Standing } from '../owner-review/stop-race.ts';
import { actionsOf, type Case } from './cases.ts';
import { settledSignIn, type Deployment, type Task, type Work } from './worlds.ts';

/**
 * Whether a member sees only the Projects they are in. While this is false a member sees every active Project, and the
 * walk asserts that a member's answers move with the owner's. The commit that gives members their own Projects turns it
 * true: members then join the confined personas, whose answers and stored rows may not move at all.
 */
const MEMBERS_SEE_ONLY_THEIR_OWN = false;

export type PersonaName = 'owner' | 'administrator' | 'member' | 'removed member' | 'bound credential' | 'access key' | 'run' | 'runner' | 'telemetry sender' | 'anyone';

/** The machine, credential, reported repository and raw uploads a persona calls its own. Only its uploader reads a raw upload back. */
interface Own { memberId: string; machineId: string; tokenId: string; rootKey: string; blobKey: string; transcriptSession: string }

export interface Persona {
  name: PersonaName;
  kinds: readonly SubjectKind[];
  standing: 'owner' | 'admin' | 'member';
  /** A signed-in browser, for the session routes. */
  session?: Record<string, string>;
  /** Headers of a machine client naming a Project, for the member routes and the tools. A run's tools each belong to one task, so a run's credential follows the case. */
  bearer?: (projectId: string, entry: Case) => Record<string, string>;
  own: Own;
  /** Signs in once more with the same standing, for a request that ends or replaces the credential it is sent with. */
  spare?: () => Promise<SignedIn>;
}
export interface SignedIn { token: string; tokenId: string; machineId: string }

/** The personas whose answers and writes a Project they are not in may never move. Reads and writes both take this one list. */
const CONFINED: ReadonlySet<PersonaName> = new Set<PersonaName>(['bound credential', 'access key', 'run', ...(MEMBERS_SEE_ONLY_THEIR_OWN ? ['member', 'removed member'] as const : [])]);
export const confined = ({ name }: Pick<Persona, 'name'>): boolean => CONFINED.has(name);

const NEEDS: Partial<Record<Action, 'admin' | 'owner'>> = { admin: 'admin', 'admin.read': 'admin', place: 'admin', erase: 'admin', owner: 'owner' };
const RANK = { member: 0, admin: 1, owner: 2 } as const;

/** Whether a case's declaration admits the persona's kind at all. */
export const presents = (entry: Case, persona: Persona): boolean => entry.declaration.subjects.some(kind => persona.kinds.includes(kind))
  && (entry.route?.auth === 'session' ? persona.session !== undefined : persona.bearer !== undefined);

/** The operations some task's run is offered. A tool may admit runs and be offered to none: then no run can call it. */
const OFFERED_TO_RUNS: ReadonlySet<string> = new Set(Object.values(RUN_TOOL_MAP).flat().map(({ tool, op }) => `${tool} ${op}`));

/** Whether a case declares itself closed to the persona's standing: every action it takes needs a higher role, or an unbound person. */
export function declaredRefusal(entry: Case, persona: Persona): boolean {
  if (persona.name === 'run' && entry.tool !== undefined && !OFFERED_TO_RUNS.has(`${entry.tool.name} ${entry.tool.op}`)) return true;
  const needs = actionsOf(entry.declaration).map(action => NEEDS[action] ?? 'member');
  const least = needs.reduce((low, next) => RANK[next] < RANK[low] ? next : low);
  if (persona.name === 'bound credential' && least !== 'member') return true;
  return RANK[persona.standing] < RANK[least];
}

/**
 * A machine's headers. One credential may send 300 requests a minute, so a person walks with several of the same machine:
 * what a request says of its own credential always comes from the first, and everything else from each in turn.
 */
const bearing = (tokens: readonly string[]) => {
  let sent = 0;
  return (projectId: string, { projects }: Case) => memberHeadersFor(tokens[projects === 'none' ? 0 : (sent += 1) % tokens.length]!, projectId);
};
/** More credentials for a machine its person already signed in. */
async function signIns(target: ParityTarget, session: Record<string, string>, machineId: string, count: number): Promise<Array<{ token: string; tokenId: string }>> {
  const signed = [];
  for (let index = 0; index < count; index += 1) {
    signed.push(await deviceMachine(target, session, machineId));
    await settledSignIn(target, machineId);
  }
  return signed;
}
const EXTRA = 3;
/** Another machine the person signs in on. */
const another = (target: ParityTarget, session: Record<string, string>) => async (): Promise<SignedIn> => {
  const machine = await deviceMachine(target, session);
  await settledSignIn(target, machine.machineId);
  return machine;
};

export async function standing(target: ParityTarget, change: Standing): Promise<void> {
  const response = await fetch(`${target.url}/__parity/standing`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(change) });
  expect(response.status).toBe(200);
}
export const removeFrom = (target: ParityTarget, memberId: string, projectId: string) => standing(target, { change: 'remove', memberId, projectId });

export async function addTo(target: ParityTarget, memberId: string, projectId: string): Promise<void> {
  const response = await fetch(`${target.url}/api/projects/${projectId}/members/${memberId}`, { method: 'PUT', headers: { ...target.ownerHeaders(), origin: target.url, 'content-type': 'application/json' }, body: '{}' });
  expect({ status: response.status, body: response.ok ? null : await response.text() }).toEqual({ status: 200, body: null });
}

let accounts = 0;
const account = (): string => String(810_000_000 + (accounts += 1));
const rootKey = (): string => crypto.randomUUID().replaceAll('-', '').slice(0, 16);

/** A repository the machine holding `token` reported and cannot capture, which its own person may connect or dismiss. */
export async function reportRepository(target: ParityTarget, token: string, key: string): Promise<void> {
  const response = await fetch(`${target.url}/members/uncaptured`, { method: 'POST', headers: { ...memberHeadersFor(token, target.projectId), 'content-type': 'application/json' },
    body: JSON.stringify({ rootKey: key, label: 'scratch', reason: 'outside_folders' }) });
  expect(await response.json() as unknown).toMatchObject({ persisted: true });
}

/** A screenshot and a transcript the machine holding `token` uploaded to the Project. */
async function uploads(target: ParityTarget, token: string, name: string): Promise<Pick<Own, 'blobKey' | 'transcriptSession'>> {
  const mine = asMember(target, token), transcriptSession = crypto.randomUUID();
  await transcript(mine, transcriptSession, `${JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: `A question from ${name}` }] } })}\n`);
  await documentsPublished(target, transcriptSession);
  return { blobKey: await blob(mine, new TextEncoder().encode(`an upload by ${name}`)), transcriptSession };
}

/** A person in the Project, with a browser, a machine and a repository it reported. */
async function someone(target: ParityTarget, name: 'administrator' | 'member' | 'removed member', role: 'admin' | 'member'): Promise<Persona> {
  const joined = await person(target, account(), { login: name.replace(' ', '-') });
  if (role === 'admin') expect((await assignRole(target, joined.id, 'admin')).status).toBe(200);
  await addTo(target, joined.id, target.projectId);
  const key = rootKey();
  await reportRepository(target, joined.token, key);
  return { name, kinds: ['member', 'account'], standing: role, session: joined.session, spare: another(target, joined.session), bearer: bearing([joined.token, ...(await signIns(target, joined.session, joined.machineId, EXTRA)).map(({ token }) => token)]), own: { memberId: joined.id, machineId: joined.machineId, tokenId: joined.tokenId, rootKey: key, ...await uploads(target, joined.token, name) } };
}

/** A sandbox credential bound to `target.projectId`, on a person who is in it, and another of the same standing that reads nothing until it is asked to. */
export async function boundCredential(target: ParityTarget): Promise<{ bound: Persona; again: Persona }> {
  const sponsor = await person(target, account(), { login: 'sponsor' });
  await addTo(target, sponsor.id, target.projectId);
  const bind = async (): Promise<Persona> => {
    const machine = await deviceMachine(target, sponsor.session), own = { memberId: sponsor.id, machineId: machine.machineId, tokenId: machine.tokenId, rootKey: rootKey(), ...await uploads(target, machine.token, 'a sandbox') };
    await settledSignIn(target, machine.machineId);
    const signed = [machine, ...await signIns(target, sponsor.session, machine.machineId, EXTRA)], spare = another(target, sponsor.session);
    for (const { tokenId } of signed) await standing(target, { change: 'bind', tokenId, projectId: target.projectId });
    return { name: 'bound credential', kinds: ['member'], standing: 'member', bearer: bearing(signed.map(({ token }) => token)), own,
      spare: async () => { const machine = await spare(); await standing(target, { change: 'bind', tokenId: machine.tokenId, projectId: target.projectId }); return machine; } };
  };
  return { bound: await bind(), again: await bind() };
}

const NOBODY: Own = { memberId: '', machineId: '', tokenId: '', rootKey: '', blobKey: '', transcriptSession: '' };
/** A Project's access key, and `others` of the same Project that share its requests. A key acts on its own notes alone, so one that writes has none. */
export async function accessKey(target: ParityTarget, key: string, others = EXTRA): Promise<Persona> {
  const keys = [key];
  for (let index = 0; index < others; index += 1) {
    const issued = await owner(target, `/api/projects/${target.projectId}/grants`, { method: 'POST', body: JSON.stringify({ label: `walk key ${index}` }) });
    expect(issued.status).toBe(201);
    keys.push(String(issued.body.key));
  }
  let sent = 0;
  return { name: 'access key', kinds: ['grant'], standing: 'member', bearer: () => ({ authorization: `Bearer ${keys[(sent += 1) % keys.length]}`, 'cf-connecting-ip': '1.2.3.4' }), own: NOBODY };
}
/** Someone who presents nothing. */
export const ANYONE: Persona = { name: 'anyone', kinds: ['public'], standing: 'member', bearer: () => ({}), own: NOBODY };
/** A Project's live runs: each tool is called by the run whose task has it. */
export const runsOf = ({ runs }: Work): Persona => ({ name: 'run', kinds: ['run'], standing: 'member', own: NOBODY,
  bearer: (projectId, entry) => memberHeadersFor(runs[taskOf(entry)].runToken, projectId) });
const TASK_OF: Record<string, Task> = { 'myco_run_sessions material': 'title-summary', 'myco_run_sessions title': 'title-summary', 'myco_run_map get': 'canopy-map', 'myco_run_map write': 'canopy-map',
  'myco_run_curation answer': 'curate-spores', 'myco_run_plans resolve': 'curate-plans', 'myco_run_cards material': 'turn-cards', 'myco_run_cards get': 'turn-cards', 'myco_run_cards write': 'turn-cards' };
const taskOf = ({ name }: Case): Task => TASK_OF[name] ?? 'extract-curate';

/** The owner, whose own machine, credential and reported repository are the ones the Deployment was given. */
async function ownerOf(target: ParityTarget, at: Deployment): Promise<Persona> {
  at.tokens.push(...(await signIns(target, target.ownerHeaders(), at.machineId, EXTRA)).map(({ token }) => token));
  return { name: 'owner', kinds: ['member', 'account'], standing: 'owner', session: target.ownerHeaders(), spare: another(target, target.ownerHeaders()), bearer: bearing(at.tokens),
    own: { memberId: MEMBER_ID, machineId: at.machineId, tokenId: at.machineTokenId, rootKey: at.rootKey, ...await uploads(target, at.machineToken, 'the owner') } };
}

/** The people of the walk: the owner, an administrator, a member of the Project, and one who will be added to another and removed. */
export async function people(target: ParityTarget, at: Deployment): Promise<{ owner: Persona; administrator: Persona; member: Persona; removed: Persona }> {
  return { owner: await ownerOf(target, at), administrator: await someone(target, 'administrator', 'admin'), member: await someone(target, 'member', 'member'), removed: await someone(target, 'removed member', 'member') };
}
