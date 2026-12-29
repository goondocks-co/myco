import type { SearchAnswerKind } from '@goondocks/myco-shared/search-check';
import type { SearchAcrossResult } from '@goondocks/myco-shared/search-types';
import { answerPlans, answerSpores, type AnswerPlan, type AnswerSpore } from '../db/search/answers.js';
import type { StoredAnswer } from '../db/search/questions.js';
import { listSupersedingSporeIdsOf } from '../db/spores/edges.js';
import { sha256Hex } from '../hash.js';
import type { ProjectKey } from '../read/scope.js';
import type { RelationalStore } from './adapters.js';
import { sporeLine } from './spore-line.js';

/** What answers a question now. A null `section` is the whole note or plan. */
export interface CurrentAnswer { kind: SearchAnswerKind; id: string; title: string; section: string | null }

/** How many replacements in a row are followed. A longer line counts as ended, so one answer cannot spend a wake's whole budget. */
const REPLACEMENTS_FOLLOWED = 20;

/** Every record reached from `ids` through `next`, each read once, so records that replace each other end the walk. */
async function reached<Row extends { id: string }>(ids: readonly string[], load: (ids: readonly string[]) => Promise<Row[]>, next: (rows: readonly Row[]) => Promise<Iterable<string>>): Promise<Map<string, Row>> {
  const held = new Map<string, Row>();
  const seen = new Set(ids);
  let wanted = [...seen];
  for (let step = 0; step <= REPLACEMENTS_FOLLOWED && wanted.length > 0; step += 1) {
    const found = await load(wanted);
    for (const row of found) held.set(row.id, row);
    wanted = [...new Set(await next(found))].filter((id) => !seen.has(id));
    for (const id of wanted) seen.add(id);
  }
  return held;
}

/** The first current record from `id`, trying the newest replacement first at every step; null where every line of them ends. */
function currentFrom<Row extends { current: number }>(id: string, held: ReadonlyMap<string, Row>, replacements: (id: string) => readonly string[]): Row | null {
  const seen = new Set<string>();
  const waiting = [id];
  while (waiting.length > 0) {
    const at = waiting.pop()!;
    if (seen.has(at)) continue;
    seen.add(at);
    const row = held.get(at);
    if (row?.current === 1) return row;
    if (row !== undefined) waiting.push(...[...replacements(at)].reverse());
  }
  return null;
}

/** What each stored answer is now, through every replacement; null for one that ended without any, was erased, or whose section its plan no longer has. */
export async function currentAnswers(db: RelationalStore, key: ProjectKey, answers: readonly StoredAnswer[]): Promise<(CurrentAnswer | null)[]> {
  const named = (kind: SearchAnswerKind) => [...new Set(answers.filter((answer) => answer.answer_kind === kind).map((answer) => answer.answer_id))];
  const successors = new Map<string, readonly string[]>();
  const spores = await reached<AnswerSpore>(named('spore'), (ids) => answerSpores(db, key, ids), async (rows) => {
    const replaced = await listSupersedingSporeIdsOf(db, key, rows.filter((row) => row.current === 0).map((row) => row.id));
    for (const [id, by] of replaced) successors.set(id, by);
    return [...replaced.values()].flat();
  });
  const plans = await reached<AnswerPlan>(named('plan'), (ids) => answerPlans(db, key, ids), async (rows) => rows.flatMap((row) => row.current === 0 && row.replacement !== null ? [row.replacement] : []));
  const headings = new Map<string, string[]>();
  return Promise.all(answers.map(async ({ answer_kind: kind, answer_id: id, answer_section: digest }): Promise<CurrentAnswer | null> => {
    if (kind === 'spore') {
      const spore = currentFrom(id, spores, (at) => successors.get(at) ?? []);
      return spore && { kind, id: spore.id, title: sporeLine(spore.line, spore.opening, 'A spore'), section: null };
    }
    const plan = currentFrom(id, plans, (at) => { const by = plans.get(at)?.replacement; return by == null ? [] : [by]; });
    if (plan === null) return null;
    const title = plan.title?.trim() || 'A plan';
    if (digest === null) return { kind, id: plan.id, title, section: null };
    if (!headings.has(plan.id)) headings.set(plan.id, JSON.parse(plan.headings) as string[]);
    for (const heading of headings.get(plan.id)!) if (await sha256Hex(heading) === digest) return { kind, id: plan.id, title, section: heading };
    return null;
  }));
}

export type AnswerChoice = { answer: StoredAnswer } | 'absent' | 'section_required';
/** The answer a person or agent names, as it is stored: only one a search can list now, and one section of a plan that has any. */
export async function chosenAnswer(db: RelationalStore, key: ProjectKey, { kind, id, section }: { kind: SearchAnswerKind; id: string; section: string | null }): Promise<AnswerChoice> {
  if (kind === 'spore') return (await answerSpores(db, key, [id]))[0]?.current === 1 ? { answer: { answer_kind: kind, answer_id: id, answer_section: null } } : 'absent';
  const [plan] = await answerPlans(db, key, [id]);
  if (plan?.current !== 1) return 'absent';
  const headings = JSON.parse(plan.headings) as string[];
  if (section === null) return headings.length === 0 ? { answer: { answer_kind: kind, answer_id: id, answer_section: null } } : 'section_required';
  return headings.includes(section) ? { answer: { answer_kind: kind, answer_id: id, answer_section: await sha256Hex(section) } } : 'absent';
}

/** The headings of one current plan a question may be answered by; null for one a search does not list. */
export async function planHeadings(db: RelationalStore, key: ProjectKey, id: string): Promise<string[] | null> {
  const [plan] = await answerPlans(db, key, [id]);
  return plan?.current === 1 ? JSON.parse(plan.headings) as string[] : null;
}

/** Where a search lists `answer`, from 1 among its notes and plan sections; null where it does not. */
export function placeOf(hits: readonly Pick<SearchAcrossResult, 'type' | 'id' | 'section'>[], answer: CurrentAnswer): number | null {
  const at = hits.filter((hit) => hit.type === 'spore' || hit.type === 'plan')
    .findIndex((hit) => hit.type === answer.kind && hit.id === answer.id && (answer.section === null || hit.section?.heading === answer.section));
  return at === -1 ? null : at + 1;
}
