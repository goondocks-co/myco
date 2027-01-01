/** Saving the list of who does Myco's work: judged whole against what stands, then written as one change. */
import { AGENT_WORK_TASKS } from '@goondocks/myco-shared/agent-work';
import type { SaveAgents, SaveRefusal } from '@goondocks/myco-shared/agents-list';
import { effortRefusal, harnessName, isReasoningTier, modelRefusal, REASONING_TIERS } from '@goondocks/myco-shared/execution-profile';
import { HARNESS_CREDENTIALS } from '@goondocks/myco-shared/harness-providers';
import { AGENTS_LIST_CONFLICT, entriesToSave, saveList, type EntryRecord, type StoredEntry } from '../../db/agents/list-writes.js';
import { readAgentLists } from '../../db/agents/lists.js';
import { readLogins, type LoginRecord } from '../../db/agents/logins.js';
import { readTest } from '../../db/agents/tests.js';
import { refused } from '../../db/index.js';
import type { ServerEnv } from '../adapters.js';
import { isSealed, isUnchosenEntry, loginFitsAgent, loginPays, machineLogin, type ListLogin, type TierChoices } from './list.js';
import { knownKind, otherUses, sealedDescriptions } from './logins.js';
import { readWorkerFleet } from '../worker-contacts.js';
import { cannotDo } from '../worker-selection.js';

/** How many entries one list holds. */
export const MAX_ENTRIES = 32;

export interface SaveRefused { refused: SaveRefusal | 'malformed' | 'unknown_runner'; detail: string; logins?: { id: string; name: string; runners: string[] }[] }
const refuse = (code: SaveRefused['refused'], detail: string): SaveRefused => ({ refused: code, detail });

/** Models or efforts as asked for one agent, or why they can't be kept. */
function tierChoices(agent: string, value: unknown, judge: (agent: string, value: unknown) => string | null): TierChoices | string {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'expected a choice for each size of work';
  const chosen: TierChoices = {};
  for (const [tier, choice] of Object.entries(value)) {
    if (!isReasoningTier(tier)) return `unknown size of work ${tier.slice(0, 32)}`;
    if (choice === null) continue;
    const refusal = judge(agent, choice);
    if (refusal !== null) return refusal;
    chosen[tier] = choice as string;
  }
  return Object.fromEntries(REASONING_TIERS.map(tier => [tier, chosen[tier] ?? null]));
}

interface Reach { runner: string; name: string; task: string; login: ListLogin }
/** Each kind of work each runner could take on each login of its list. */
function reachOf(runners: readonly { id: string; name: string }[], listOf: (runner: string) => readonly { agent: string; login: ListLogin }[]): Reach[] {
  return runners.flatMap(({ id, name }) => listOf(id).flatMap(({ agent, login }) => {
    const never = cannotDo(agent);
    return AGENT_WORK_TASKS.filter(task => !never.includes(task)).map(task => ({ runner: id, name, task, login }));
  }));
}
const reached = ({ runner, task, login }: Reach): string => JSON.stringify([runner, task, login.id]);

/**
 * Save the server's list, or one runner's own. An entry left out goes, and its login with it once nothing uses it; both
 * come back when the entry is named again in time. A login that costs by use, which work could not reach before, is
 * saved only once the person has been told.
 */
