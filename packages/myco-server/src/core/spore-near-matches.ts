/**
 * The active spores closest to one just saved, as its writer needs them to see a lesson already held: each with what
 * supersede and consolidate ask for, so the writer acts in the same pass without a counted full read.
 *
 * Semantic neighbours come first where the Deployment has a provider. A bounded word search over the Project's active
 * spores sharing the line's words fills the rest. A spore that shares words and has no vector yet is answered beside
 * them, since the semantic search cannot have ranked it: a lesson saved a moment ago is still seen.
 */
import type { ServerEnv } from './adapters.js';
import { askDecision, recordDecision } from './decision/decisions.js';
import { decisionThreshold } from './decision/questions.js';
import { embedding_semanticSearch as semanticSearch } from '../read/catalog/embedding.js';
import type { ProjectKey } from '../read/scope.js';
import { sporesSharingWords } from './search.js';
import { resolveSemanticSearch } from './semantic-search.js';
import { SPORE_PREVIEW_CHARS } from './spores.js';
import { listSporesByIds } from '../db/spores/records.js';

/** The neighbours a learning run's save answers with, to curate among. */
const NEAR_MATCH_LIMIT = 5;
/** The neighbours any other save answers with: an earlier spore of the same lesson was among the nearest three for 17 of 17 measured pairs. */
export const SAVE_NEAR_MATCHES = 3;
/** The matching spores the word search ranks after common-word admission. */
const NEAR_MATCH_WINDOW = 100;
/** The longest words of a spore's line a word search reads. */
const MATCH_WORDS = 8;
/** The spores with no vector yet answered beside the closest. */
const UNRANKED_LIMIT = 2;
/** Words shorter than this name nothing a neighbour would share. */
const MATCH_WORD_MIN_CHARS = 4;

/** One neighbour: enough to supersede it or consolidate it, and to judge whether to. */
interface NearMatch {
  id: string; revision: number; observation_type: string; agent_line: string;
  /** Whether a decision model judged it to hold the same lesson; absent where none answered. */
  same_lesson?: boolean;
}

/** What a save is told of its neighbours: the closest found, and whether every search for them ran. */
export interface NearMatches { matches: NearMatch[]; searched: boolean }

/** The neighbours by meaning; none where the Deployment has no provider, null where the search failed. */
async function semanticNeighbours(env: ServerEnv, scope: ProjectKey, line: string, limit: number): Promise<string[] | null> {
  try {
    const semantic = await resolveSemanticSearch(env);
    if (semantic === null) return [];
    return (await semanticSearch(env.db, scope, semantic, ['spore'], { query: line, status: 'active' }, limit + 1)).hits.map((hit) => hit.id);
  } catch { return null; }
}

/** The line's longest words, which name what it is about. */
function matchWords(line: string): string[] {
  return [...new Set(line.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].filter((word) => word.length >= MATCH_WORD_MIN_CHARS)
    .sort((a, b) => b.length - a.length).slice(0, MATCH_WORDS);
}

/** How much of a spore is read to compare it: more than is sent, so a secret across the cut is recognised first. */
const LESSON_SOURCE_CHARS = 8_000;
export const lesson = ({ line, content }: { line: string | null; content: string }): string => `${line ?? ''}\n${content}`.slice(0, LESSON_SOURCE_CHARS);

/** Whether each neighbour holds the saved spore's lesson, in order; empty where no decision model answers. The save has landed, so a failure here only leaves its answer unjudged. */
async function sameLesson(env: ServerEnv, scope: ProjectKey, saved: { id: string; line: string; content: string }, near: readonly { id: string; agentLine: string | null; content: string }[], now: number): Promise<boolean[]> {
  if (near.length === 0) return [];
  try {
    const answer = await askDecision(env, { use: 'same_lesson', subject: lesson(saved), items: near.map((row) => lesson({ line: row.agentLine, content: row.content })) }, now);
    const yes = answer.kind === 'answered' ? decisionThreshold('same_lesson', answer.provider) : undefined;
    if (answer.kind !== 'answered' || yes === undefined) return [];
    const items = answer.probabilities.map((likely, was) => ({ kind: 'spore' as const, id: near[was]!.id, was, likely }));
    await recordDecision(env, scope, { id: crypto.randomUUID(), use: 'same_lesson', provider: answer.provider, model: answer.model, question: null, subject: saved.id, items, acted: answer.probabilities.some((likely) => likely >= yes) }, now);
    return answer.probabilities.map((probability) => probability >= yes);
  } catch { return []; }
}

/** The closest active spores to a saved one, closest first. The spore has landed and its id must still reach the writer, so a search that fails is told of beside what was found, and never fails the save. */
export async function nearSpores(env: ServerEnv, scope: ProjectKey, saved: { id: string; line: string; content: string }, now: number, limit = NEAR_MATCH_LIMIT): Promise<NearMatches> {
  const { id: savedId, line } = saved;
  try {
    const meaning = await semanticNeighbours(env, scope, line, limit);
    const close = (meaning ?? []).filter((id) => id !== savedId);
    const words = (await sporesSharingWords(env, scope, matchWords(line), { limit: limit + 1, window: NEAR_MATCH_WINDOW })).filter((id) => id !== savedId);
    const rows = new Map((await listSporesByIds(env.db, scope, [...new Set([...close, ...words])])).map((row) => [row.id, row]));
    const unranked = words.filter((id) => rows.get(id)?.embedded === 0).slice(0, UNRANKED_LIMIT);
    const ids = [...new Set([...[...new Set([...close, ...words])].slice(0, limit), ...unranked])];
    const near = ids.flatMap((id) => { const row = rows.get(id); return row === undefined || row.status !== 'active' ? [] : [row]; });
    const same = await sameLesson(env, scope, saved, near, now);
    const matches = near.map((row, index) => {
      const judged = same[index];
      return { id: row.id, revision: row.revision, observation_type: row.observationType,
        agent_line: row.agentLine ?? row.content.replace(/\s+/g, ' ').trim().slice(0, SPORE_PREVIEW_CHARS), ...(judged === undefined ? {} : { same_lesson: judged }) };
    });
    return { matches, searched: meaning !== null };
  } catch { return { matches: [], searched: false }; }
}
