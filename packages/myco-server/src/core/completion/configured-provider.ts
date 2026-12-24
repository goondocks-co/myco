import { openCaptureMask } from '../capture-mask.js';
import { credentialKind } from '@goondocks/myco-shared/harness-providers';
import {
  QUICK_JOBS_MODELS, QUICK_JOBS_PROVIDERS, quickJobsProvider,
  type CompletionOutputLimit, type QuickJobs, type QuickJobsAnswerer, type QuickJobsHold, type QuickJobsProviderChoice, type QuickJobsProviderKey, type QuickJobsProviderSpec,
} from '@goondocks/myco-shared/settings-contract';
import type { SecretSlotName } from '@goondocks/myco-shared/secret-slots';
import type { CaptureMask, OutboundFetch, RelationalStore, SecretWrappingKey } from '../adapters.js';
import { deploymentSecretStore } from '../secrets.js';
import { storedSettings, type StoredSetting } from '../settings.js';
import { providerApiKeyState, providerKeyVerdict } from '../provider-credentials.js';
import { providerHttp } from '../provider-http.js';
import { boundedCompletion, catalogPrice, completionInput, CompletionUnavailable, DEFAULT_COMPLETION_MODEL, type CompletionProvider, type QuickJobsCompletion, type QuickJobsHeld } from './provider.js';

export interface CompletionPlatform {
  target: 'bun' | 'cloudflare';
  bindingProvider?: (model: string, mask: CaptureMask) => CompletionProvider;
}

/** The leaves the quick-jobs route reads: the bundled provider, the model, and an address of the owner's. */
export const QUICK_JOBS_ROUTE_LEAVES = ['single_turn.provider', 'single_turn.model', 'single_turn.base_url'] as const;

/** Bundled providers are offered wherever Myco bundles one. */
const PROVIDER: readonly QuickJobsAnswerer[] = QUICK_JOBS_PROVIDERS.length === 0 ? [] : ['provider'];

/**
 * The answerers each target can use, in the order the choice lists them: only Cloudflare includes a model, and only
 * there is no model left to a runner.
 */