export async function saveAgents(env: ServerEnv, save: SaveAgents, by: string, now: number): Promise<{ revision: number } | SaveRefused> {
  const runner = save.runnerId ?? '';
  const [lists, records, logins, fleet] = await Promise.all([readAgentLists(env.db, now), entriesToSave(env.db, now), readLogins(env.db), readWorkerFleet(env.db, { kind: 'unrestricted' }, now)]);
  if (save.revision !== lists.revision) return conflict();
  const runners = fleet.flatMap(row => row.runner === null || row.runner.state === 'removed' ? [] : [{ id: row.runner.id, name: row.runner.name }]);
  if (runner !== '' && !runners.some(({ id }) => id === runner)) return refuse('unknown_runner', 'That runner is not registered here');
  if (save.entries === null && runner === '') return refuse('malformed', 'The server’s list can’t be null; send an empty list for no agent work');
  if ((save.entries?.length ?? 0) > MAX_ENTRIES) return refuse('malformed', `A list holds at most ${MAX_ENTRIES} entries`);

  const byId = new Map(logins.map(login => [login.id, login]));
  const live = new Map([...lists.entries, ...[...lists.own.values()].flat()].map(entry => [entry.login.id, entry.login]));
  const loginOf = (id: string, agent: string): ListLogin | undefined => byId.get(id) ?? live.get(id) ?? (id === machineLogin(agent).id ? machineLogin(agent) : undefined);
  const describe = sealedDescriptions(env);
  const entries: StoredEntry[] = [], models: StoredEntry[] = [], required = new Map<string, string | null>();
  const machines = new Map<string, ListLogin>();
  for (const asked of save.entries ?? []) {
    const { agent } = asked;
    if (!Object.hasOwn(HARNESS_CREDENTIALS, agent)) return refuse('malformed', 'Unknown agent');
    const held = asked.id === undefined ? undefined : records.find(record => record.id === asked.id);
    const found = await loginAsked(env, asked, held, now, byId);
    if ('refused' in found) return found;
    const login = loginOf(found.login, agent);
    if (login === undefined) return refuse('test_expired', 'That login is no longer here. Test it again');
    if ((held !== undefined && held.agent !== agent) || !loginFitsAgent(agent, { ...login, kind: login.version === null ? null : await knownKind(login, describe) })) return refuse('login_not_for_agent', `${harnessName(agent)} can’t use that login`);
    const stored = byId.get(login.id);
    if (stored === undefined && login.kind === 'machine-sign-in') machines.set(login.id, login);
    else if (stored !== undefined) required.set(login.id, isSealed(stored) ? stored.version : null);
    const kept = held ?? null, saved = lists.saved.get(agent);
    const chosen = asked.models === undefined ? kept === null ? saved?.models ?? {} : JSON.parse(kept.models) as TierChoices : tierChoices(agent, asked.models, modelRefusal);
    const efforts = asked.efforts === undefined ? kept === null ? saved?.efforts ?? {} : JSON.parse(kept.efforts) as TierChoices : tierChoices(agent, asked.efforts, effortRefusal);
    if (typeof chosen === 'string' || typeof efforts === 'string') return refuse('malformed', [chosen, efforts].find(value => typeof value === 'string') as string);
    // The id stands for one agent on one login of one list, so an undo names exactly what it brings back.
    const keeps = asked.id !== undefined && (held === undefined ? runner === '' : held.runnerId === runner && held.loginId === login.id);
    const entry: StoredEntry = { id: keeps ? asked.id! : `we_${crypto.randomUUID()}`, agent, login: login.id, models: chosen, efforts };
    if (entries.some(other => other.id === entry.id)) return refuse('malformed', 'The same entry is on the list twice');
    entries.push(entry);
    if (asked.models !== undefined || asked.efforts !== undefined) models.push(entry);
  }

  const own = new Map([...lists.own.keys()].map(id => [id, records.filter(record => record.runnerId === id)]));
  const entryLogins = (rows: readonly { agent: string; loginId: string }[]) => rows.flatMap(({ agent, loginId }) => { const login = loginOf(loginId, agent); return login === undefined ? [] : [{ agent, login }]; });
  const before = (id: string) => entryLogins(own.get(id) ?? records.filter(record => record.runnerId === ''));
  const after = (id: string) => {
    const saved = entries.map(({ agent, login }) => ({ agent, loginId: login }));
    if (id === runner && save.entries !== null) return entryLogins(saved);
    return own.has(id) && id !== runner ? before(id) : entryLogins(runner === '' ? saved : records.filter(record => record.runnerId === '' && record.removedAt === null));
  };
  const asked = await billedFirst(reachOf(runners.length === 0 ? [{ id: '', name: 'any runner' }] : runners, before), reachOf(runners.length === 0 ? [{ id: '', name: 'any runner' }] : runners, after), new Set(save.acceptBilled), describe);
  if (asked !== null) return asked;

  const uses = await otherUses(env.db);
  const leaving = records.filter(record => record.runnerId === runner && record.removedAt === null).map(record => byId.get(record.loginId)).filter((login): login is LoginRecord => login !== undefined && !uses.has(login.sealedName ?? ''));
  try {
    await saveList(env.db, { revision: save.revision, now, by, runner, entries: save.entries === null ? null : entries, models,
      machineLogins: [...machines.values()].map(({ id, provider, name, agent }) => ({ id, provider, name, agent: agent! })), required: [...required].map(([id, value]) => ({ id, value })), leaving: leaving.map(login => login.id) });
  } catch (error) {
    if (refused(error, AGENTS_LIST_CONFLICT)) return conflict();
    throw error;
  }
  return { revision: save.revision + 1 };
}

