import { SPORE_WRITE_TOOL } from '@myco-server-worker/core/tool-catalogue.js';
import { isExternalOffer } from '@myco-server-worker/mcp/external.js';
import { expect } from 'bun:test';
import type { Action, SubjectKind } from '@myco-server-worker/auth/policy.js';
import { RUN_TOOL_MAP } from '@myco-server-worker/mcp/run-allowlist.js';
import { blob, transcript } from '../clients/capture.ts';
import { asMember } from '../clients/runs.ts';
import { assignRole, client, person } from '../clients/identity.ts';
import { owner } from '../clients/requests.ts';
import { documentsPublished, MEMBER_ID, memberHeadersFor, type ParityTarget } from '../harness.ts';
import type { Standing } from '../owner-review/stop-race.ts';
import { actionsOf, type Case } from './cases.ts';
import { sandboxOf } from './sandboxes.ts';
import { posted, rootKey, signIn, type Deployment, type Task, type Work } from './worlds.ts';

/** The name a persona calls a tool by: over an access key, a note is saved and superseded by a tool of its own. */
export const toolNamed = (persona: Pick<Persona, 'name'>, tool: string, op: string): string =>
  persona.name === 'access key' && tool === 'myco_spores' && isExternalOffer(SPORE_WRITE_TOOL, op) ? SPORE_WRITE_TOOL : tool;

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
const CONFINED: ReadonlySet<PersonaName> = new Set<PersonaName>(['member', 'removed member', 'bound credential', 'access key', 'run']);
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
/** How many more credentials a person's machine has. */
const EXTRA = 3;
async function signedIn(target: ParityTarget, session: Record<string, string>, machineId: string): Promise<SignedIn[]> {
  const signed: SignedIn[] = [];
  for (let index = 0; index < EXTRA; index += 1) signed.push(await signIn(target, session, machineId));
  return signed;
}
const tokensOf = (signed: readonly SignedIn[]): string[] => signed.map(({ token }) => token);

export const standing = (target: ParityTarget, change: Standing): Promise<void> => posted(target, '/__parity/standing', change);
/** Where a person's membership of a Project began, as an administrator's page of its people names it. */
export const startIn = async (target: ParityTarget, memberId: string, projectId: string): Promise<number> =>
  (await owner(target, `/api/projects/${projectId}/members?limit=200`)).body.rows.find((row: { memberId: string }) => row.memberId === memberId).startRevision;
/** An administrator takes a person out of a Project. */
export const removeFrom = async (target: ParityTarget, memberId: string, projectId: string): Promise<void> =>
  posted(target, `/api/projects/${projectId}/members/${memberId}`, { startRevision: await startIn(target, memberId, projectId) }, 200, 'DELETE');
export const addTo = (target: ParityTarget, memberId: string, projectId: string): Promise<void> => posted(target, `/api/projects/${projectId}/members/${memberId}`, {}, 200, 'PUT');

let accounts = 0;
const account = (): string => String(810_000_000 + (accounts += 1));

/** A repository the machine holding `token` reported and cannot capture, which its own person may connect or dismiss. */
export async function reportRepository(target: ParityTarget, token: string): Promise<{ rootKey: string }> {
  const held = { rootKey: rootKey() };
  expect((await client(target, '/members/uncaptured', { ...held, label: 'scratch', reason: 'outside_folders' }, token)).body).toMatchObject({ persisted: true });
  return held;
}

/** A screenshot and a transcript the machine holding `token` uploaded to the Project. */
async function uploads(target: ParityTarget, token: string, name: string): Promise<Pick<Own, 'blobKey' | 'transcriptSession'>> {
  const mine = asMember(target, token), transcriptSession = crypto.randomUUID();
  await transcript(mine, transcriptSession, `${JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: `A question from ${name}` }] } })}\n`);
  await documentsPublished(target, transcriptSession);
  return { blobKey: await blob(mine, new TextEncoder().encode(`an upload by ${name}`)), transcriptSession };
}

/** A person who joined from an invitation to the Project, with a browser, a machine and a repository it reported. */
async function someone(target: ParityTarget, name: 'administrator' | 'member' | 'removed member', role: 'admin' | 'member'): Promise<Persona> {
  const { id, session, machineId, token, tokenId } = await person(target, account(), { login: name.replace(' ', '-'), within: [target.projectId] });
  if (role === 'admin') expect((await assignRole(target, id, 'admin')).status).toBe(200);
  return { name, kinds: ['member', 'account'], standing: role, session, spare: () => signIn(target, session), bearer: bearing([token, ...tokensOf(await signedIn(target, session, machineId))]),
    own: { memberId: id, machineId, tokenId, ...await reportRepository(target, token), ...await uploads(target, token, name) } };
}

/** Someone who sponsors sandboxes, and how they come to belong to a Project and leave it. */
export async function sponsorOf(target: ParityTarget) {
  const { id } = await person(target, account(), { login: 'sponsor' });
  return { id, join: (projectId: string) => addTo(target, id, projectId), leave: (projectId: string) => removeFrom(target, id, projectId) };
}

/** A sandbox signed in to `target.projectId` by a person who is in it, and another of the same standing that reads nothing until it is asked to. */
export async function boundCredential(target: ParityTarget): Promise<{ bound: Persona; again: Persona }> {
  const { id, join } = await sponsorOf(target);
  await join(target.projectId);
  const sandbox = async (): Promise<Persona> => {
    const machine = await sandboxOf(target, id), { machineId, tokenId, token } = machine, own = { memberId: id, machineId, tokenId, rootKey: rootKey(), ...await uploads(target, token, 'a sandbox') };
    const signed = [machine];
    for (let index = 0; index < EXTRA; index += 1) signed.push(await sandboxOf(target, id, machineId));
    return { name: 'bound credential', kinds: ['member'], standing: 'member', bearer: bearing(tokensOf(signed)), own, spare: () => sandboxOf(target, id) };
  };
  return { bound: await sandbox(), again: await sandbox() };
}

const NOBODY: Own = { memberId: '', machineId: '', tokenId: '', rootKey: '', blobKey: '', transcriptSession: '' };
/** A Project's access key, and `others` of the same Project that share its requests. A key acts on its own notes alone, so one that writes has none. */
export async function accessKey(target: ParityTarget, key: string, others = EXTRA): Promise<Persona> {
  const keys = [key];
  for (let index = 0; index < others; index += 1) keys.push((await posted(target, `/api/projects/${target.projectId}/grants`, { label: `walk key ${index}` }, 201)).key);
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
async function ownerOf(target: ParityTarget, { machineId, machineToken, machineTokenId: tokenId, rootKey, tokens }: Deployment): Promise<Persona> {
  const session = target.ownerHeaders();
  tokens.push(...tokensOf(await signedIn(target, session, machineId)));
  return { name: 'owner', kinds: ['member', 'account'], standing: 'owner', session, spare: () => signIn(target, session), bearer: bearing(tokens), own: { memberId: MEMBER_ID, machineId, tokenId, rootKey, ...await uploads(target, machineToken, 'the owner') } };
}

/** The people of the walk: the owner, an administrator, a member of the Project, and one who will be added to another and removed. */
export async function people(target: ParityTarget, at: Deployment): Promise<{ owner: Persona; administrator: Persona; member: Persona; removed: Persona }> {
  return { owner: await ownerOf(target, at), administrator: await someone(target, 'administrator', 'admin'), member: await someone(target, 'member', 'member'), removed: await someone(target, 'removed member', 'member') };
}
