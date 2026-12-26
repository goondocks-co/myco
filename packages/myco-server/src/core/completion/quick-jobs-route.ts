/** Who answers quick jobs, decided from settings alone: this module opens no secret, so any read may ask it. */
import { QUICK_JOBS_MODELS, quickJobsProvider, type QuickJobsProviderSpec } from '@goondocks/myco-shared/settings-contract';
import type { RelationalStore } from '../adapters.js';
import { storedSettings, type StoredSetting } from '../settings.js';
import { DEFAULT_COMPLETION_MODEL } from './provider.js';

/** Where the server runs, which decides whether a model is included. */
export type CompletionTarget = 'bun' | 'cloudflare';

/** The leaves the quick-jobs route reads: the bundled provider, the model, and an address of the owner's. */
export const QUICK_JOBS_ROUTE_LEAVES = ['single_turn.provider', 'single_turn.model', 'single_turn.base_url'] as const;

export type QuickJobsRoute =
  | { answeredBy: 'runner' }
  | { answeredBy: 'included'; model: string }
  /** A stored provider: one Myco offers, with its model, or `null` where the stored one is not, a held choice. */
  | { answeredBy: 'provider'; provider: QuickJobsProviderSpec | null; model: string | null }
  | { answeredBy: 'address'; model: string; base: string };

/** The stored quick-jobs leaves as the route reads them; `provider` is present whenever a provider row is stored. */
export interface StoredQuickJobs { provider?: unknown; model?: string; base?: string }

/** The included answerer uses a stored model only when it is one Myco lists; any other stored name leaves the default. */
const includedModel = (model: string | undefined): string => QUICK_JOBS_MODELS.find((option) => option.id === model)?.id ?? DEFAULT_COMPLETION_MODEL;

/** A bundled provider uses a stored model only when its catalogue lists it; any other stored name leaves its default. */
const providerModel = (provider: QuickJobsProviderSpec, model: string | undefined): string =>
  provider.models.find((option) => option.id === model)?.id ?? provider.models[0]!.id;

/**
 * Who answers quick jobs on `target` given the stored provider, model and address. A stored provider row always
 * decides, whatever an address beside it says: one Myco offers answers at its own fixed address, and any other value
 * is a held choice, never a reason to use the address. Otherwise an address needs both it and a model, the included
 * model never takes a model name meant for an address, and a runner takes what no model answers.
 */
export function quickJobsRoute(target: CompletionTarget, stored: StoredQuickJobs): QuickJobsRoute {
  if (stored.provider !== undefined) {
    const provider = quickJobsProvider(stored.provider);
    return { answeredBy: 'provider', provider, model: provider === null ? null : providerModel(provider, stored.model) };
  }
  if (stored.base !== undefined && stored.model !== undefined) return { answeredBy: 'address', model: stored.model, base: stored.base };
  return target === 'cloudflare' && stored.base === undefined ? { answeredBy: 'included', model: includedModel(stored.model) } : { answeredBy: 'runner' };
}

/**
 * The quick-jobs leaves as stored: the provider row whenever one is stored, whatever it holds, and the model and
 * address only where their stored values apply.
 */
export function storedQuickJobs(settings: ReadonlyMap<string, StoredSetting>): StoredQuickJobs {
  const value = (leaf: string): string | undefined => {
    const row = settings.get(leaf);
    return row?.violation === null && typeof row.value === 'string' ? row.value : undefined;
  };
  const provider = settings.get('single_turn.provider');
  return {
    ...(provider === undefined ? {} : { provider: provider.value ?? null }),
    ...(value('single_turn.model') === undefined ? {} : { model: value('single_turn.model') }),
    ...(value('single_turn.base_url') === undefined ? {} : { base: value('single_turn.base_url') }),
  };
}

/** Who answers quick jobs on `target` now. */
export async function storedRoute(db: RelationalStore, target: CompletionTarget): Promise<QuickJobsRoute> {
  return quickJobsRoute(target, storedQuickJobs(await storedSettings(db, QUICK_JOBS_ROUTE_LEAVES)));
}

/** Whether titles and summaries are written by an agent on a runner, no model of this server's answering them. */
export async function titlesNeedAgent(db: RelationalStore, target: CompletionTarget): Promise<boolean> {
  return (await storedRoute(db, target)).answeredBy === 'runner';
}
