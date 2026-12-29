import { currentPlan } from '@goondocks/myco-shared/member-protocol';
import { injectionPromptHeld } from '../db/context-records.js';
import { servedAmong } from '../db/context/served-items.js';
import { commitServedReceipt } from '../db/context/served-receipt.js';
import { readSet } from '../db/index.js';
/**
 * Prompt recall selects relevant spores and plans and commits their receipt before answering.
 * Receipt admission atomically excludes delivered items and current reservations. Delivery makes
 * a reservation permanent; an undelivered selection expires and can be offered again.
 * Receipts may precede capture on the Deployment, so their session and prompt references have no foreign keys.
 */
import type { RelationalStore } from './adapters.js';
import type { AskProtocol, PromptScopeReason } from '@goondocks/myco-shared/prompt-identity';
import { listSporesByIds } from '../db/spores/records.js';
import { plans_getPlan as getPlan, type plans_ProjectPlanSummary as PlanRow } from '../read/catalog/plans.js';
import type { ProjectKey } from '../read/scope.js';
import { distributionStats, PLAN_MIN_CALIBRATION, SPORE_MIN_CALIBRATION, selectRelevantPlans, selectRelevantSpores, type PlanCalibration, type SporeScoring } from '@goondocks/myco-shared/relevance';
import {
  embedding_semanticHits as semanticHits,
  type embedding_SemanticSearch as SemanticSearch,
} from '../read/catalog/embedding.js';
import { EmbeddingUnavailable } from './embedding/provider.js';
import { cosineSimilarity, VECTOR_QUERY_LIMIT } from './embedding/vectors.js';
import type { ContextTimings, ContextTimingStage } from './context-timing.js';
import { settledAll } from './settled.js';
import type { SessionWriteAdmission } from '../ingest/projections.js';
import { type DeliveredNaming } from '../ingest/prompt-scheme.js';
import type { JudgedNotes, PromptNotes } from './prompt-notes.js';

/** A prompt shorter than this carries too little to serve against. */
export const MIN_PROMPT_CHARS = 10;
/** The longest prompt text a preview takes. */
export const PROMPT_PREVIEW_MAX_CHARS = 16_384;
/** Unitless item count bounds the plans' share of the prompt budget. */
const MAX_PLANS_PER_PROMPT = 2;
/** The fewest items a prompt carrying any must serve, and what the per-line cap is derived from. */
export const INJECTION_MIN_ITEMS = 5;
/** The most items one prompt carries. Reached only where the lines run shorter than their cap. */
export const INJECTION_TARGET_ITEMS = 7;
/** The leaf defaults, applied where the Deployment has written none. */
const INJECT_ON_PROMPT_SUBMIT_DEFAULT = true;
const MAX_PER_PROMPT_DEFAULT = INJECTION_TARGET_ITEMS;
/** The widest selection an operator may ask for. */
const MAX_PER_PROMPT_CEILING = 10;

/** Four characters to a token, the estimate 1.4 renders its budget against. */
const CHARS_PER_TOKEN = 4;
export const estimateTokens = (text: string): number => Math.ceil(text.length / CHARS_PER_TOKEN);

const HEADER = 'Relevant project memory — retrieve any item in full by id:';
/** Emitted only where the pool held more than the budget served. */
const SEARCH_LINE = 'More may match — search with myco_search.';
/** Emitted with any spore, telling the agent what to do with one that is wrong. Its cost is reserved in every block's budget. */
export const CURATE_LINE = 'Contradicted, replaced or dropped by decision? Check; obsolete/supersede. Missing file alone? Keep it.';
/** The room the header, the items and the search line share, which the curation line's own cost is added to. */
const ITEM_BUDGET_TOKENS = 300;
/** The rendered block's ceiling in estimated tokens: the shared room plus the curation line's cost, so the per-line cap stays what the published tool contract states. */
export const INJECTION_BUDGET_TOKENS = ITEM_BUDGET_TOKENS + estimateTokens(`\n${CURATE_LINE}`);

