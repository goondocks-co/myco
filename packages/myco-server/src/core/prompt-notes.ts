/**
 * Notes for a prompt as a decision model chooses them: the notes and plans the project's search ranks first for the
 * prompt, each judged on whether knowing it would help with the work asked for. It judges where a person drives the
 * session; one that another session started opens with a line naming a file, which says nothing to judge a note by.
 */
import type { DecisionProvider } from '@goondocks/myco-shared/vocabulary';
import { SEARCH_QUERY_MAX_CHARS } from '@goondocks/myco-shared/search-types';
import { planOpenings, type PlanOpeningRow } from '../db/plans/detail.js';
import type { ServerEnv } from './adapters.js';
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
/** How long a prompt waits for the whole choice where the one by distance is ready: the hook of an agent that takes no late answer waits 1.5 s, its trip included. */
const CHOICE_WAIT_MS = 1_200;
/**
 * How much longer it waits once a choice by distance that took more than that is ready. The model behind the vectors or
 * the index is slow then, a second or more for each, and most agents take the answer with their next tool call.
 */
const SLOW_CHOICE_WAIT_MS = 1_000;
/** How much of a note's text is read to judge it: more than is sent, so a secret across the cut is recognised first. */
const NOTE_SOURCE_CHARS = 8_000;

/** One note a decision model judged: its place in the search from 0, and how likely it is to help. */
export interface JudgedNote { item: InjectionItem; was: number; likely: number }
export interface JudgedNotes {
  /** The model that judged. */
  by: { provider: DecisionProvider; model: string };
  /** Every note judged, likeliest first. */
  notes: JudgedNote[];
  /** The ones likely enough to attach, best first. */
  chosen: InjectionItem[];
  plans: PlanOpeningRow[];
}

export interface PromptNotes {
  /**
   * The choice for one prompt, which is final however little it holds; null where the choice is not a decision model's to
   * make, search found nothing to judge or none answered, and `late` where it was not ready in time. `otherwise` is the
   * choice made without it, which decides how long this one is waited for.
   */
  judge(input: { sessionId: string | null; prompt: string; now: number; max: number }, semantic: SemanticSearch, otherwise: Promise<unknown>, timings?: ContextTimings): Promise<JudgedNotes | 'late' | null>;
  /** Keeps a judgement for people to call right or wrong; absent where nothing is kept. */
  keep?(judged: JudgedNotes, prompt: { sessionId: string; promptId: string | null; attached: readonly InjectionItem[] }, now: number): void;
}

/** The prompt as a search takes it: on one line, from its start. */
const queryOf = (prompt: string): string => prompt.replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, SEARCH_QUERY_MAX_CHARS);

/** Resolves after `ms`, by the platform's own signal. */
const after = (ms: number): Promise<void> => new Promise((resolve) => { AbortSignal.timeout(ms).addEventListener('abort', () => resolve(), { once: true }); });

/** What `work` answers in the time a prompt waits for it, else `late`. */
function inTime<T>(work: Promise<T>, otherwise: Promise<unknown>): Promise<T | 'late'> {
  let ready = false;
  const other = otherwise.catch(() => undefined).then(() => { ready = true; });
  const late = async (): Promise<'late'> => {
    await after(CHOICE_WAIT_MS);
    if (!ready) { await other; await after(SLOW_CHOICE_WAIT_MS); }
    return 'late';
  };
  return Promise.race([work, late()]);
}

/** `record` stores what was judged; without it nothing is kept. */
export function promptNotes(env: DecisionEnv & Pick<ServerEnv, 'afterResponse'>, scope: ProjectKey, record?: (record: DecisionRecord, now: number) => void): PromptNotes {
  /** The prompt has the other choice in hand, so a failure here costs it nothing. */
  const unjudged = (error: unknown): null => {
    if (!(error instanceof EmbeddingUnavailable)) emit({ kind: 'prompt_notes_unjudged', projectId: scope.projectId, error: classify(error) });
    return null;
  };
  const judge = async ({ sessionId, prompt, now, max }: Parameters<PromptNotes['judge']>[0], semantic: SemanticSearch, waiting: () => boolean, timings?: ContextTimings): Promise<JudgedNotes | null> => {
    const timed = async <T>(stage: ContextTimingStage, work: () => Promise<T>): Promise<T> => {
      const startedAt = performance.now();
      try { return await work(); } finally { timings?.record(stage, performance.now() - startedAt); }
    };
    // Read first, so a prompt no decision model judges costs no second search.
    const [driven, ask] = await Promise.all([sessionId === null || drivenByPerson(env.db, scope.projectId, sessionId), readyToAsk(env, 'prompt_notes', now)]);
    const query = queryOf(prompt);
    if (!driven || ask === null || query === '') return null;

    const { items, plans } = await timed('search', async () => {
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
    if (items.length === 0 || !waiting()) return null;

    // The question runs on past the prompt's wait, so its model is held, or let back in, by how it really answers.
    const asked = ask({ use: 'prompt_notes', subject: prompt, items: items.map(({ line, body }) => ({ line, body: body.slice(0, NOTE_SOURCE_CHARS) })) }).catch(unjudged);
    env.afterResponse(async () => { await asked; });
    const answer = await timed('judge', () => asked);
    const yes = answer?.kind === 'answered' ? decisionThreshold('prompt_notes', answer.provider) : undefined;
    if (answer?.kind !== 'answered' || yes === undefined) return null;
    const notes = answer.probabilities.map((likely, was) => ({ item: items[was]!.item, was, likely })).sort((a, b) => b.likely - a.likely || a.was - b.was);
    return { by: { provider: answer.provider, model: answer.model }, notes, plans,
      chosen: notes.filter(({ likely }) => likely >= yes).slice(0, Math.min(MAX_JUDGED_NOTES, max)).map(({ item }) => item) };
  };
  return {
    judge: async (input, semantic, otherwise, timings) => {
      let waiting = true;
      try { return await inTime(judge(input, semantic, () => waiting, timings).catch(unjudged), otherwise); } finally { waiting = false; }
    },
    // Each note judged, how likely it was and whether it was attached, under the prompt's own names and none of its text.
    keep: record && (({ by, notes }, { sessionId, promptId, attached }, now) => {
      record({ id: crypto.randomUUID(), use: 'prompt_notes', ...by, question: null, subject: JSON.stringify([sessionId, promptId]), acted: attached.length > 0,
        items: notes.map(({ item, was, likely }) => ({ kind: item.kind, id: item.id, was, likely, attached: attached.includes(item) })) }, now);
    }),
  };
}
