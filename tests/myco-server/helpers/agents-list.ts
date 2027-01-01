/** The list of who does Myco's work, set and judged as a Deployment holds it. */
import { HARNESS_CREDENTIALS } from '@goondocks/myco-shared/harness-providers';
import type { RelationalStore, ServerEnv } from '@myco-server-worker/core/adapters.js';
import { machineLogin, runnerList, type AgentLists, type ListEntry, type RunnerList, type TierChoices } from '@myco-server-worker/core/agents/list.js';
import { claimSettings, evaluateExecution, type OfferedHarness, type RunnerFacts } from '@myco-server-worker/core/worker-selection.js';
import { readAgentLists } from '@myco-server-worker/db/agents/lists.js';
import { entriesToSave, saveList } from '@myco-server-worker/db/agents/list-writes.js';
import { keepSlotLogin } from '@myco-server-worker/db/agents/logins.js';
import { commit } from '@myco-server-worker/db/index.js';

/** One entry to list: an agent on its machine's sign-in, or on the login stored under `slot`. */
export interface Listed { agent: string; slot?: string; models?: TierChoices; efforts?: TierChoices }

export const machineEntry = (agent: string, models: TierChoices = {}, efforts: TierChoices = {}): ListEntry =>
  ({ id: `we_${agent}`, agent, login: machineLogin(agent), models, efforts });
/** The entry a claim made straight at the store takes, from the list a new Deployment starts with. */
export const claimedEntry = (agent: string, revision = 1) =>
  ({ id: `we_own_${agent}`, login: { ...machineLogin(agent), version: '' }, kind: 'machine-sign-in' as const, revision });
const EMPTY: AgentLists = { revision: 1, chosen: true, entries: [], own: new Map(), health: [], proofs: [], saved: new Map() };
/** A chosen list as one runner follows it. */
export const listOf = (entries: readonly ListEntry[], over: Partial<AgentLists> = {}, runner = 'rn_1', now = 0): RunnerList =>
  runnerList({ ...EMPTY, entries, ...over }, runner, [], now);

/** Save the server's list, or one runner's own, in this order; the ids it took, in the same order. */
export async function setAgents(db: RelationalStore, listed: readonly Listed[], now: number, runner = ''): Promise<string[]> {
  const slots = [...new Set(listed.flatMap(({ slot }) => slot === undefined ? [] : [slot]))];
  if (slots.length > 0) await commit(db, ...slots.map(slot => keepSlotLogin(slot, HARNESS_CREDENTIALS[listed.find(entry => entry.slot === slot)!.agent]!.provider, slot, now, 'mem_machine_1')));
  const { revision } = await readAgentLists(db, now);
  const held = (await entriesToSave(db, now)).filter(entry => entry.runnerId === runner);
  const entries = listed.map(({ agent, slot, models = {}, efforts = {} }) => {
    const login = slot === undefined ? machineLogin(agent).id : `lg_${slot}`;
    return { id: held.find(entry => entry.agent === agent && entry.loginId === login)?.id ?? `we_${crypto.randomUUID()}`, agent, login, models, efforts };
  });
  await saveList(db, { revision, now, by: 'mem_machine_1', runner, entries, models: entries, required: [], leaving: [],
    machineLogins: listed.filter(({ slot }) => slot === undefined).map(({ agent }) => ({ ...machineLogin(agent), agent })) });
  return entries.map(({ id }) => id);
}

/** What a runner offering `offers` would run `task` with now. */
export async function selectionFor(env: ServerEnv, task: string, offers: readonly OfferedHarness[], facts: RunnerFacts = {}, runner = 'rn_1') {
  const lists = await readAgentLists(env.db, 0);
  return evaluateExecution(task, offers, await claimSettings(env), runnerList(lists, runner, offers, 0), async () => ({ login: true }), facts);
}
