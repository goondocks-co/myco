import { supersededColumnsSql } from './resolution.js';
import type { RelationalStore } from '../../core/adapters.js';
import { notTombstonedSql } from '../session-read-model.js';
import type { AdmittedProjects, ProjectKey } from '../../read/scope.js';
import { read, readSet, type BindValue, type Bound } from '../index.js';
import { admittedPageSql, bindNamed, namedStatement, seekBefore } from '../auth/admitted-page.js';
import { admittedProjectsBinds } from '../auth/visibility.js';

/**
 * Plan lists: a plan's metadata, its stored preview and progress, and never its body, which only the plan's own read
 * answers. Each walks an index in its own order and starts a later page after the last row's key:
 * - one session, newest or oldest edit first, by `(updated_at, plan_key)` on the session index;
 * - one or more admitted Projects, newest edit first, by `(updated_at, project_id, plan_key)`: each Project seeks its
 *   own next plans on its own index, with a status on that status's index, and the page merges them.
 */

/** A listed plan as stored: metadata, with progress null until the plan's metadata has been derived. */
export interface PlanListRow {
  project_id: string;
  plan_key: string;
  session_id: string;
  prompt_id: string | null;
  title: string | null;
  status: string;
  origin_path: string | null;
  updated_by: string | null;
  created_at: number;
  updated_at: number;
  preview: string | null;
  progress_done: number | null;
  progress_total: number | null;
  /** The later plan an abandoned plan was superseded by, and its title; null for every other plan. */
  superseded_by: string | null;
  superseded_by_title: string | null;
}

/** The key a page starts after: the edit instant and the plan, and across Projects the Project between them. */
export interface PlanPageKey { updatedAt: number; projectId?: string; planKey: string }

const PLAN_LIST_COLUMNS = `p.project_id,p.plan_key,p.session_id,p.prompt_id,p.title,p.status,p.origin_path,p.updated_by,p.created_at,p.updated_at,
  m.preview,m.progress_done,m.progress_total,${supersededColumnsSql('p')}`;
const FROM = (index: string) => `FROM plans p INDEXED BY ${index} LEFT JOIN plan_metadata m ON m.project_id=p.project_id AND m.plan_key=p.plan_key`;
const SHOWN = notTombstonedSql('p');
const IN_PROJECT_ORDER = 'ORDER BY p.updated_at DESC,p.plan_key DESC';
/** The earliest edit instant bounds the walk; none starts from the earliest. */
const since = (slot: string) => `p.updated_at>=COALESCE(${slot},${Number.MIN_SAFE_INTEGER})`;

/**
 * Every admitted Project's next plans along its own index, newest edit first, merged by the edit, the Project and the
 * plan: one statement for one Project and for every Project, optionally under one status and from an earliest edit.
 */
const admittedPages = (status: boolean, after: boolean) => {
  const conditions = ['p.project_id=v.project_id', since('{since}'), ...(status ? ['p.status={status}'] : []), SHOWN];
  if (after) conditions.push(seekBefore('p.updated_at', '{at}', '{afterProject}'),
    '(p.updated_at<{at} OR (p.updated_at={at} AND (v.project_id<{afterProject} OR (v.project_id={afterProject} AND p.plan_key<{afterKey}))))');
  return namedStatement<PlanListRow>(`planPages.admitted${status ? 'Status' : ''}${after ? 'After' : ''}`, admittedPageSql({
    v: { every: '{every}', named: '{named}', archived: false },
    keys: [['p.updated_at', 'k_at'], ['p.plan_key', 'k_id']],
    seek: `FROM plans p INDEXED BY ${status ? 'idx_plans_project_status_updated' : 'idx_plans_project_updated'} WHERE ${conditions.join(' AND ')}`,
    within: 'p.updated_at DESC,p.plan_key DESC',
    order: 'k_at DESC,k_project DESC,k_id DESC',
    take: '{limit}',
    select: `SELECT ${PLAN_LIST_COLUMNS} FROM top CROSS JOIN plans p ON p.project_id=top.k_project AND p.plan_key=top.k_id
      LEFT JOIN plan_metadata m ON m.project_id=p.project_id AND m.plan_key=p.plan_key`,
  }));
};
const ADMITTED = [false, true].map(status => [false, true].map(after => admittedPages(status, after)));