/**
 * The budget arithmetic, derived rather than chosen.
 *
 * Every constant below follows from the token ceiling and the item floor, so a
 * change to either moves the caps with it and `injection.test.ts` fails the
 * pair that no longer fits. A cap picked by hand silently serves fewer items
 * than the floor: at four characters to a token a 200-character line costs 50
 * tokens, and five of those exhaust the ceiling.
 *
 * The cap divides the budget by the FLOOR, not the ceiling of seven. Dividing
 * by seven would buy a seventh item at the price of every line, cutting each to
 * roughly half a sentence; dividing by five keeps a line long enough to carry a
 * trigger and its guidance, and the fill rule still serves seven where the
 * lines happen to run short.
 */
const FIXED_TOKENS = estimateTokens(HEADER) + estimateTokens(`\n${SEARCH_LINE}`) + estimateTokens(`\n${CURATE_LINE}`);
/** The most one rendered line may cost. */
export const MAX_LINE_TOKENS = Math.floor((INJECTION_BUDGET_TOKENS - FIXED_TOKENS) / INJECTION_MIN_ITEMS);
/** `estimateTokens` is `ceil(len / 4)`, so a line of this many characters costs exactly `MAX_LINE_TOKENS`. */
const MAX_LINE_CHARS = MAX_LINE_TOKENS * CHARS_PER_TOKEN;
/**
 * The `\n- [<id>] (<label>) ` a spore's line carries, which is what the text cap
 * is derived against. A plan key is a path and runs longer; its line costs more
 * and `itemsWithinBudget` drops it on the budget rather than on this number, so
 * a long key spends a plan's place and never the block's ceiling.
 */
const MAX_ID_CHARS = 32;
const MAX_LABEL_CHARS = 'plan: in_progress'.length;
const MAX_PREFIX_CHARS = '\n- ['.length + MAX_ID_CHARS + '] ('.length + MAX_LABEL_CHARS + ') '.length;

/** The most an item's text may carry, and the cut a fallback preview takes. */
export const AGENT_LINE_MAX_CHARS = MAX_LINE_CHARS - MAX_PREFIX_CHARS;
/** Drafting room per short word, including its separating space. */
export const AGENT_LINE_WORD_ROOM_CHARS = 10;
export const AGENT_LINE_TARGET_WORDS = Math.floor(AGENT_LINE_MAX_CHARS / AGENT_LINE_WORD_ROOM_CHARS);
export const AGENT_LINE_EXAMPLE = "When a preview changes real data, declare the tool's writes so dry runs refuse them.";
export const AGENT_LINE_GUIDANCE = `Aim for at most ${AGENT_LINE_TARGET_WORDS} short words in agent_line; use plain words and keep long identifiers in content. The hard limit remains ${AGENT_LINE_MAX_CHARS} characters after whitespace normalization. Example: ${AGENT_LINE_EXAMPLE}`;

/** The leaves this selector reads. */
export const INJECTION_LEAVES: readonly string[] = ['cortex.spores.inject_on_prompt_submit', 'cortex.spores.max_per_prompt'];

export interface InjectionLeaves {
  enabled: boolean;
  maxPerPrompt: number;
}

/** Why the selector served nothing. Null means it served what it selected. */
export type InjectionSkip = 'capability' | 'disabled' | 'short_prompt' | 'zero_max' | 'repeat' | 'duplicate_prompt' | 'unwritable' | 'empty' | 'none_likely'
  | 'too_few_calibrated' | 'no_semantic' | 'provider_unavailable';

/** Counts at each selector stage, including matches rejected by the receipt join or metadata post-filter. */
export interface InjectionCounts {
  planCalibration: PlanCalibration;
  planQueryCandidates: number;
  sporeRawMatches: number; sporeJoined: number; sporeHits: number;
  sporeCalibrated: number; sporeScored: number; sporeProbable: number; sporeSeparated: number;
  sporeRelevant: number; sporeHydrated: number;
  planRawMatches: number; planJoined: number; planHits: number;
  planUnserved: number; planEligible: number; planCalibrationFailed: number; planCalibrated: number; planScored: number; planProbable: number; planSeparated: number;
  planRelevant: number; planHydrated: number; budgetKept: number;
  /** The notes a decision model judged, where it chose. */
  notesJudged: number;
  /** 1 where a decision model was to choose and was not ready in time. */
  notesLate: number;
}

