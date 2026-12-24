/**
 * The one ordered list of who does Myco's work, as the server judges by it: which entries a runner follows, and what
 * each entry's login and proofs say there. Pure: it holds no credential and reads no store.
 */
import { HARNESS_CREDENTIALS } from '@goondocks/myco-shared/harness-providers';
import type { LoginFailure } from '@goondocks/myco-shared/run-diagnostic';
import type { LoginKind, LoginPays } from '@goondocks/myco-shared/agents-list';
import { loginHoldFailure } from '@goondocks/myco-shared/run-holds';
import type { ReasoningTier } from '@goondocks/myco-shared/execution-profile';
import { offersAgentInstalled, retiredRunnerHarness, type RunnerSignInSource } from '@goondocks/myco-shared/runner-fleet';

export type TierChoices = Partial<Record<ReasoningTier, string | null>>;

/** A login as the list reads it. `kind` is null for a sealed value whose kind only opening it tells. */
export interface ListLogin {
  id: string; provider: string; kind: LoginKind | null; name: string;
  /** The agent a sign-in belongs to; null for a sealed value. */
  agent: string | null;
  /** The name a sealed value was sealed under; null for a sign-in. */
  sealedName: string | null;
  /** The sealed value's own version, `''` for a sign-in, null where a sealed value is missing. */
  version: string | null;
  endsAt: number | null;
}

export interface ListEntry { id: string; agent: string; login: ListLogin; models: TierChoices; efforts: TierChoices }

/** Why a login stands down on a runner; `runnerId` is empty for a sealed value, whose failure covers every runner. */
export interface LoginHealth { loginId: string; runnerId: string; version: string; failure: LoginFailure; since: number; retryAt: number; probing: boolean }

/** What a real run or a test last showed for one login, agent, model and effort on one runner. */
export interface EntryProof { runnerId: string; loginId: string; agent: string; model: string; effort: string; version: string; agentVersion: string; worked: boolean; at: number }

/** Everything the lists hold, as one read found it. */
export interface AgentLists {
  revision: number;
  /** Whether a person has chosen the server's list; until then each runner also uses the agents it offers. */
  chosen: boolean;
  entries: readonly ListEntry[];
  own: ReadonlyMap<string, readonly ListEntry[]>;
  health: readonly LoginHealth[];
  proofs: readonly EntryProof[];
  /** Saved models and efforts by agent, for an agent that is not on a list yet. */
  saved: ReadonlyMap<string, Pick<ListEntry, 'models' | 'efforts'>>;
}

/** An entry a job already tried, why it failed, and which value of its login failed. */
export interface TriedEntry { entry: string; at: number; reason: string; version: string }

/** One runner's list, as its jobs are judged by it. */
export interface RunnerList {
  runnerId: string;
  revision: number;
  /** Whether a person chose these entries, for this runner or for the server. */
  chosen: boolean;
  entries: readonly ListEntry[];
  health: readonly LoginHealth[];
  proofs: readonly EntryProof[];
  now: number;
  /** Whether a login that stands down may take one job once its recheck is due: a claim's rule, never a reader's. */
  rechecks: boolean;
}

export const machineLoginId = (agent: string): string => `lg_own_${agent}`;
const unchosenEntryId = (agent: string): string => `we_own_${agent}`;
/** Whether an id is that of an agent a list nobody has chosen runs on its machine's sign-in. */
export const isUnchosenEntry = (id: string, agent: string): boolean => id === unchosenEntryId(agent);

/** The person's own sign-in for `agent` on whichever machine a runner is on. */
export const machineLogin = (agent: string): ListLogin => ({
  id: machineLoginId(agent), provider: HARNESS_CREDENTIALS[agent]?.provider ?? agent, kind: 'machine-sign-in', name: 'Sign-in on the machine',
  agent, sealedName: null, version: '', endsAt: null,
});

/** Agents a runner offers that a list nobody has chosen does not name, each on its machine's sign-in, in the runner's order. */
function unchosenEntries(lists: AgentLists, offers: readonly { id: string; installed?: boolean }[]): ListEntry[] {
  if (lists.chosen) return [];
  const named = new Set(lists.entries.map(entry => entry.agent));
  return offers.filter(offer => offersAgentInstalled(offer, offer.id) && !retiredRunnerHarness(offer.id) && Object.hasOwn(HARNESS_CREDENTIALS, offer.id) && !named.has(offer.id))
    .map(({ id }) => ({ id: unchosenEntryId(id), agent: id, login: machineLogin(id), models: lists.saved.get(id)?.models ?? {}, efforts: lists.saved.get(id)?.efforts ?? {} }));
}