/** A session's tab reads oldest first; its filtered lists read through the same complete key under one status. */
const sessionPages = (order: 'newest' | 'oldest', position: 'first' | 'after') => {
  const sort = order === 'newest' ? IN_PROJECT_ORDER : 'ORDER BY p.updated_at,p.plan_key';
  const boundary = position === 'first' ? '' : `AND (p.updated_at,p.plan_key)${order === 'newest' ? '<' : '>'}(?4,?5)`;
  const sql = (index: string, filter: string) => `SELECT ${PLAN_LIST_COLUMNS} ${FROM(index)} WHERE p.project_id=?1 AND p.session_id=?3
    ${filter} ${boundary} AND ${SHOWN} ${sort} LIMIT ?2`;
  type Keys = [project: string, limit: number, session: string] | [project: string, limit: number, session: string, at: number, key: string];
  const any = read<Keys, PlanListRow>({ name: `planPages.session${order}${position}`, sql: sql('idx_plans_session_updated', '') });
  const filtered = read<[...Keys, status: string], PlanListRow>({ name: `planPages.sessionStatus${order}${position}`,
    sql: sql('idx_plans_session_status_updated', `AND p.status=?${position === 'first' ? 4 : 6}`) });
  return (request: { projectId: string; sessionId: string; limit: number; status: string | null; after: PlanPageKey | null }): Bound<PlanListRow, 'read'> => {
    const { projectId, sessionId, limit, status, after } = request;
    const keys: Keys = position === 'first' ? [projectId, limit, sessionId] : [projectId, limit, sessionId, after!.updatedAt, after!.planKey];
    return status === null ? any.bind(...keys) : filtered.bind(...keys, status);
  };
};
const SESSION = {
  newest: { first: sessionPages('newest', 'first'), after: sessionPages('newest', 'after') },
  oldest: { first: sessionPages('oldest', 'first'), after: sessionPages('oldest', 'after') },
};
/** The tags of named plans, by Project and plan, in one statement over `[[projectId, planKey], …]`. */
const TAGS = read<[keys: string], { project_id: string; plan_key: string; tag: string }>({ name: 'planPages.tags',
  sql: `SELECT t.project_id,t.entity_id AS plan_key,t.tag FROM json_each(?1) k CROSS JOIN tags t
    ON t.project_id=json_extract(k.value,'$[0]') AND t.entity_kind='plan' AND t.entity_id=json_extract(k.value,'$[1]') ORDER BY t.project_id,t.entity_id,t.tag` });

/** A plan list's request: where it reads, its structured filters, the key it starts after, and at most how many rows. */
export type PlanPageRequest =
  | { scope: { projectId: string; sessionId: string }; order: 'newest' | 'oldest'; status?: string; after: PlanPageKey | null; limit: number }
  | { scope: ProjectKey | AdmittedProjects; status?: string; since?: number; after: PlanPageKey | null; limit: number };

/** One plan page of at most `limit` + 1 rows, most recently edited first. A set naming one Project reads as that Project. */
export async function readPlanPage(db: RelationalStore, request: PlanPageRequest): Promise<PlanListRow[]> {
  const { after, limit } = request;
  const status = request.status ?? null;
  if ('order' in request) {
    const { projectId, sessionId } = request.scope;
    const pages = SESSION[request.order];
    const page = after === null ? pages.first : pages.after;
    const [rows] = await readSet(db, page({ projectId, sessionId, limit: limit + 1, status, after }));
    return rows;
  }
  const scope = request.scope;
  const values: Record<string, BindValue> = {
    ...admittedProjectsBinds(scope), since: 'since' in request ? request.since ?? null : null, status, limit: limit + 1,
    // A one-Project cursor names no Project: it is a position inside the Project read.
    at: after?.updatedAt ?? null, afterProject: after === null ? null : after.projectId ?? ('projectId' in scope ? scope.projectId : null),
    afterKey: after?.planKey ?? null,
  };
  const [rows] = await readSet(db, bindNamed(ADMITTED[Number(status !== null)]![Number(after !== null)]!, values));
  return rows;
}

/** The tags of each named plan, keyed `projectId` then `planKey`; a plan with none maps to an empty list. */
export async function readPlanTags(db: RelationalStore, keys: readonly { projectId: string; planKey: string }[]): Promise<Map<string, Map<string, string[]>>> {
  const out = new Map<string, Map<string, string[]>>();
  for (const { projectId, planKey } of keys) {
    const plans = out.get(projectId) ?? new Map<string, string[]>();
    plans.set(planKey, []);
    out.set(projectId, plans);
  }
  if (keys.length === 0) return out;
  const [rows] = await readSet(db, TAGS.bind(JSON.stringify(keys.map(key => [key.projectId, key.planKey]))));
  for (const row of rows) out.get(row.project_id)?.get(row.plan_key)?.push(row.tag);
  return out;
}