export const emptyInjectionCounts = (): InjectionCounts => ({
  planCalibration: 'none', planQueryCandidates: 0,
  sporeRawMatches: 0, sporeJoined: 0, sporeHits: 0, sporeRelevant: 0, sporeHydrated: 0,
  sporeCalibrated: 0, sporeScored: 0, sporeProbable: 0, sporeSeparated: 0,
  planRawMatches: 0, planJoined: 0, planHits: 0, planUnserved: 0, planEligible: 0, planCalibrationFailed: 0, planCalibrated: 0,
  planScored: 0, planProbable: 0, planSeparated: 0, planRelevant: 0, planHydrated: 0, budgetKept: 0, notesJudged: 0, notesLate: 0,
});

interface InjectionSelection {
  items: InjectionItem[];
  context: string;
  skipped: InjectionSkip | null;
  counts: InjectionCounts;
  /** The receipt this selection wrote, when it wrote one. */
  receiptId?: string;
}

/**
 * How an ask named the prompt whose text selects: its id, or why it names none (never both), the protocol it came by,
 * and its own instant on the member's clock.
 */
export interface AskNaming {
  promptId: string | null;
  scopeReason: PromptScopeReason | null;
  askProtocol: AskProtocol;
  askedAt: number | null;
}

/** Where a rendered answer reached the agent: the delivery event's instant, and the prompt that carried it or why it has no name. */
export interface Delivery extends DeliveredNaming {
  id: string;
}

/** The selector operation that failed, with the original error retained for classification. */
export class InjectionFailure extends Error {
  constructor(readonly operation: 'embed' | 'candidates' | 'hydrate_spores' | 'hydrate_plans' | 'record', cause: unknown, readonly counts: InjectionCounts) {
    super(`prompt injection failed: ${operation}`, { cause });
    this.name = 'InjectionFailure';
  }
}

async function duringInjection<T>(operation: InjectionFailure['operation'], counts: InjectionCounts, work: () => Promise<T>, timings?: ContextTimings, stage?: ContextTimingStage): Promise<T> {
  const startedAt = stage === undefined || timings === undefined ? 0 : performance.now();
  try { return await work(); }
  catch (error) { throw new InjectionFailure(operation, error instanceof InjectionFailure ? error.cause : error, { ...counts }); }
  finally { if (stage !== undefined && timings !== undefined) timings.record(stage, performance.now() - startedAt); }
}

/** One prompt's record with the spores it named, in the order the record holds them. */
export interface PromptInjection {
  sporeIds: string[];
  createdAt: number;
  spores: Array<{ id: string; observationType: string; preview: string }>;
}

/** The selector's leaves over the stored values, each defaulted and the cap clamped to 0..10. */
export function injectionLeaves(leaves: Record<string, unknown>): InjectionLeaves {
  const enabled = leaves['cortex.spores.inject_on_prompt_submit'];
  const max = leaves['cortex.spores.max_per_prompt'];
  const asked = typeof max === 'number' && Number.isFinite(max) ? Math.floor(max) : MAX_PER_PROMPT_DEFAULT;
  return {
    enabled: typeof enabled === 'boolean' ? enabled : INJECT_ON_PROMPT_SUBMIT_DEFAULT,
    maxPerPrompt: Math.min(Math.max(asked, 0), MAX_PER_PROMPT_CEILING),
  };
}

/** One line of an item's text: whitespace folded, cut at the cap the budget derives. */
export function oneLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > AGENT_LINE_MAX_CHARS ? `${line.slice(0, AGENT_LINE_MAX_CHARS)}…` : line;
}

/**
 * One candidate for a prompt: what it is, how to fetch it, and what it says.
 *
 * A spore renders its `agent_line` where one is derived and the opening of its
 * observation where none is. The line is the projection an agent reads; the
 * Markdown behind it is for a person.
 */
export interface InjectionItem {
  kind: 'spore' | 'plan';
  id: string;
  label: string;
  text: string;
}

