/**
 * Notes for a prompt as a decision model chooses them: the notes and plans the project's search ranks first for the
 * prompt, each judged on whether knowing it would help with the work asked for. It judges where a person drives the
 * session; one that another session started opens with a line naming a file, which says nothing to judge a note by.
 */
import type { DecisionProvider } from '@goondocks/myco-shared/vocabulary';
import { SEARCH_QUERY_MAX_CHARS } from '@goondocks/myco-shared/search-types';
import { planOpenings, type PlanOpeningRow } from '../db/plans/detail.js';
import type { DecisionRecord } from '../db/decision/records.js';
import { servedAmong } from '../db/context/served-items.js';
import { drivenByPerson } from '../db/sessions/family-relations.js';
import { listSporesByIds } from '../db/spores/records.js';
import type { embedding_SemanticSearch as SemanticSearch } from '../read/catalog/embedding.js';
import type { ProjectKey } from '../read/scope.js';
import { classify, emit } from '../telemetry.js';
import type { ContextTimings, ContextTimingStage } from './context-timing.js';
import { readyToAsk, type DecisionEnv } from './decision/decisions.js';
import { DECISION_QUESTIONS, decisionThreshold } from './decision/questions.js';
import { EmbeddingUnavailable } from './embedding/provider.js';
import { isLivePlan, planItem, sporeItem, type InjectionItem } from './injection.js';
import { rankedKnowledge } from './search.js';

/** The most notes a decision model's choice attaches, as it was tested. */
const MAX_JUDGED_NOTES = 2;
/** How much of a note's text is read to judge it: more than is sent, so a secret across the cut is recognised first. */
const NOTE_SOURCE_CHARS = 8_000;

/** One note a decision model judged: its place in the search from 0, and how likely it is to help. */
export interface JudgedNote { item: InjectionItem; was: number; likely: number }
export interface JudgedNotes {
  /** The model that judged; null where search found no note to ask about. */
  by: { provider: DecisionProvider; model: string } | null;
  /** Every note judged, likeliest first. */
  notes: JudgedNote[];
  /** The ones likely enough to attach, best first. */
  chosen: InjectionItem[];
  plans: PlanOpeningRow[];
}

export interface PromptNotes {
  /** The choice for one prompt, which is final however little it holds; null where the choice is not a decision model's to make, or none answered in time. */
  judge(input: { sessionId: string | null; prompt: string; now: number; max: number }, semantic: SemanticSearch, timings?: ContextTimings): Promise<JudgedNotes | null>;
  /** Keeps a judgement for people to call right or wrong; absent where nothing is kept. */
  keep?(judged: JudgedNotes, prompt: { sessionId: string; promptId: string | null; attached: readonly InjectionItem[] }, now: number): void;
}

/** The prompt as a search takes it: on one line, from its start. */
const queryOf = (prompt: string): string => prompt.replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, SEARCH_QUERY_MAX_CHARS);

/** `record` stores what was judged; without it nothing is kept. */
export function promptNotes(env: DecisionEnv, scope: ProjectKey, record?: (record: DecisionRecord, now: number) => void): PromptNotes {
  const judge: PromptNotes['judge'] = async ({ sessionId, prompt, now, max }, semantic, timings) => {
    const timed = async <T>(stage: ContextTimingStage, work: () => Promise<T>): Promise<T> => {
      const startedAt = performance.now();
      try { return await work(); } finally { timings?.record(stage, performance.now() - startedAt); }
    };
    // Read first, so a prompt no decision model judges costs no second search.
    const [driven, ask] = await Promise.all([sessionId === null || drivenByPerson(env.db, scope.projectId, sessionId), readyToAsk(env, 'prompt_notes', now)]);
    if (!driven || ask === null) return null;

    const { items, plans } = await timed('search', async () => {
      const query = queryOf(prompt);
      // Started here, beside the words; the search waits for the same one.
      semantic.provider.embed(query).catch(() => undefined);
      const ranked = await rankedKnowledge(env.db, scope, semantic, query);
      const served = sessionId === null || ranked.length === 0 ? null
        : await servedAmong(env.db, { project: scope.projectId, session: sessionId, now, candidates: ranked.map(({ kind, id }) => [kind, id] as const) });
      const named = ranked.filter(({ kind, id }) => !(kind === 'spore' ? served?.spores : served?.plans)?.has(id)).slice(0, DECISION_QUESTIONS.prompt_notes.maxItems);
      const idsOf = (wanted: InjectionItem['kind']) => named.flatMap(({ kind, id }) => kind === wanted ? [id] : []);
      const [spores, openings] = await Promise.all([listSporesByIds(env.db, scope, idsOf('spore')), planOpenings(env.db, scope.projectId, idsOf('plan'), NOTE_SOURCE_CHARS)]);
      const plans = openings.filter(isLivePlan);
      const found = new Map([
        ...spores.filter(({ status }) => status === 'active').map((row) => [`spore ${row.id}`, { item: sporeItem(row), line: row.agentLine ?? '', body: row.content }] as const),
        ...plans.map((row) => [`plan ${row.plan_key}`, { item: planItem({ planKey: row.plan_key, status: row.status, title: row.title }), line: row.title ?? '', body: row.opening ?? '' }] as const),
      ]);
      const items = named.flatMap(({ kind, id }) => found.get(`${kind} ${id}`) ?? []).filter(({ line, body }) => `${line}${body}`.trim() !== '');
      return { items, plans };
    });
    if (items.length === 0) return { by: null, notes: [], chosen: [], plans };

    const answer = await timed('judge', () => ask({ use: 'prompt_notes', subject: prompt, items: items.map(({ line, body }) => ({ line, body: body.slice(0, NOTE_SOURCE_CHARS) })) }));
    const yes = answer.kind === 'answered' ? decisionThreshold('prompt_notes', answer.provider) : undefined;
    if (answer.kind !== 'answered' || yes === undefined) return null;
    const notes = answer.probabilities.map((likely, was) => ({ item: items[was]!.item, was, likely })).sort((a, b) => b.likely - a.likely || a.was - b.was);
    return { by: { provider: answer.provider, model: answer.model }, notes, plans,
      chosen: notes.filter(({ likely }) => likely >= yes).slice(0, Math.min(MAX_JUDGED_NOTES, max)).map(({ item }) => item) };
  };
  return {
    // The other choice is already in hand, so a failure here costs the prompt nothing.
    judge: (...asked) => judge(...asked).catch((error: unknown) => {
      if (!(error instanceof EmbeddingUnavailable)) emit({ kind: 'prompt_notes_unjudged', projectId: scope.projectId, error: classify(error) });
      return null;
    }),
    // Each note judged, how likely it was and whether it was attached, under the prompt's own names and none of its text.
    keep: record && (({ by, notes }, { sessionId, promptId, attached }, now) => {
      if (by === null) return;
      record({ id: crypto.randomUUID(), use: 'prompt_notes', ...by, question: null, subject: JSON.stringify([sessionId, promptId]), acted: attached.length > 0,
        items: notes.map(({ item, was, likely }) => ({ kind: item.kind, id: item.id, was, likely, attached: attached.includes(item) })) }, now);
    }),
  };
}
