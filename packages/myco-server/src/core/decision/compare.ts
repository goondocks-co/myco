/**
 * The decisions a person called right or wrong, asked again of one provider with what their records say now, before a
 * switch to it. A decision whose records are gone is passed over. Nothing is changed: only what it cost is recorded.
 */
import type { DecisionComparison } from '@goondocks/myco-shared/decision-contract';
import type { DecisionProvider } from '@goondocks/myco-shared/vocabulary';
import { decisionTests, type DecisionItemRecord } from '../../db/decision/records.js';
import { listSporesByIds } from '../../db/spores/records.js';
import { passagesNow } from '../search-hits.js';
import { placedByModel } from '../search-order.js';
import { lesson } from '../spore-near-matches.js';
import { askDecision, type DecisionEnv } from './decisions.js';
import { DECISION_MODELS, decisionThreshold } from './questions.js';

/** The decisions one request asks again; the answer's `before` continues them. */
const COMPARED_AT_ONCE = 5;

type Test = Awaited<ReturnType<typeof decisionTests>>[number];

/** The question a decision asked, with what its records say now, items in the order they were asked; null where one is gone. */
async function questionOf(env: DecisionEnv, { project_id: projectId, use, question, subject, items }: Test): Promise<{ use: 'search_order' | 'same_lesson'; subject: string; items: string[]; asked: DecisionItemRecord[] } | null> {
  const asked = [...items].sort((a, b) => a.was - b.was);
  if (use === 'search_order' && question !== null) {
    const texts = await passagesNow(env.db, projectId, asked.flatMap(({ kind, id, doc }) => doc === undefined ? [] : [{ kind, id, doc }]));
    const said = asked.flatMap(({ doc }) => (doc === undefined ? undefined : texts.get(doc)) || []);
    return said.length === asked.length ? { use, subject: question, items: said, asked } : null;
  }
  if (use !== 'same_lesson' || subject === null) return null;
  const spores = new Map((await listSporesByIds(env.db, { projectId }, [subject, ...asked.map(({ id }) => id)])).map((row) => [row.id, lesson({ line: row.agentLine, content: row.content })]));
  const said = [subject, ...asked.map(({ id }) => id)].flatMap((id) => spores.get(id)?.trim() ? [spores.get(id)!] : []);
  return said.length === asked.length + 1 ? { use, subject: said[0]!, items: said.slice(1), asked } : null;
}

export async function compareDecisions(env: DecisionEnv, provider: DecisionProvider, before: { at: number; id: string } | null, now: number): Promise<DecisionComparison> {
  const found = await decisionTests(env.db, before, COMPARED_AT_ONCE + 1), tests = found.slice(0, COMPARED_AT_ONCE), last = tests.at(-1);
  const compared: DecisionComparison = { model: DECISION_MODELS[provider].model, asked: 0, right: 0, wasRight: 0, unanswered: null, before: found.length > COMPARED_AT_ONCE && last !== undefined ? `${last.decided_at}:${last.id}` : null };
  for (const test of tests) {
    const question = await questionOf(env, test);
    if (question === null) continue;
    const answer = await askDecision(env, question, now, provider);
    if (answer.kind === 'refused') continue;
    if (answer.kind === 'unanswered') return { ...compared, unanswered: answer.reason, before: null };
    const right = question.use === 'search_order'
      ? question.asked[placedByModel(answer.probabilities)[0]!] === test.items[test.verdict === 'right' ? 0 : test.pick!]
      : answer.probabilities.some((likely) => likely >= (decisionThreshold('same_lesson', provider) ?? 1)) === ((test.acted === 1) === (test.verdict === 'right'));
    compared.asked += 1;
    compared.right += Number(right);
    compared.wasRight += Number(test.verdict === 'right');
  }
  return compared;
}