const itemLine = (item: InjectionItem): string => `\n- [${item.id}] (${item.label}) ${oneLine(item.text)}`;
export const isLivePlan = (plan: { status: string }): boolean => currentPlan(plan.status);
export const sporeItem = (row: { id: string; observationType: string; agentLine: string | null; content: string }): InjectionItem =>
  ({ kind: 'spore', id: row.id, label: row.observationType, text: row.agentLine ?? row.content });
export const planItem = (row: Pick<PlanRow, 'planKey' | 'status' | 'title'>): InjectionItem =>
  ({ kind: 'plan', id: row.planKey, label: `plan: ${row.status}`, text: row.title ?? row.planKey });

/**
 * The items that fit, in the order given.
 *
 * The caller orders the candidates and this takes the longest prefix that fits
 * the budget and the item ceiling. Dropping from the tail IS the drop order —
 * the caller has already put plans after spores and the weakest score last — so
 * a line too long to fit costs itself and everything behind it rather than
 * silently reordering what remains.
 */
export function itemsWithinBudget(items: readonly InjectionItem[]): InjectionItem[] {
  const kept: InjectionItem[] = [];
  let tokens = FIXED_TOKENS;
  for (const item of items) {
    if (kept.length === INJECTION_TARGET_ITEMS) break;
    const cost = estimateTokens(itemLine(item));
    if (tokens + cost > INJECTION_BUDGET_TOKENS) break;
    kept.push(item);
    tokens += cost;
  }
  return kept;
}

/**
 * The block a prompt is served: a header, one line per item carrying its id,
 * the line on retiring a wrong spore where any item is a spore, and the search
 * line where the pool held more than the budget served.
 *
 * The id is what makes the block actionable — an agent that wants the whole
 * item asks for it by id rather than by guessing a search that finds it again.
 */
export function renderInjectionContext(items: readonly InjectionItem[], more: boolean): string {
  if (items.length === 0) return '';
  const curate = items.some((item) => item.kind === 'spore') ? `\n${CURATE_LINE}` : '';
  return [HEADER, ...items.map(itemLine), curate, more ? `\n${SEARCH_LINE}` : ''].join('');
}

/**
 * The items one prompt is served, and the record of having served them.
 *
 * The gates run in a fixed order — the Project's capability, the Deployment's
 * leaf, the prompt's length, the cap, then the pool — and each answers by name,
 * so a caller reports which gate closed rather than an empty answer that could
 * mean any of them.
 *
 * A decision model's judgement of the notes search ranks first is the choice where there is one (`prompt-notes.ts`).
 * Everywhere else two pools feed one budget. Spores rank by Mutual Proximity over the semantic
 * candidates; live plans require a calibrated pool of at least five embedded
 * plans of any status within the same model.
 * Live plans occupy up to two of the guaranteed item places after the leading
 * spores. Remaining spores fill the budget in semantic order.
 *
 * The record names exactly what the block rendered. A record naming more than
 * the agent saw would count an observation as served that never reached it, and
 * the session-wide exclusion set would then withhold it from every later prompt.
 */
