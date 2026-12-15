/**
 * The serializable half of the settings contract: the targets a Deployment runs on, the effective answer the
 * settings surface gives for every leaf, and the embedding providers and models each target offers.
 *
 * The server resolves every value; the dashboard renders what the server answers and reads this module only for
 * the words and shapes, never to compute a default of its own.
 */

import type { ProviderSlotName } from './provider-slots.js';

/** Where a Deployment runs: a Cloudflare Worker, or the self-hosted Bun server. */
export const DEPLOYMENT_TARGETS = ['cloudflare', 'bun'] as const;
export type DeploymentTarget = typeof DEPLOYMENT_TARGETS[number];

export const TARGET_LABELS: Readonly<Record<DeploymentTarget, string>> = { cloudflare: 'Cloudflare', bun: 'Self-hosted' };

/**
 * Where a leaf stands on this Deployment. `active`: the effective value is in use. `inactive`: it is valid but
 * something else keeps it from acting (a prerequisite, a higher-precedence override). `not-applicable`: this target
 * does not offer it, and a stored value is ignored. `invalid`: the stored value breaks the leaf's rule and is ignored.
 * `unknown`: the server cannot tell.
 */
export type SettingState = 'active' | 'inactive' | 'not-applicable' | 'invalid' | 'unknown';

/**
 * Where the effective value comes from: the stored value, the leaf's default, a per-task override, the platform the
 * Deployment runs on, a derived constant, nothing at all (`unset`), or nowhere usable because the stored value is
 * invalid.
 */
export type SettingSource = 'configured' | 'default' | 'task-override' | 'platform' | 'derived' | 'unset' | 'invalid' | 'member-cache';

/** The effective answer for one leaf, as the consumer that acts on it resolves it. */
export interface EffectiveSetting {
  /** What is stored, or null when nothing is. */
  stored: unknown;
  /** What the consumer acts on, or null when nothing is in effect. */
  effective: unknown;
  source: SettingSource;
  state: SettingState;
  /** Why the leaf is not active, or what the effective value means, in the reader's words. */
  reason: string | null;
  /** The targets this leaf applies to. */
  appliesTo: readonly DeploymentTarget[];
  /** Changes whenever the stored value is written or reset. */
  revision: string;
  /** Whether the whole stored value applies; null when no value is stored. */
  storedApplies?: boolean | null;
}

/**
 * Who answers quick jobs (session titles and summaries): the platform's included model, a provider Myco bundles
 * (`QUICK_JOBS_PROVIDERS`), an address of the owner's, or an agent on a runner.
 */
export type QuickJobsAnswerer = 'included' | 'provider' | 'address' | 'runner';

/** Who answers quick jobs under the stored settings, and the answerers this server's target can use. */
export interface QuickJobs {
  answeredBy: QuickJobsAnswerer;
  offered: readonly QuickJobsAnswerer[];
  /** The included model and the models it may be, where this target offers the included answerer. */
  included?: QuickJobsIncluded;
  /**
   * The bundled provider chosen, its model and the models it may be, where `answeredBy` is `provider` and the stored
   * provider is one Myco offers.
   */
  provider?: QuickJobsProviderAnswer;
  /** Why the chosen provider answers nothing now, where `answeredBy` is `provider` and it cannot answer. */
  hold?: QuickJobsHold;
  /** Every bundled provider this target offers, in catalogue order, with whether its key can answer. */
  providers: readonly QuickJobsProviderChoice[];
}

/**
 * A chosen bundled provider that cannot answer, and why. A held choice does nothing: no call leaves, no other answerer
 * takes its work, and the work stays due until the key can answer or an admin chooses again. `not_offered`: the stored
 * provider is not one Myco offers. An unreadable store holds every provider until its keys can be opened.
 */
export type QuickJobsHold =
  | { reason: 'not_offered' }
  | { reason: 'unreadable'; store: true }
  | { reason: Exclude<QuickJobsProviderKey, 'ready'>; provider: { id: string; label: string } };

/**
 * What one choice of who answers quick jobs stores, in one guarded write of every quick-jobs leaf: a bundled provider
 * by id; an address of the owner's with its model; or `null`, this server's own answerer. Each removes what the others
 * store, so a provider and an address are never stored together.
 */
export type QuickJobsChoiceBody = { provider: string } | { address: { base_url: string; model: string } } | { provider: null };

/** The bundled provider that answers quick jobs, in the shape the included answerer's model takes. */
export interface QuickJobsProviderAnswer extends QuickJobsIncluded {
  id: string;
}

