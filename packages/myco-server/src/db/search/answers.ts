import type { RelationalStore } from '../../core/adapters.js';
import type { ProjectKey } from '../../read/scope.js';
import { DEFAULT_SEARCH_PLAN_SQL } from '../plans/resolution.js';
import { planStatus } from '@goondocks/myco-shared/member-protocol';
import { notTombstonedSql } from '../session-read-model.js';
import { read, rows } from '../index.js';
import { sporeOpeningSql } from './spore-opening.js';

/** A note a question may be answered by, as it stands: its line and the opening of its text. */
export interface AnswerSpore { id: string; current: number; line: string | null; opening: string }
const spores = read<[project: string, ids: string], AnswerSpore>({ name: 'searchAnswers.spores',
  sql: `SELECT s.id,s.status='active' AS current,s.agent_line AS line,${sporeOpeningSql('s.content')} AS opening
    FROM json_each(?2) j CROSS JOIN spores s ON s.project_id=?1 AND s.id=j.value` });
export const answerSpores = (db: RelationalStore, { projectId }: ProjectKey, ids: readonly string[]) =>
  ids.length === 0 ? Promise.resolve([]) : rows(db, spores.bind(projectId, JSON.stringify(ids)));

/** A plan a question may be answered by: whether a search lists it as it stands, the plan that replaced it, and its headings as a search reads them. */
export interface AnswerPlan { id: string; current: number; title: string | null; replacement: string | null; headings: string }
const plans = read<[project: string, ids: string], AnswerPlan>({ name: 'searchAnswers.plans',
  sql: `SELECT p.plan_key AS id,p.status IN (${DEFAULT_SEARCH_PLAN_SQL}) AS current,p.title,CASE WHEN p.status='${planStatus.key.abandoned}' THEN p.superseded_by END AS replacement,
      (SELECT json_group_array(DISTINCT d.section_heading) FROM search_documents d WHERE d.project_id=p.project_id AND d.section_plan=p.plan_key) AS headings
    FROM json_each(?2) j CROSS JOIN plans p ON p.project_id=?1 AND p.plan_key=j.value WHERE ${notTombstonedSql('p')}` });
export const answerPlans = (db: RelationalStore, { projectId }: ProjectKey, ids: readonly string[]) =>
  ids.length === 0 ? Promise.resolve([]) : rows(db, plans.bind(projectId, JSON.stringify(ids)));