export async function selectSporesForPrompt(
  db: RelationalStore,
  scope: ProjectKey,
  leaves: InjectionLeaves,
  capabilityOn: boolean,
  input: { sessionId: string; promptHash: string; prompt: string; now: number; admission: SessionWriteAdmission } & Partial<AskNaming>,
  resolveSemantic?: () => Promise<SemanticSearch | null>,
  timings?: ContextTimings,
  notes?: PromptNotes,
): Promise<InjectionSelection> {
  const choice = await choosePromptItems(db, scope, leaves, capabilityOn, input, resolveSemantic, timings, notes);
  const { counts } = choice;
  const nothing = (skipped: InjectionSkip): InjectionSelection => ({ items: [], context: '', skipped, counts });
  const keep = (attached: readonly InjectionItem[]) => {
    if (choice.model !== undefined) notes?.keep?.(choice.model, { sessionId: input.sessionId, promptId: input.promptId ?? null, attached }, input.now);
  };
  if (choice.skipped !== null) {
    keep([]);
    return nothing(choice.skipped);
  }
  const { served, planRows } = choice;

  const idsOf = (kind: InjectionItem['kind']): string[] => served.filter((i) => i.kind === kind).map((i) => i.id);
  const receiptId = crypto.randomUUID();
  const promptId = input.promptId ?? null;
  const plansById = new Map(planRows.map(row => [row.planKey, row]));
  // Receipt admission reserves the selected items and retains each plan's snapshot in one commit.
  const written = await duringInjection('record', counts, () => commitServedReceipt(db, { project: scope.projectId, session: input.sessionId, id: receiptId, promptId,
    scopeReason: input.scopeReason ?? null, protocol: input.askProtocol ?? 'legacy', askedAt: input.askedAt ?? null, promptHash: input.promptHash,
    spores: idsOf('spore'), now: input.now,
    plans: idsOf('plan').map(id => { const plan = plansById.get(id)!; return { planKey: id, title: plan.title, sessionId: plan.sessionId, contentHash: plan.contentHash }; }),
  }, input.admission.admission));
  if (!written) {
    if (await duringInjection('record', counts, () => input.admission.refusal(db)) !== null) return nothing('unwritable');
    // Which rule held the insert back: a receipt for this text already, or one for this prompt id.
    const named = promptId === null ? [] : (await duringInjection('record', counts, () => readSet(db, injectionPromptHeld(scope.projectId, input.sessionId, promptId, input.promptHash))))[0];
    return nothing(named.length === 0 ? 'repeat' : 'duplicate_prompt');
  }

  keep(served);
  return { items: served, context: renderInjectionContext(served, choice.more), skipped: null, counts, receiptId };
}

/** Why a selected item was chosen: the Mutual Proximity and cosine similarity it ranked by. */
export interface ItemScore { mp: number; similarity: number }

/** How the spore selection judged its candidates: the scores and cuts, the spores it chose, and which of those were still current. */
interface Judgement {
  /** The spores the selection chose, before hydration and the budget. */
  relevant: string[];
  /** The chosen spores still current when read, which the budget then took from. */
  current: Set<string>;
  scoring: SporeScoring | null;
}

/**
 * What a prompt's text selects before anything is recorded: the gate that closed, or the items that fit and what they
 * were chosen from. A selection that scored candidates and kept none keeps how it judged them.
 */
type PromptChoice = { /** The decision model's judgement, where it made the choice. */ model?: JudgedNotes } & ({ skipped: InjectionSkip; counts: InjectionCounts; judged?: Judgement } | {
  skipped: null; counts: InjectionCounts;
  /** The items that fit the budget, in the order they render. */
  served: InjectionItem[];
  /** The pool held more than the budget served. */
  more: boolean;
  planRows: Omit<PlanRow, 'status'>[];
  /** Each selected spore's and plan's score, by id; none where a decision model chose. */
  scores: Map<string, ItemScore>;
  judged?: Judgement;
});

/**
 * The selection one prompt's text makes: the gates, then a decision model's choice where it makes one, else the choice by
 * distance. Both are worked out side by side, so having no judgement costs little more time. A session excludes what it was
 * already served; with none, nothing is excluded. Nothing is written.
 */