/**
 * Whether a bundled provider's key slot can answer quick jobs, judged by the stored value's kind whatever the slot:
 * `ready` holds an API key; `none` holds nothing; a subscription token, which no provider's API takes, is
 * `subscription` where the slot's agents take one and `not_api_key` where they do not; `unreadable` holds a key this
 * server can no longer open; and `unknown` means the key store could not be read.
 */
export type QuickJobsProviderKey = 'ready' | 'none' | 'subscription' | 'not_api_key' | 'unreadable' | 'unknown';

/** One bundled provider as the quick-jobs choice offers it. */
export interface QuickJobsProviderChoice {
  id: string;
  label: string;
  /** What answers, as the choice's help names it after the provider: "Anthropic’s Claude", "OpenAI’s model". */
  family: string;
  /** The Provider keys slot its key is read from. */
  slot: ProviderSlotName;
  defaultModel: string;
  models: readonly QuickJobsModelOption[];
  key: QuickJobsProviderKey;
}

/** The included answerer's model: the one it answers with, the default, and every model an admin may choose. */
export interface QuickJobsIncluded {
  model: string;
  defaultModel: string;
  models: readonly QuickJobsModelOption[];
}

/** One model the included answerer may use, with what Cloudflare charges for it. */
export interface QuickJobsModelOption {
  id: string;
  /** US dollars per million input tokens. */
  usdPerMillionInput: number;
  /** US dollars per million output tokens. */
  usdPerMillionOutput: number;
}

/**
 * The Workers AI models the included answerer may use, the default first. Each answered the production titling request
 * with schema-valid JSON in at least nine of ten measured calls (2026-11-30); prices follow `QUICK_JOBS_CATALOGUE_SOURCE`.
 * Llama 3.3 70B fast leads: every measured call valid and between 2.6 s and 5.1 s across three sittings, the steadiest
 * by far. Mistral Small led first and was withdrawn the same day: on a live Deployment it timed out at the direct title
 * budget in five of six runs, and probes took 7 s to 28 s for about 100 tokens. The gpt-oss models write richer titles
 * and run slower; gpt-oss-20b was the default before and ran past the budget in measured calls.
 */