const QUICK_JOBS_OFFERED: Readonly<Record<CompletionPlatform['target'], readonly QuickJobsAnswerer[]>> = {
  cloudflare: ['included', ...PROVIDER, 'address'],
  bun: [...PROVIDER, 'address', 'runner'],
};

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
export function quickJobsRoute(target: CompletionPlatform['target'], stored: StoredQuickJobs): QuickJobsRoute {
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

/** The stored key quick jobs are answered with, by its slot, or null where they use none. An address of the owner's may have one. */
export async function quickJobsKeySlot(db: RelationalStore): Promise<SecretSlotName | null> {
  const stored = storedQuickJobs(await storedSettings(db, QUICK_JOBS_ROUTE_LEAVES));
  return stored.provider !== undefined ? quickJobsProvider(stored.provider)?.slot ?? null : stored.base !== undefined ? 'single-turn' : null;
}

async function storedRoute(db: RelationalStore, target: CompletionPlatform['target']): Promise<QuickJobsRoute> {
  return quickJobsRoute(target, storedQuickJobs(await storedSettings(db, QUICK_JOBS_ROUTE_LEAVES)));
}

/** The words of a key read that failed: the key store could not be read, which holds the choice like any other reason. */
const unreadableStore = (): QuickJobsProviderKey => 'unknown';

/** Why a chosen bundled provider answers nothing now, or null where its key can answer. */
async function providerHold(db: RelationalStore, key: SecretWrappingKey, provider: QuickJobsProviderSpec | null): Promise<QuickJobsHold | null> {
  if (provider === null) return { reason: 'not_offered' };
  const state = await providerApiKeyState(db, key, provider.slot).catch(unreadableStore);
  return state === 'ready' ? null : { reason: state, provider: { id: provider.id, label: provider.label } };
}

/** Who answers quick jobs now, which answerers this target offers, and whether each bundled provider's key can answer. */
export async function readQuickJobs(db: RelationalStore, key: SecretWrappingKey, target: CompletionPlatform['target']): Promise<QuickJobs> {
  const route = await storedRoute(db, target);
  const offered = QUICK_JOBS_OFFERED[target];
  const providers = await Promise.all(QUICK_JOBS_PROVIDERS.map(async (spec): Promise<QuickJobsProviderChoice> => ({
    id: spec.id, label: spec.label, family: spec.family, slot: spec.slot, defaultModel: spec.models[0]!.id, models: spec.models,
    // A key store that cannot be read costs only this word, never the answer of who answers.
    key: await providerApiKeyState(db, key, spec.slot).catch(unreadableStore),
  })));
  const chosen = route.answeredBy === 'provider' ? route.provider : null;
  const provider = route.answeredBy === 'provider' && chosen !== null
    ? { provider: { id: chosen.id, model: route.model!, defaultModel: chosen.models[0]!.id, models: chosen.models } } : {};
  const hold = route.answeredBy === 'provider' ? await providerHold(db, key, route.provider) : null;
  const included = offered.includes('included')
    ? { included: { model: route.answeredBy === 'included' ? route.model : DEFAULT_COMPLETION_MODEL, defaultModel: DEFAULT_COMPLETION_MODEL, models: QUICK_JOBS_MODELS } } : {};
  return { answeredBy: route.answeredBy, offered, ...included, ...provider, ...(hold === null ? {} : { hold }), providers };
}

/** Why quick jobs are held now, or null where they are not; Health's attention list reads it. */
export async function quickJobsHold(db: RelationalStore, key: SecretWrappingKey, target: CompletionPlatform['target']): Promise<QuickJobsHold | null> {
  const route = await storedRoute(db, target);
  return route.answeredBy === 'provider' ? providerHold(db, key, route.provider) : null;
}

/**
 * One OpenAI-shaped completion at `<base>/chat/completions`, carrying `credential` to that address and nowhere else, its
 * output limit named as the answerer takes it. `mask` covers that credential, so an answer that repeats it reads without
 * it, whatever the slot holds by then.
 */
function chatCompletions(outbound: OutboundFetch, base: string, model: string, credential: string | null,
  { outputLimit, mask }: { outputLimit?: CompletionOutputLimit; mask: CaptureMask }): CompletionProvider {
  const post = providerHttp(outbound, (response, kind) => new CompletionUnavailable(kind, response.status));
  return {
    model,
    complete: async (request) => {
      const answer = await boundedCompletion(async signal => {
        const response = await post({ url: `${base.replace(/\/$/, '')}/chat/completions`, credential, signal, body: { model, ...completionInput(request, outputLimit, mask) } });
        try { return await response.json(); } catch { throw new CompletionUnavailable('invalid_response'); }
      }, request.timeoutMs);
      return { ...answer, text: mask(answer.text) };
    },
  };
}

/**
 * The model and endpoint selected by Deployment settings, or `null` where a runner's agent answers. A bundled provider
 * receives only its own key slot, and an address only the single-turn slot. A chosen provider that cannot
 * answer — a provider Myco does not offer, or no API key it takes — is held: decided here, before any call is reserved
 * or any title claimed, so no request leaves and no runner takes its work. The stored value's kind is judged again at
 * this boundary, so a subscription token is never sent to a provider's API whatever slot holds it. The answerer
 * supplies the price; an address's is unknown.
 */
export async function configuredCompletionProvider(db: RelationalStore, key: SecretWrappingKey, outbound: OutboundFetch, platform: CompletionPlatform): Promise<QuickJobsCompletion> {
  const route = await storedRoute(db, platform.target);
  if (route.answeredBy === 'runner' || (route.answeredBy === 'included' && platform.bindingProvider === undefined)) return null;
  if (route.answeredBy === 'provider') {
    const held = await providerHold(db, key, route.provider);
    if (held !== null) return { held };
  }
  const unreadable: QuickJobsHeld = { held: { reason: 'unreadable', store: true } };
  if (route.answeredBy === 'included') {
    const mask = await openCaptureMask({ db, wrappingKey: key });
    if (mask === null) return unreadable;
    const included = platform.bindingProvider?.(route.model, mask);
    return included === undefined ? null : { ...included, price: catalogPrice(QUICK_JOBS_MODELS.find((option) => option.id === route.model)) };
  }
  const sealed = await deploymentSecretStore(db, key).snapshot(route.answeredBy === 'provider' ? route.provider!.slot : 'single-turn');
  if (sealed.kind === 'unreadable') return unreadable;
  const { mask } = sealed, credential = sealed.key?.value ?? null;
  if (route.answeredBy === 'provider') {
    const provider = route.provider!;
    const model = route.model!;
    const hold = (reason: QuickJobsProviderKey): QuickJobsHeld => ({ held: { reason: reason as Exclude<QuickJobsProviderKey, 'ready'>, provider: { id: provider.id, label: provider.label } } });
    if (credential === null) return hold('none');
    const verdict = providerKeyVerdict(provider.slot, credentialKind(credential));
    if (verdict !== 'ready') return hold(verdict);
    return { ...chatCompletions(outbound, provider.base, model, credential, { outputLimit: provider.outputLimit, mask }), price: catalogPrice(provider.models.find((option) => option.id === model)) };
  }
  return chatCompletions(outbound, route.base, route.model, credential, { mask });
}