async function choosePromptItems(
  db: RelationalStore,
  scope: ProjectKey,
  leaves: InjectionLeaves,
  capabilityOn: boolean,
  input: { sessionId: string | null; prompt: string; now: number },
  resolveSemantic?: () => Promise<SemanticSearch | null>,
  timings?: ContextTimings,
  notes?: PromptNotes,
): Promise<PromptChoice> {
  const counts = emptyInjectionCounts();
  const nothing = (skipped: InjectionSkip): PromptChoice => ({ skipped, counts });
  if (!capabilityOn) return nothing('capability');
  if (!leaves.enabled) return nothing('disabled');
  if (input.prompt.length < MIN_PROMPT_CHARS) return nothing('short_prompt');
  if (leaves.maxPerPrompt === 0) return nothing('zero_max');

  const semantic = await duringInjection('embed', counts, async () => resolveSemantic?.(), timings, 'embed');
  if (semantic == null) return nothing('no_semantic');
  const once = embeddingOnce(semantic);
  const byDistance = chooseByDistance(db, scope, leaves, input, once, counts, timings);
  if (notes === undefined) return byDistance;
  // Its failure counts only where it is the choice, and a judgement does not wait for it.
  byDistance.catch(() => undefined);
  const model = await notes.judge({ ...input, max: leaves.maxPerPrompt }, once, byDistance, timings);
  if (model === 'late') counts.notesLate = 1;
  if (model === 'late' || model === null) return byDistance;
  const served = itemsWithinBudget(model.chosen);
  const judged = { ...emptyInjectionCounts(), notesJudged: model.notes.length, budgetKept: served.length };
  if (served.length === 0) return { skipped: 'none_likely', counts: judged, model };
  return { skipped: null, counts: judged, model, served, more: model.chosen.length > served.length, scores: new Map(),
    planRows: model.plans.map((row) => ({ planKey: row.plan_key, title: row.title, sessionId: row.session_id, contentHash: row.content_hash })) };
}

/** The same search, asking its model for each text once. */
function embeddingOnce(semantic: SemanticSearch): SemanticSearch {
  const held = new Map<string, Promise<number[]>>();
  const embed = (text: string): Promise<number[]> => {
    const asked = held.get(text) ?? semantic.provider.embed(text);
    held.set(text, asked);
    return asked;
  };
  return { vectors: semantic.vectors, provider: { modelKey: semantic.provider.modelKey, embed } };
}

