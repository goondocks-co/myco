/**
 * Which decisions Myco makes. Each has its own switch, and until an admin moves one it is on exactly where a decision
 * key is stored: a server that only includes a model would spend an allowance its searches and titles share, unasked.
 */
import { decisionProvider, type DecisionProvider, type DecisionUse } from '@goondocks/myco-shared/vocabulary';
import type { ServerEnv } from '../adapters.js';
import { deploymentSecretStore } from '../secrets.js';
import { storedSettings } from '../settings.js';
import { DECISION_KEY } from './provider.js';

/** The switch of each decision a person can turn on or off. */
export const DECISION_SWITCHES = { search_order: 'decisions.search_order', same_lesson: 'decisions.same_lesson' } as const satisfies Partial<Record<DecisionUse, string>>;
export type SwitchedDecision = keyof typeof DECISION_SWITCHES;

const isSwitched = (use: DecisionUse): use is SwitchedDecision => use in DECISION_SWITCHES;

/** Whether each decision is made now. */
export async function decisionSwitches(env: Pick<ServerEnv, 'db' | 'wrappingKey'>): Promise<Record<SwitchedDecision, boolean>> {
  const [stored, key] = await Promise.all([storedSettings(env.db, Object.values(DECISION_SWITCHES)), deploymentSecretStore(env.db, env.wrappingKey).describe(DECISION_KEY.slot)]);
  const on = (use: SwitchedDecision): boolean => {
    const setting = stored.get(DECISION_SWITCHES[use]);
    return setting === undefined || setting.violation !== null ? key.configured : setting.value === true;
  };
  return { search_order: on('search_order'), same_lesson: on('same_lesson') };
}

/** The provider an admin asked to be tried first. */
export const FIRST_DECISION_MODEL = 'decisions.first_model';

/** Every provider in the order it is tried: the one put first, then the rest as shipped. */
export async function decisionOrder(env: Pick<ServerEnv, 'db'>): Promise<DecisionProvider[]> {
  const first = (await storedSettings(env.db, [FIRST_DECISION_MODEL])).get(FIRST_DECISION_MODEL);
  return [...decisionProvider.values].sort((a, b) => first === undefined || first.violation !== null ? 0 : Number(b === first.value) - Number(a === first.value));
}

/** Whether this decision is made now; a question without a switch is always asked. */
export const decisionIsOn = async (env: Pick<ServerEnv, 'db' | 'wrappingKey'>, use: DecisionUse): Promise<boolean> => !isSwitched(use) || (await decisionSwitches(env))[use];
