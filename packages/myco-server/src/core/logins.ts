/** Logins as an administrator reads them: named, by kind, with who pays and what uses them, and never their value. */
import { AGENTS_PLACE } from '@goondocks/myco-shared/run-holds';
import type { Login, LoginKind } from '@goondocks/myco-shared/agents-list';
import { QUICK_JOBS_PROVIDERS } from '@goondocks/myco-shared/settings-contract';
import { isSecretSlotName } from '@goondocks/myco-shared/secret-slots';
import type { LoginRecord } from '../db/agents/logins.js';
import type { ServerEnv } from './adapters.js';
import { isSealed, loginPays, type AgentLists, type ListLogin } from './agent-list.js';
import { DECISION_KEY } from './decision/provider.js';
import { deploymentSecretStore, type SecretDescription } from './secrets.js';
import { settingTexts } from './settings.js';

/** What each stored key is used for beside agent work now, by the slot it is stored under, in a reader's words. */
export async function otherUses(db: ServerEnv['db']): Promise<ReadonlyMap<string, string[]>> {
  const settings = await settingTexts(db, ['single_turn.provider', 'single_turn.base_url', 'embedding.provider']);
  const chosen = (leaf: string): unknown => { try { return JSON.parse(settings.get(leaf) ?? 'null'); } catch { return null; } };
  const uses = new Map<string, string[]>([[DECISION_KEY.slot, ['Decision models']]]);
  const add = (slot: string, use: string) => uses.set(slot, [...(uses.get(slot) ?? []), use]);
  const quick = QUICK_JOBS_PROVIDERS.find(provider => provider.id === chosen('single_turn.provider'));
  if (quick !== undefined) add(quick.slot, 'Quick jobs');
  else if (chosen('single_turn.base_url') !== null) add('single-turn', 'Quick jobs');
  const search = chosen('embedding.provider');
  if (typeof search === 'string' && isSecretSlotName(search)) add(search, 'Search by meaning');
  return uses;
}

type Described = Pick<SecretDescription, 'configured' | 'readable' | 'maskedValue' | 'kind'>;
const kindOf = (login: ListLogin, sealed: Described | null): LoginKind =>
  login.kind ?? (sealed?.kind === 'subscription' ? 'token' : 'api-key');

/** Reads each sealed value's description at most once in one request. */
export function sealedDescriptions(env: Pick<ServerEnv, 'db' | 'wrappingKey'>): (login: ListLogin) => Promise<Described | null> {
  const store = deploymentSecretStore(env.db, env.wrappingKey);
  const read = new Map<string, Promise<Described>>();
  return async ({ sealedName }) => {
    if (sealedName === null) return null;
    const pending = read.get(sealedName) ?? store.describe(sealedName);
    read.set(sealedName, pending);
    return pending;
  };
}

/** What a login is and who pays, opening a value nobody has named the kind of. */
export async function knownKind(login: ListLogin, describe: ReturnType<typeof sealedDescriptions>): Promise<LoginKind> {
  return login.kind ?? kindOf(login, await describe(login));
}

/** Every login a list names, and every other stored one, as `GET /api/agents` answers it. */
export async function readableLogins(env: ServerEnv, lists: AgentLists, shown: readonly { id: string; login: ListLogin }[], records: readonly LoginRecord[]): Promise<Login[]> {
  const describe = sealedDescriptions(env);
  const uses = await otherUses(env.db);
  const logins = new Map<string, ListLogin>(shown.map(entry => [entry.login.id, entry.login]));
  for (const record of records) if (record.draftUntil === null && record.removedAt === null && isSealed(record) && record.version !== null && !logins.has(record.id)) logins.set(record.id, record);
  return Promise.all([...logins.values()].map(async (login): Promise<Login> => {
    const sealed = await describe(login);
    const kind = kindOf(login, sealed);
    return { id: login.id, provider: login.provider, kind, name: login.name, pays: loginPays(kind), masked: sealed?.maskedValue ?? null,
      readable: sealed === null || (sealed.configured && sealed.readable), endsAt: login.endsAt,
      lastWorkedAt: lists.proofs.filter(proof => proof.worked && proof.loginId === login.id && proof.version === login.version).reduce<number | null>((last, proof) => Math.max(last ?? 0, proof.at), null),
      usedBy: { entries: shown.filter(entry => entry.login.id === login.id).map(entry => entry.id), other: login.sealedName === null ? [] : uses.get(login.sealedName) ?? [] } };
  }));
}

/** Why a key that does agent work is not changed where other keys are. */
export const ON_THE_LIST = `This key does agent work. Change or remove it under ${AGENTS_PLACE}, where a new one is tested first.`;