export const QUICK_JOBS_MODELS: readonly QuickJobsModelOption[] = [
  { id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', usdPerMillionInput: 0.293, usdPerMillionOutput: 2.253 },
  { id: '@cf/mistralai/mistral-small-3.1-24b-instruct', usdPerMillionInput: 0.351, usdPerMillionOutput: 0.555 },
  { id: '@cf/openai/gpt-oss-120b', usdPerMillionInput: 0.35, usdPerMillionOutput: 0.75 },
  { id: '@cf/openai/gpt-oss-20b', usdPerMillionInput: 0.2, usdPerMillionOutput: 0.3 },
];

/** The included answerer's model when an admin has chosen none. */
export const QUICK_JOBS_DEFAULT_MODEL: string = QUICK_JOBS_MODELS[0]!.id;

/** Where the model list and prices were read, and when. */
export const QUICK_JOBS_CATALOGUE_SOURCE = {
  url: 'https://developers.cloudflare.com/workers-ai/models/?tasks=Text+Generation',
  read: '2026-11-30',
} as const;

/** The name a chat-completions request gives its output limit: `max_tokens`, or `max_completion_tokens` where a provider refuses the older name. */
export type CompletionOutputLimit = 'max_tokens' | 'max_completion_tokens';

/** A provider Myco bundles for quick jobs: called at its own fixed address, with the key in its own Provider keys slot. */
export interface QuickJobsProviderSpec {
  id: string;
  label: string;
  /** What answers, as the choice's help names it after the provider: "Anthropic’s Claude", "OpenAI’s model". */
  family: string;
  /** The fixed OpenAI-compatible base address; quick jobs go to `<base>/chat/completions` and nowhere else. */
  base: string;
  /** The Provider keys slot its key is read from; a key travels only to this provider's own address. */
  slot: ProviderSlotName;
  /** The name its requests give the output limit. */
  outputLimit: CompletionOutputLimit;
  /** The models offered, the default first, with what the provider charges. */
  models: readonly QuickJobsModelOption[];
  /** Where the model list and prices were read, and when. */
  source: { url: string; read: string };
}

/**
 * The providers Myco bundles for quick jobs, in the order the choice lists them. Adding a provider is one entry here;
 * nothing else names one. Every model listed answered the production titling request (ten real sessions, the product's
 * system line, one-voice rules and strict JSON schema, 25-second budget) before it was added, as `QUICK_JOBS_MODELS`
 * requires:
 * - Claude Haiku 5.5 was measured on 2026-12-10. Anthropic prices it by prompt length; the price listed is for prompts
 *   up to 100,000 tokens, which every quick job is.
 * - gpt-6-luna answered ten of ten inside every rule in 2.3 s to 5.1 s (2026-12-11). gpt-5.6-luna and gpt-6.2-astra were
 *   also clean but slower and dearer (astra $8 in, $40 out), so they are not listed. gpt-5.4-mini and gpt-5.4-nano are
 *   not listed: they wrote absolute paths, and nano wrote titles past 80 characters in four of ten. Prices are standard
 *   rates for short context.
 * Both name the output limit `max_completion_tokens`: every current OpenAI model refuses `max_tokens` (HTTP 400
 * unsupported_parameter), and Anthropic's compatible endpoint documents both as supported.
 */
export const QUICK_JOBS_PROVIDERS: readonly QuickJobsProviderSpec[] = [
  {
    id: 'anthropic',
    label: 'Anthropic',
    family: 'Claude',
    base: 'https://api.anthropic.com/v1',
    slot: 'anthropic',
    outputLimit: 'max_completion_tokens',
    models: [{ id: 'claude-haiku-5-5', usdPerMillionInput: 0.1, usdPerMillionOutput: 0.5 }],
    source: { url: 'https://platform.claude.com/docs/en/about-claude/pricing', read: '2026-12-11' },
  },
  {
    id: 'openai',
    label: 'OpenAI',
    family: 'model',
    base: 'https://api.openai.com/v1',
    slot: 'openai',
    outputLimit: 'max_completion_tokens',
    models: [{ id: 'gpt-6-luna', usdPerMillionInput: 0.1, usdPerMillionOutput: 0.5 }],
    source: { url: 'https://developers.openai.com/api/docs/pricing', read: '2026-12-11' },
  },
];

/** The bundled provider named `id`, or null when Myco bundles none by that name. */
export const quickJobsProvider = (id: unknown): QuickJobsProviderSpec | null =>
  QUICK_JOBS_PROVIDERS.find((provider) => provider.id === id) ?? null;

/** The idle-close minutes learning deadlines run on: what is set, what a rebuild is moving to, and what applies now. */
export interface IdleCloseDeadlines {
  configured: number;
  /** The value a running rebuild is moving to, or null when none is building. */
  pending: number | null;
  effective: number;
  rebuilding: boolean;
}

/** One embedding model as a target offers it, and why it cannot be chosen now, if it cannot. */
export interface EmbeddingModelChoice {
  id: string;
  dimensions: number | null;
  refusal: string | null;
  /** Whether Switch embedding model can move search to this model: true where `refusal` holds it only because search holds results. */
  rebuilds: boolean;
}

/**
 * A switch of the embedding model under way: the model search moves to, the one it keeps answering with until every
 * source holds a vector under the new one, how far the new vectors have come, and why it is paused, if it is.
 */
export interface EmbeddingSwitchStatus {
  id: string;
  provider: EmbeddingProviderId;
  providerLabel: string;
  model: string;
  dimensions: number | null;
  /** The model search answers with meanwhile, or null when none is in use. */
  from: { model: string; dimensions: number | null } | null;
  state: 'building' | 'paused';
  /** Why the switch is paused, or why its model is held off until `retryAt`, in the reader's words. */
  reason: string | null;
  /** While building, the instant the new model is asked again after it failed, or null. */
  retryAt: number | null;
  /** Why a building switch has not moved for a while, or null while it moves. */
  stalled: string | null;
  /**
   * Sources done under the new model (built, or skipped as unreadable), and every source search covers in Projects that
   * are not archived, the ones added meanwhile included.
   */
  done: number;
  total: number;
  /**
   * `ready` when `done` and `total` are complete as of `asOf`; `building` while a Project's model is still initializing
   * or embedding state is catching up, when they are partial and still counting.
   */
  progress: 'ready' | 'building';
  asOf: number;
  /** Sources the new model passes over, which count as done and lose search by meaning once search moves: each named, with why. */
  passedOver: PassedOverList;
  startedAt: number;
  /** The tokens the new model is estimated to read, and what that costs where the provider publishes a price. */
  estimatedTokens: number;
  estimatedUsd: number | null;
}

/** What switching search to a model would read and cost, answered before an admin confirms it. */
export interface EmbeddingSwitchEstimate {
  provider: EmbeddingProviderId;
  model: string;
  sources: number;
  estimatedTokens: number;
  /** Null where the provider publishes no price. */
  estimatedUsd: number | null;
  /** Sources known now to be passed over under the model, which have no search by meaning after the switch. */
  passedOver: PassedOverList;
  /** `building` while the passed-over sources are still being counted, when `passedOver` is partial. */
  progress: 'ready' | 'building';
}

/** One source search by meaning passes over: which Project, what it is, and why, in the reader's words. */
export interface PassedOverSourceView {
  projectId: string;
  projectName: string | null;
  /** `session`, `spore`, `plan` or `section`. */
  type: string;
  title: string;
  reason: string;
  /** Whether no model can read it, or only the model it was passed over under refused it. */
  anyModel: boolean;
}

/** The sources search by meaning passes over, the newest first, and how many there are in all. */
export type HealthPassedOverList = { state: 'building' } | ({ state: 'ready' } & PassedOverList);

export interface PassedOverList { count: number; sources: PassedOverSourceView[] }

/** A provider a target offers, with its models and endpoint. */
export interface EmbeddingProviderChoice {
  id: EmbeddingProviderId;
  label: string;
  models: EmbeddingModelChoice[];
  defaultModel: string;
  customModels: boolean;
  endpoint: { editable: boolean; url: string | null };
  credential: 'openrouter' | 'openai' | null;
}

/** What the embedding picker offers on a Deployment: each provider and model, and what the search index holds. */
export interface EmbeddingChoices {
  target: DeploymentTarget;
  providers: EmbeddingProviderChoice[];
  /** The selection search uses now, or null when it matches words only. */
  selection: { provider: EmbeddingProviderId; model: string; endpoint: string | null; dimensions: number | null } | null;
  reason: string | null;
  /** The models whose vectors the index holds, with their dimensions. */
  held: Array<{ model: string; dimensions: number | null }>;
  /** The most dimensions one vector may have in the index. */
  capacity: number;
  /** Whether the model may change now: true only while search holds no results, since a change rebuilds it. */
  switchable: boolean;
  /** The switch of the embedding model under way, or null. */
  switch: EmbeddingSwitchStatus | null;
}

/** The embedding providers Myco can compute vectors with. */
export const EMBEDDING_PROVIDERS = ['workers-ai', 'openrouter', 'ollama', 'lmstudio', 'openai-compatible', 'openai'] as const;
export type EmbeddingProviderId = typeof EMBEDDING_PROVIDERS[number];

export interface EmbeddingModelOption {
  id: string;
  /** How many dimensions each vector has. */
  dimensions: number;
  /** What the provider charges, in US dollars, per million input tokens, where it publishes a price. */
  usdPerMillionTokens?: number;
}

export interface EmbeddingProviderSpec {
  label: string;
  /** The targets that offer this provider. */
  targets: readonly DeploymentTarget[];
  /** The models offered, the default first. */
  models: readonly EmbeddingModelOption[];
  defaultModel: string;
  /** Whether a model outside `models` may be named: a local server runs whatever was loaded into it. */
  customModels: boolean;
  /**
   * The request shape: `workers-ai` through the platform binding, `ollama` to `<endpoint>/api/embed`, `openai` to
   * `<endpoint>/embeddings`.
   */
  api: 'workers-ai' | 'ollama' | 'openai';
  /** The endpoint: fixed (`editable: false`), or one an admin may set, with its default (null: one must be set). */
  endpoint: { editable: false; url: string | null } | { editable: true; url: string | null };
  /** The Deployment key slot the provider's fixed endpoint receives, or null. */
  credential: 'openrouter' | 'openai' | null;
  /** The name a platform-bound provider's vectors are partitioned under, beside the model alone. */
  partition?: string;
}

/**
 * Targets whose earlier releases sent a fixed-endpoint provider's requests to a stored endpoint of the admin's
 * choosing, without its key. Such a stored endpoint is still honoured there, reported invalid, until it is reset.
 */
export const LEGACY_ENDPOINT_TARGETS: readonly DeploymentTarget[] = ['bun'];

/** The default embedding provider of each target; null means none until an admin chooses one. */
export const DEFAULT_EMBEDDING_PROVIDER: Readonly<Record<DeploymentTarget, EmbeddingProviderId | null>> = { cloudflare: 'workers-ai', bun: null };

/**
 * Embedding providers and models. Model ids and dimensions follow each provider's published catalogue, as cited in
 * `EMBEDDING_CATALOGUE_SOURCES`.
 */
export const EMBEDDING_CATALOGUE: Readonly<Record<EmbeddingProviderId, EmbeddingProviderSpec>> = {
  'workers-ai': {
    label: 'Cloudflare Workers AI',
    targets: ['cloudflare'],
    models: [
      { id: '@cf/baai/bge-m3', usdPerMillionTokens: 0.012, dimensions: 1024 },
      { id: '@cf/qwen/qwen3-embedding-0.6b', usdPerMillionTokens: 0.012, dimensions: 1024 },
      { id: '@cf/baai/bge-large-en-v1.5', usdPerMillionTokens: 0.204, dimensions: 1024 },
      { id: '@cf/baai/bge-base-en-v1.5', usdPerMillionTokens: 0.067, dimensions: 768 },
      { id: '@cf/baai/bge-small-en-v1.5', usdPerMillionTokens: 0.02, dimensions: 384 },
      { id: '@cf/google/embeddinggemma-300m', dimensions: 768 },
      { id: '@cf/pfnet/plamo-embedding-1b', usdPerMillionTokens: 0.019, dimensions: 2048 },
    ],
    defaultModel: '@cf/baai/bge-m3',
    customModels: false,
    api: 'workers-ai',
    endpoint: { editable: false, url: null },
    credential: null,
    partition: 'cloudflare',
  },
  openrouter: {
    label: 'OpenRouter',
    targets: ['cloudflare', 'bun'],
    models: [
      { id: 'openai/text-embedding-3-small', usdPerMillionTokens: 0.02, dimensions: 1536 },
      { id: 'baai/bge-m3', usdPerMillionTokens: 0.01, dimensions: 1024 },
      { id: 'baai/bge-large-en-v1.5', usdPerMillionTokens: 0.01, dimensions: 1024 },
      { id: 'baai/bge-base-en-v1.5', usdPerMillionTokens: 0.005, dimensions: 768 },
      { id: 'openai/text-embedding-3-large', usdPerMillionTokens: 0.13, dimensions: 3072 },
      { id: 'openai/text-embedding-ada-002', usdPerMillionTokens: 0.1, dimensions: 1536 },
      { id: 'mistralai/mistral-embed-2312', usdPerMillionTokens: 0.1, dimensions: 1024 },
      { id: 'mistralai/codestral-embed-2505', usdPerMillionTokens: 0.15, dimensions: 1536 },
      { id: 'google/gemini-embedding-001', usdPerMillionTokens: 0.15, dimensions: 3072 },
      { id: 'qwen/qwen3-embedding-4b', usdPerMillionTokens: 0.02, dimensions: 2560 },
      { id: 'qwen/qwen3-embedding-8b', usdPerMillionTokens: 0.01, dimensions: 4096 },
      { id: 'intfloat/multilingual-e5-large', usdPerMillionTokens: 0.01, dimensions: 1024 },
      { id: 'intfloat/e5-large-v2', usdPerMillionTokens: 0.01, dimensions: 1024 },
      { id: 'intfloat/e5-base-v2', usdPerMillionTokens: 0.005, dimensions: 768 },
      { id: 'thenlper/gte-large', usdPerMillionTokens: 0.01, dimensions: 1024 },
      { id: 'thenlper/gte-base', usdPerMillionTokens: 0.005, dimensions: 768 },
      { id: 'sentence-transformers/all-mpnet-base-v2', usdPerMillionTokens: 0.005, dimensions: 768 },
      { id: 'sentence-transformers/multi-qa-mpnet-base-dot-v1', usdPerMillionTokens: 0.005, dimensions: 768 },
      { id: 'sentence-transformers/all-minilm-l12-v2', usdPerMillionTokens: 0.005, dimensions: 384 },
      { id: 'sentence-transformers/all-minilm-l6-v2', usdPerMillionTokens: 0.005, dimensions: 384 },
      { id: 'sentence-transformers/paraphrase-minilm-l6-v2', usdPerMillionTokens: 0.005, dimensions: 384 },
    ],
    defaultModel: 'openai/text-embedding-3-small',
    customModels: false,
    api: 'openai',
    endpoint: { editable: false, url: 'https://openrouter.ai/api/v1' },
    credential: 'openrouter',
  },
  ollama: {
    label: 'Ollama',
    targets: ['bun'],
    models: [
      { id: 'bge-m3', dimensions: 1024 },
      { id: 'nomic-embed-text', dimensions: 768 },
      { id: 'mxbai-embed-large', dimensions: 1024 },
      { id: 'snowflake-arctic-embed2', dimensions: 1024 },
      { id: 'qwen3-embedding:0.6b', dimensions: 1024 },
      { id: 'embeddinggemma', dimensions: 768 },
      { id: 'all-minilm', dimensions: 384 },
    ],
    defaultModel: 'bge-m3',
    customModels: true,
    api: 'ollama',
    endpoint: { editable: true, url: 'http://localhost:11434' },
    credential: null,
  },
  lmstudio: {
    label: 'LM Studio',
    targets: ['bun'],
    models: [{ id: 'text-embedding-nomic-embed-text-v1.5', dimensions: 768 }],
    defaultModel: 'text-embedding-nomic-embed-text-v1.5',
    customModels: true,
    api: 'openai',
    endpoint: { editable: true, url: 'http://localhost:1234/v1' },
    credential: null,
  },
  'openai-compatible': {
    label: 'OpenAI-compatible server',
    targets: ['bun'],
    models: [],
    defaultModel: 'bge-m3',
    customModels: true,
    api: 'openai',
    endpoint: { editable: true, url: null },
    credential: null,
  },
  openai: {
    label: 'OpenAI',
    targets: ['bun'],
    models: [
      { id: 'text-embedding-3-small', usdPerMillionTokens: 0.02, dimensions: 1536 },
      { id: 'text-embedding-3-large', usdPerMillionTokens: 0.13, dimensions: 3072 },
      { id: 'text-embedding-ada-002', usdPerMillionTokens: 0.1, dimensions: 1536 },
    ],
    defaultModel: 'text-embedding-3-small',
    customModels: false,
    api: 'openai',
    endpoint: { editable: false, url: 'https://api.openai.com/v1' },
    credential: 'openai',
  },
};

/** Where each provider's model list, dimensions and prices were read from, and when. */
export const EMBEDDING_CATALOGUE_SOURCES: Readonly<Partial<Record<EmbeddingProviderId, { url: string; read: string; dimensions: string; prices: string }>>> = {
  'workers-ai': {
    url: 'https://developers.cloudflare.com/workers-ai/models/?tasks=Text+Embeddings',
    read: '2026-10-02',
    dimensions: 'https://developers.cloudflare.com/ai-search/configuration/models/supported-models/ and each model card (plamo-embedding-1b: huggingface.co/pfnet/plamo-embedding-1b)',
    prices: 'https://developers.cloudflare.com/workers-ai/platform/pricing/ (embeddinggemma-300m is not priced there)',
  },
  openrouter: {
    url: 'https://openrouter.ai/api/v1/embeddings/models',
    read: '2026-10-02',
    dimensions: 'each model’s published card; models whose dimensions are unpublished are not offered',
    prices: 'the same listing, pricing.prompt per token',
  },
  openai: {
    url: 'https://developers.openai.com/api/docs/pricing',
    read: '2026-10-02',
    dimensions: 'each model’s published card',
    prices: 'https://developers.openai.com/api/docs/pricing (standard input)',
  },
};

export const isEmbeddingProvider = (value: unknown): value is EmbeddingProviderId =>
  (EMBEDDING_PROVIDERS as readonly unknown[]).includes(value);

/** The dimensions of a provider's model, or null when the catalogue does not know them. */
export function embeddingDimensions(provider: EmbeddingProviderId, model: string): number | null {
  return EMBEDDING_CATALOGUE[provider].models.find((m) => m.id === model)?.dimensions ?? null;
}

/** What a provider charges per million input tokens for a model, or null where it publishes no price. */
export function embeddingPrice(provider: EmbeddingProviderId, model: string): number | null {
  return EMBEDDING_CATALOGUE[provider].models.find((m) => m.id === model)?.usdPerMillionTokens ?? null;
}

/** The providers a target offers, in catalogue order. */
export const embeddingProvidersFor = (target: DeploymentTarget): EmbeddingProviderId[] =>
  EMBEDDING_PROVIDERS.filter((id) => EMBEDDING_CATALOGUE[id].targets.includes(target));

/** The Project curation ceiling's shared editor and admission rule. */
export const CURATION_DAILY_LIMIT_SETTING = {
  leaf: 'agent.spore_curation.daily_runs',
  rule: { type: 'integer', min: 1, max: 1000, default: 5 },
} as const;
