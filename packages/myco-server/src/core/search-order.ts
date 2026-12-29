import { askDecision, recordDecision, type DecisionEnv } from './decision/decisions.js';
import { decisionIsOn } from './decision/switches.js';
import { passagesOf, type PageInput } from './search-hits.js';
import type { RankedWindow } from './search-ranking.js';
import { DECISION_QUESTIONS } from './decision/questions.js';

/**
 * The weight of a decision model's order against the search's own, and how fast a place loses worth, as measured: over 113
 * questions with a known answer, the first result was right 62 times against 49, and 55 against 36 where only words matched.
 */
const MODEL_WEIGHT = 0.75;
const PLACE_OFFSET = 61;

/** The places of `likely`'s results, given in the search's own order, as a decision model's answer reorders them. */
export function placedByModel(likely: readonly number[]): number[] {
  const byModel = likely.map((_, was) => was).sort((a, b) => likely[b]! - likely[a]! || a - b);
  const worth = new Map(byModel.map((was, place) => [was, (1 - MODEL_WEIGHT) / (PLACE_OFFSET + was) + MODEL_WEIGHT / (PLACE_OFFSET + place)]));
  return byModel.sort((a, b) => worth.get(b)! - worth.get(a)! || a - b);
}

/** Puts first the results most likely to answer the question, and says whether that moved any. With no answer from a decision model the order stays as it was. */
export async function bestFirst(env: DecisionEnv, input: PageInput, window: Pick<RankedWindow, 'entries' | 'scores'>,
  { question, now, kept }: { question: string; now: number; /** Whether the decision is listed for people to judge. */ kept: boolean }): Promise<boolean> {
  const first = window.entries.slice(0, DECISION_QUESTIONS.search_order.maxItems), [projectId, another] = input.projects;
  // A decision is listed under the one Project it was made in, so nothing is asked across several.
  if (projectId === undefined || another !== undefined) return false;
  // Read before the passages are, so a search with this decision off costs no more than it did.
  if (first.length < 2 || !await decisionIsOn(env, 'search_order')) return false;
  const passages = await passagesOf(input, first);
  const asked = first.flatMap((entry, place) => passages[place] ? [{ entry, place, passage: passages[place] }] : []);
  if (asked.length < 2) return false;
  // A search only reads, and asking records what it cost: while writes are held the results still come, in the search's own order.
  const answer = await askDecision(env, { use: 'search_order', subject: question, items: asked.map(({ passage }) => passage.text) }, now)
    .catch(() => ({ kind: 'unanswered' as const }));
  if (answer.kind !== 'answered') return false;
  const judged = asked.slice(0, answer.probabilities.length).map((row, was) => ({ ...row, was, likely: answer.probabilities[was]! }));
  const ordered = placedByModel(answer.probabilities).map((was) => judged[was]!);
  const scores = judged.map(({ entry }) => window.scores.get(entry.id) ?? 0).sort((a, b) => b - a);
  ordered.forEach(({ entry }, index) => {
    window.entries[judged[index]!.place] = entry;
    window.scores.set(entry.id, scores[index]!);
  });
  const moved = ordered.some(({ was }, index) => was !== index);
  if (!kept) return moved;
  const record = { id: crypto.randomUUID(), use: 'search_order', provider: answer.provider, model: answer.model, question: answer.subject, subject: null,
    items: ordered.map(({ passage, was, likely }) => ({ ...passage.record, was, likely })), acted: ordered[0]!.was !== 0 } as const;
  await recordDecision(env, { projectId }, record, now);
  return moved;
}