/** The choice by distance: the semantic candidates, the spore and plan selection, hydration and the budget. */
async function chooseByDistance(
  db: RelationalStore,
  scope: ProjectKey,
  leaves: InjectionLeaves,
  input: { sessionId: string | null; prompt: string; now: number },
  semantic: SemanticSearch,
  counts: InjectionCounts,
  timings?: ContextTimings,
): Promise<PromptChoice> {
  const nothing = (skipped: InjectionSkip): PromptChoice => ({ skipped, counts });
  let values: number[];
  try { values = await duringInjection('embed', counts, () => semantic.provider.embed(input.prompt), timings, 'embed'); }
  catch (error) { if (error instanceof InjectionFailure && error.cause instanceof EmbeddingUnavailable) return nothing('provider_unavailable'); throw error; }

  const duringCandidate = <T>(operation: 'vector' | 'sql', work: () => Promise<T>): Promise<T> =>
    duringInjection('candidates', counts, work, timings, operation === 'vector' ? 'vector' : 'candidate');

  const [sporeHits, planHits] = await duringInjection('candidates', counts, () => settledAll([
    semanticHits(db, scope, semantic, values, { topK: VECTOR_QUERY_LIMIT, filters: { type: 'spore', status: 'active' }, observe: (n) => { counts.sporeRawMatches = n.rawMatches; counts.sporeJoined = n.joinedHits; counts.sporeHits = n.filteredHits; }, during: duringCandidate }),
    semanticHits(db, scope, semantic, values, { topK: VECTOR_QUERY_LIMIT, filters: { type: 'plan' }, observe: (n) => { counts.planRawMatches = n.rawMatches; counts.planJoined = n.joinedHits; counts.planHits = n.filteredHits; }, during: duringCandidate }),
  ]));
  // Only the candidates are asked about: what else the session was served cannot change this prompt's selection.
  const session = input.sessionId;
  const { spores: servedSpores, plans: servedPlans } = session === null ? { spores: new Set<string>(), plans: new Set<string>() }
    : await duringInjection('candidates', counts, () => servedAmong(db, {
      project: scope.projectId, session, now: input.now,
      candidates: [...sporeHits.map((h) => ['spore', h.record_id] as const), ...planHits.map((h) => ['plan', h.record_id] as const)],
    }), timings, 'candidate');

  const sporeCandidates = sporeHits.map((s) => ({ id: s.record_id, similarity: s.score, alreadyInjected: servedSpores.has(s.record_id),
    ...(s.neighbor_mean === null || s.neighbor_std === null ? {} : { neighborMean: s.neighbor_mean, neighborStd: s.neighbor_std }),
  }));
  let scoring: SporeScoring | null = null;
  const relevant = selectRelevantSpores(sporeCandidates, { maxResults: leaves.maxPerPrompt,
    observe: (n) => { counts.sporeCalibrated = n.calibrated; counts.sporeScored = n.scored; counts.sporeProbable = n.probable; counts.sporeSeparated = n.separated; },
    explain: (explained) => { scoring = explained; },
  });
  counts.sporeRelevant = relevant.length;
  const unservedPlans = planHits.filter((h) => !servedPlans.has(h.record_id));
  counts.planUnserved = unservedPlans.length;
  const eligiblePlans = unservedPlans.filter(isLivePlan);
  counts.planEligible = eligiblePlans.length;
  const loadPlanVectors = async () => {
    if (eligiblePlans.length === 0 || planHits.length < PLAN_MIN_CALIBRATION) return [];
    try { return await duringCandidate('vector', () => semantic.vectors.get({ projectId: scope.projectId, modelKey: semantic.provider.modelKey }, planHits.map((h) => h.vector_id))); }
    catch { counts.planCalibrationFailed++; return []; }
  };
  const [hydrated, planVectors] = await duringInjection('hydrate_spores', counts, () => settledAll([
    duringInjection('hydrate_spores', counts, () => listSporesByIds(db, scope, relevant.map((s) => s.id)), timings, 'hydrate'),
    loadPlanVectors(),
  ]));
  const bySpore = new Map(hydrated.filter((s) => s.status === 'active').map((s) => [s.id, s]));
  const sporeItems: InjectionItem[] = relevant.flatMap((s) => {
    const row = bySpore.get(s.id);
    return row === undefined ? [] : [sporeItem(row)];
  });
  counts.sporeHydrated = sporeItems.length;

  const byVector = new Map(planVectors.map((v) => [v.id, v.values]));
  const planBackground = planHits.map((h) => {
    const values = byVector.get(h.vector_id);
    const peers = values === undefined ? [] : planHits.flatMap((p) => {
      const other = byVector.get(p.vector_id);
      return p.vector_id === h.vector_id || other === undefined ? [] : [1 - cosineSimilarity(values, other)];
    });
    const stats = distributionStats(peers);
    return { id: h.record_id, similarity: h.score, alreadyInjected: !isLivePlan(h) || servedPlans.has(h.record_id),
      ...(peers.length === 0 ? {} : { neighborMean: stats.mean, neighborStd: stats.std }) };
  });
  const liveBackground = planBackground.filter((h) => planHits.some((p) => p.record_id === h.id && isLivePlan(p)));
  const planCandidates = selectRelevantPlans(liveBackground, {
    observeCalibration: (stage, n) => { counts.planCalibration = stage; counts.planQueryCandidates = n; },
    maxResults: Math.min(leaves.maxPerPrompt, MAX_PLANS_PER_PROMPT), referenceCandidates: planBackground, sporeCandidates,
    observe: (n) => { counts.planCalibrated = n.calibrated; counts.planScored = n.scored; counts.planProbable = n.probable; counts.planSeparated = n.separated; },
  });
  counts.planRelevant = planCandidates.length;
  const planRows = await duringInjection('hydrate_plans', counts, () => settledAll(planCandidates.map((h) => getPlan(db, scope, h.id, { summary: true }))), timings, 'hydrate');
  const livePlans = planRows.filter((row): row is PlanRow => row !== null && isLivePlan(row));
  const planItems: InjectionItem[] = livePlans.map(planItem);
  counts.planHydrated = planItems.length;

  const leadingSpores = Math.max(0, INJECTION_MIN_ITEMS - planItems.length);
  const ordered = [...sporeItems.slice(0, leadingSpores), ...planItems, ...sporeItems.slice(leadingSpores)];
  const served = itemsWithinBudget(ordered);
  counts.budgetKept = served.length;
  const judged: Judgement = { relevant: relevant.map((s) => s.id), current: new Set(bySpore.keys()), scoring };
  if (served.length === 0) return { skipped: counts.sporeHits > 0 && counts.sporeCalibrated < SPORE_MIN_CALIBRATION ? 'too_few_calibrated' : 'empty', counts, judged };
  const similarity = new Map([...sporeHits, ...planHits].map((h) => [h.record_id, h.score]));
  const scores = new Map([...relevant, ...planCandidates].map((s) => [s.id, { mp: s.mp, similarity: similarity.get(s.id) ?? 0 }]));
  return { skipped: null, counts, served, more: ordered.length > served.length, planRows: livePlans, scores, judged };
}

