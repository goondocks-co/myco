import type { AdmittedProjects, ProjectKey } from '../../read/scope.js';
import { admittedProjectsBinds, admittedProjectsSql } from './visibility.js';
import { bindSlotted, slottedRead, type SlottedRead } from '../slotted-read.js';
import type { BindValue } from '../index.js';

type PageKey = readonly [expression: string, name: string];

interface AdmittedPage {
  readonly archived: boolean;
  /** In index order within one Project, with unique aliases for the merge. */
  readonly keys: readonly [instant: PageKey, tie: PageKey, ...rest: PageKey[]];
  /** One Project's indexed source and all residual predicates, including the lower time bound. */
  readonly source: string;
  /** Upper bounds and the public cursor apply to the first seek. Each successor starts strictly beyond it. */
  readonly initial?: readonly string[];
  /** Indexed presence checks that can rule out an entire Project before opening its range. */
  readonly eligible?: string;
  /** A window whose index differs from public order must be sorted as a whole. */
  readonly range: 'descending' | 'ascendingNullsFirst' | 'window';
  /** Public order over the key names and k_project, ties included. */
  readonly order: string;
  /** Global key count, including any lookahead row. */
  readonly take: string;
  /** Hydrate the final keys from top. */
  readonly select: string;
}

/**
 * SQLite orders the recursive queue by the full public tuple. Its head is the next global cutoff: with one key
 * per nonempty Project queued, no unread successor can precede it. Only a prefix emitted before LIMIT advances
 * its Project. A short page drains every range. The outer order also orders the hydrated result.
 */
export function admittedPageSql(page: AdmittedPage): string {
  const { archived, keys, source, range, order, take, select } = page;
  const initial = page.initial?.map(test => ` AND ${test}`).join('') ?? '';
  const projects = `v(project_id) AS (${admittedProjectsSql(archived)})`;
  const finish = `${select} ORDER BY ${order}`;
  if (range === 'window') {
    const columns = keys.map(([expression, name]) => `${expression} AS ${name}`).join(',');
    return `WITH ${projects}, top AS (SELECT v.project_id AS k_project,${columns}
      FROM v CROSS JOIN ${source}${initial} ORDER BY ${order} LIMIT ${take}) ${finish}`;
  }

  const ascending = range === 'ascendingNullsFirst';
  const within = keys.map(([expression]) => expression + (ascending ? '' : ' DESC'));
  const values = keys.map(([expression]) => expression).join(',');
  const columns = keys.map(([, name], i) => `json_extract(j.value,'$[${i}]') AS ${name}`).join(',');
  const first = (bounds: string, sort = within) =>
    `(SELECT json_array(json_array(${values})) FROM ${source}${bounds} ORDER BY ${sort.join(',')} LIMIT 1)`;
  const [instant, at] = keys[0];
  const rest = keys.slice(1);
  const comparison = ascending ? '>' : '<';
  // Separate equality and strict time ranges let an expression index seek directly into a tie.
  const tieKeys = rest.map(([expression]) => expression).join(',');
  const tieValues = rest.map(([, name]) => `v.${name}`).join(',');
  const tied = first(` AND ${instant} IS v.${at} AND (${tieKeys})${comparison}(${tieValues})`, within.slice(1));
  const later = first(` AND ${instant}${comparison}v.${at}`);
  const next = ascending ? `CASE WHEN v.${at} IS NULL THEN ${first(` AND ${instant} IS NOT NULL`)} ELSE ${later} END` : later;
  // The scalar subquery yields NULL at exhaustion. json_each then emits no successor.
  const prefix = (from: string, candidate: string) => `SELECT v.project_id AS k_project,${columns},v.project_id AS project_id
    FROM ${from} CROSS JOIN json_each(${candidate}) j`;
  return `WITH RECURSIVE ${projects}, top AS (
    ${prefix('v', first(initial))}${page.eligible ? ` WHERE ${page.eligible}` : ''}
    UNION ALL ${prefix('top v', `COALESCE(${tied},${next})`)}
    ORDER BY ${order} LIMIT ${take})
    ${finish}`;
}

/**
 * The tight start of a Project's seek after a cursor at integer instant `at` in Project `after`, for a list ordered by
 * the instant then the Project, both descending: a Project that sorts before the cursor's (a larger id) was already
 * read at that instant and starts strictly before it; the cursor's own and those after it start at it. The tuple test
 * that follows settles the ties, so a seek reads no row tied at the cursor's instant that it cannot list.
 */
export const seekBefore = (instant: string, at: string, after: string): string =>
  `${instant}<${at}+(v.project_id<=${after})`;

/** Visibility owns its slots, even when the caller supplies a dynamic set of filters. */
export function bindAdmitted<Row>(variant: SlottedRead<Row>, admitted: AdmittedProjects | ProjectKey, values: Readonly<Record<string, BindValue>> = {}) {
  const scope = admittedProjectsBinds(admitted);
  for (const slot of Object.keys(scope)) {
    if (Object.hasOwn(values, slot)) throw new Error(`${variant.statement.name}: reserved visibility slot ${slot}`);
  }
  return bindSlotted(variant, { ...scope, ...values });
}

/**
 * A count, total or summary over the admitted Projects: `select` reads FROM `v`, and each Project seeks its own rows, so
 * history in a Project outside V adds no work. A statement of more than one row states its order: V's own is not one.
 */
export const admittedStatement = <Row = Record<string, unknown>>(name: string, select: string, { archived = false } = {}): SlottedRead<Row> =>
  slottedRead<Row>(name, `WITH v(project_id) AS (${admittedProjectsSql(archived)}) ${select}`);