/** The entries one runner follows: its own list, or the server's. */
export const entriesFor = (lists: AgentLists, runnerId: string, offers: readonly { id: string; installed?: boolean }[]): readonly ListEntry[] =>
  lists.own.get(runnerId) ?? [...lists.entries, ...unchosenEntries(lists, offers)];

export function runnerList(lists: AgentLists, runnerId: string, offers: readonly { id: string; installed?: boolean }[], now: number, rechecks = false): RunnerList {
  return { runnerId, revision: lists.revision, chosen: lists.chosen || lists.own.has(runnerId), entries: entriesFor(lists, runnerId, offers), now, rechecks,
    health: lists.health.filter(row => row.runnerId === '' || row.runnerId === runnerId), proofs: lists.proofs.filter(row => row.runnerId === runnerId) };
}

export const isSealed = (login: Pick<ListLogin, 'sealedName'>): boolean => login.sealedName !== null;
export const signInSource = (login: Pick<ListLogin, 'sealedName'>): RunnerSignInSource => isSealed(login) ? 'stored' : 'own';

/** Where a login's failure is kept: once for a sealed value, by runner for a sign-in. */
export const healthRunner = (login: Pick<ListLogin, 'sealedName'>, runnerId: string): string => isSealed(login) ? '' : runnerId;

/** Why the login stands down on this runner now, or null where it does not. A replaced value starts clean. */
export function standingDown(list: Pick<RunnerList, 'runnerId' | 'health'>, login: ListLogin): LoginHealth | null {
  return list.health.find(row => row.loginId === login.id && row.runnerId === healthRunner(login, list.runnerId) && row.version === login.version) ?? null;
}

export const recheckDue = (health: LoginHealth, now: number): boolean => health.retryAt <= now && !health.probing;

/** Who pays, as far as it is known: Myco's own sign-in on a runner is made with a plan, and a machine's may be a plan or a metered account. */
export const loginPays = (kind: LoginKind | null): LoginPays => kind === 'token' || kind === 'runner-sign-in' ? 'plan' : kind === 'api-key' ? 'use' : 'unknown';

/** Agents whose own sign-in a person can approve elsewhere, so a runner can hold one. */
const RUNNER_SIGN_IN_AGENTS: readonly string[] = ['codex'];

/** Whether an agent can be handed a login at all: its own sign-in, or a sealed value of its provider that it reads from its environment. */
export function loginFitsAgent(agent: string, login: Pick<ListLogin, 'provider' | 'agent' | 'sealedName' | 'kind'>): boolean {
  const declared = HARNESS_CREDENTIALS[agent];
  if (declared === undefined) return false;
  if (login.kind === 'runner-sign-in') return login.agent === agent && RUNNER_SIGN_IN_AGENTS.includes(agent);
  if (!isSealed(login)) return login.agent === agent;
  if (declared.slot === null || declared.variables.length === 0 || login.provider !== declared.provider) return false;
  return login.kind === null || (declared.accepts ?? ['api-key']).includes(login.kind === 'token' ? 'subscription' : 'api-key');
}

const known = (version: string | undefined): string => version ?? '';

/** What is proven of a login with one model and effort on a runner, for the agent version it has now. */
export function proofOf(list: Pick<RunnerList, 'proofs'>, entry: Pick<ListEntry, 'agent' | 'login'>, model: string, effort: string | null, agentVersion: string | undefined): EntryProof | null {
  return list.proofs.find(proof => proof.loginId === entry.login.id && proof.agent === entry.agent && proof.model === model && proof.effort === known(effort ?? undefined)
    && proof.version === entry.login.version && proof.agentVersion === known(agentVersion)) ?? null;
}

/** When a login last worked on this runner with any model, or null. */
export const lastWorked = (list: Pick<RunnerList, 'proofs'>, entry: Pick<ListEntry, 'agent' | 'login'>): number | null =>
  list.proofs.reduce<number | null>((latest, proof) => proof.worked && proof.loginId === entry.login.id && proof.agent === entry.agent && proof.version === entry.login.version
    ? Math.max(latest ?? 0, proof.at) : latest, null);

/** The failure that keeps a job from an entry it already tried: gone once its login no longer stands down here, or was replaced. */
export function stillTried(tried: readonly TriedEntry[], list: Pick<RunnerList, 'runnerId' | 'health'>, entry: ListEntry): TriedEntry | null {
  // A refused model is proven refused beside the login, and another model may be chosen meanwhile.
  const last = tried.filter(row => row.entry === entry.id && loginHoldFailure(row.reason) !== null).at(-1);
  return last === undefined || last.version !== entry.login.version || standingDown(list, entry.login) === null ? null : last;
}