/** The most candidates a preview names as left out near the cut. */
export const PREVIEW_NEAR_CUT = 5;

/** Why a scored spore near the cut was not attached. */
export type LeftOutReason = 'over_budget' | 'not_current' | 'over_max_per_prompt' | 'weak_separation' | 'below_probability' | 'close_to_everything';

/** What a preview answers: the gate that closed or the items in order with their scores, the spores left out nearest the cut and the block's text. */
export interface PromptPreview {
  skipped: InjectionSkip | null;
  /** Who chose; null where a gate closed before anything was. */
  chosenBy: 'decision_model' | 'distance' | null;
  attached: Array<InjectionItem & { score: ItemScore | null }>;
  leftOut: Array<{ id: string; reason: LeftOutReason; mp: number; similarity: number }>;
  /** The notes a decision model judged, likeliest first, where it made the choice; null where the distances did. */
  judged: JudgedNotes['notes'] | null;
  /** The probability and separation an attached spore reached; null where nothing was scored or no spore was probable. */
  cut: { probability: number; separation: number | null } | null;
  context: string;
  counts: InjectionCounts;
}

/**
 * What one prompt's text would attach in this Project, by the selection the prompt hook runs, with no session: nothing
 * the session was served is excluded, and nothing is reserved or recorded as delivered.
 */
export async function previewPromptItems(
  db: RelationalStore,
  scope: ProjectKey,
  leaves: InjectionLeaves,
  capabilityOn: boolean,
  input: { prompt: string; now: number },
  resolveSemantic?: () => Promise<SemanticSearch | null>,
  timings?: ContextTimings,
  notes?: PromptNotes,
): Promise<PromptPreview> {
  const choice = await choosePromptItems(db, scope, leaves, capabilityOn, { ...input, sessionId: null }, resolveSemantic, timings, notes);
  const served = choice.skipped === null ? choice.served : [];
  const { judged } = choice;
  const scoring = judged?.scoring ?? null;
  const attachedIds = new Set(served.map((item) => item.id));
  const leftOut = judged === undefined || scoring === null ? [] : scoring.scored.filter((s) => !attachedIds.has(s.id)).slice(0, PREVIEW_NEAR_CUT)
    .map((s) => ({ id: s.id, mp: s.mp, similarity: s.similarity, reason: leftOutReason(s, judged, scoring) }));
  return {
    skipped: choice.skipped,
    chosenBy: choice.model !== undefined ? 'decision_model' : judged !== undefined ? 'distance' : null,
    attached: choice.skipped === null ? served.map((item) => ({ ...item, score: choice.scores.get(item.id) ?? null })) : [],
    leftOut,
    judged: choice.model?.notes ?? null,
    cut: scoring === null ? null : { probability: scoring.probability, separation: Number.isFinite(scoring.separation) ? scoring.separation : null },
    context: choice.skipped === null ? renderInjectionContext(served, choice.more) : '',
    counts: choice.counts,
  };
}

/** The rule a scored spore stopped at, in the order the selection applies them. */
function leftOutReason(spore: SporeScoring['scored'][number], choice: Pick<Judgement, 'relevant' | 'current'>, scoring: SporeScoring): LeftOutReason {
  if (choice.relevant.includes(spore.id)) return choice.current.has(spore.id) ? 'over_budget' : 'not_current';
  if (!spore.corpusProbable) return 'close_to_everything';
  if (spore.mp < scoring.probability) return 'below_probability';
  if (spore.separation < scoring.separation) return 'weak_separation';
  return 'over_max_per_prompt';
}