const conflict = (): SaveRefused => refuse('conflict', 'The list changed since it was read. Read GET /api/agents again, then make the change on it');

/** The login an entry names: the one its test proved, or the one it already has. */
async function loginAsked(env: ServerEnv, asked: { id?: string; testId?: string; agent: string }, held: EntryRecord | undefined, now: number, logins: ReadonlyMap<string, LoginRecord>): Promise<{ login: string } | SaveRefused> {
  if (asked.testId !== undefined) {
    const test = await readTest(env.db, asked.testId);
    if (test === null) return refuse('test_expired', 'That test is no longer here. Test the login again');
    if (test.agent !== asked.agent) return refuse('login_not_for_agent', 'That login was tested with another agent');
    if (test.state !== 'worked') return refuse('test_not_passed', 'That login has not passed its test. Test it again');
    const draft = logins.get(test.loginId);
    if (draft === undefined || (draft.draftUntil !== null && draft.draftUntil <= now)) return refuse('test_expired', 'That login was not saved in time and is gone. Test it again');
    return draft.version === test.version ? { login: test.loginId } : refuse('test_expired', 'That login has another value since its test. Test it again');
  }
  if (held !== undefined) return { login: held.loginId };
  if (asked.id !== undefined && isUnchosenEntry(asked.id, asked.agent)) return { login: machineLogin(asked.agent).id };
  return asked.id === undefined ? refuse('test_not_passed', 'A new entry names the test its login passed') : refuse('test_expired', 'That entry is gone for good. Test its login again');
}

/** The refusal that asks about logins billed for use which work could not reach before, or null where there is nothing to ask. */
async function billedFirst(before: readonly Reach[], after: readonly Reach[], accepted: ReadonlySet<string>, describe: ReturnType<typeof sealedDescriptions>): Promise<SaveRefused | null> {
  const already = new Set(before.map(reached));
  const asking = new Map<string, { id: string; name: string; runners: Set<string> }>();
  for (const reach of after) {
    if (already.has(reached(reach)) || accepted.has(reach.login.id) || reach.login.version === null || loginPays(await knownKind(reach.login, describe)) !== 'use') continue;
    const known = asking.get(reach.login.id) ?? { id: reach.login.id, name: reach.login.name, runners: new Set<string>() };
    known.runners.add(reach.name);
    asking.set(reach.login.id, known);
  }
  if (asking.size === 0) return null;
  const logins = [...asking.values()].map(({ runners, ...login }) => ({ ...login, runners: [...runners] }));
  return { ...refuse('billed_login_not_accepted', `${logins.map(({ name, runners }) => `${name} is billed for use, and work on ${runners.join(' and ')} could not reach it before`).join('. ')}. Name its id in acceptBilled to save`), logins };
}
