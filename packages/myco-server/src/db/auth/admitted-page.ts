/**
 * P: the one shape of a paged list across Projects. Each admitted Project (V) seeks its own next candidates along a
 * Project-leading index with every filter inside the seek, at most `take` of them; the candidates merge in the
 * list's public order, the page takes `take` of them, and only those final keys are hydrated. A caller with one
 * Project and a caller with every Project run the same statement, and history in a Project outside V is never read.
 */
import { admittedProjectsSql } from './visibility.js';
import { read, type BindValue, type Statement } from '../index.js';

export interface AdmittedPage {
  /** Whether V counts archived Projects; V's own slots are bound by `admittedProjectsBinds`. */
  readonly archived: boolean;
  /** Each key a seek emits, as `[expression over the seek's rows, name]`; names start with `k_` and are unique. */
  readonly keys: readonly (readonly [expression: string, name: string])[];
  /** The seek's FROM and WHERE, over one Project: `v.project_id`. */
  readonly seek: string;
  /** The seek's order inside its Project. */
  readonly within: string;
  /** The public order over the key names and `k_project`, ties included. */
  readonly order: string;
  /** The slot of the page size plus one: the extra key tells whether another match exists and is never shown. */
  readonly take: string;
  /** The presented columns over `top` (the final keys) and whatever it joins by key, from `FROM top` on. */
  readonly select: string;
}

export function admittedPageSql(page: AdmittedPage): string {
  const { archived, keys, seek, within, order, take, select } = page;
  const names = keys.map(([, name]) => name);
  return `WITH v(project_id) AS (${admittedProjectsSql(archived)}),
  k AS (SELECT v.project_id AS k_project,${names.map((name, at) => `json_extract(j.value,'$[${at}]') AS ${name}`).join(',')}
    FROM v CROSS JOIN json_each((SELECT json_group_array(json_array(${names.join(',')})) FROM (SELECT ${keys.map(([expression, name]) => `${expression} AS ${name}`).join(',')}
      ${seek} ORDER BY ${within} LIMIT ${take}))) j),
  top AS MATERIALIZED (SELECT * FROM k ORDER BY ${order} LIMIT ${take})
  ${select} ORDER BY ${order}`;
}

/**
 * The tight start of a Project's seek after a cursor at integer instant `at` in Project `after`, for a list ordered by
 * the instant then the Project, both descending: a Project that sorts before the cursor's (a larger id) was already
 * read at that instant and starts strictly before it; the cursor's own and those after it start at it. The tuple test
 * that follows settles the ties, so a seek reads no row tied at the cursor's instant that it cannot list.
 */
export const seekBefore = (instant: string, at: string, after: string): string =>
  `${instant}<${at}+(v.project_id<=${after})`;

/** A statement whose `{name}` markers become numbered slots in order of first use, with the slot names in that order. */
export interface NamedStatement<Row = Record<string, unknown>> { statement: Statement<BindValue[], Row, 'read'>; slots: readonly string[] }
export function namedStatement<Row = Record<string, unknown>>(name: string, template: string): NamedStatement<Row> {
  const slots: string[] = [];
  const sql = template.replace(/\{([a-z]+)\}/gi, (_, slot: string) => {
    if (!slots.includes(slot)) slots.push(slot);
    return `?${slots.indexOf(slot) + 1}`;
  });
  return { statement: read<BindValue[], Row>({ name, sql }), slots };
}

/** The statement bound with each of its slots' values by name. */
export const bindNamed = <Row>({ statement, slots }: NamedStatement<Row>, values: Readonly<Record<string, BindValue>>) =>
  statement.bind(...slots.map(slot => values[slot] ?? null));

/**
 * A count, total or summary over the admitted Projects: `select` reads FROM `v`, and each Project seeks its own rows, so
 * history in a Project outside V adds no work. A statement of more than one row states its order: V's own is not one.
 */
export const admittedStatement = <Row = Record<string, unknown>>(name: string, select: string, { archived = false } = {}): NamedStatement<Row> =>
  namedStatement<Row>(name, `WITH v(project_id) AS (${admittedProjectsSql(archived)}) ${select}`);
