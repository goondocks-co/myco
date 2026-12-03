import type { PagedSessionRedaction, SessionReference, TableDeclaration } from '../table-declaration.js';
import { trigger, type Trigger } from '../ddl.js';
import { TABLE_DECLARATIONS } from '../table-declarations.js';

type Row = Record<string, unknown>;

export const SESSION_REDACTIONS = new Map(TABLE_DECLARATIONS.flatMap(({ table, sessionDeletion, sessionReferences }) => {
  const rowActions = sessionDeletion.kind === 'actions' ? sessionDeletion.actions : [];
  const references = sessionReferences?.map(({ handled }) => handled) ?? [];
  const actions = [...references, ...rowActions].filter(action => action.kind === 'redactReferences');
  return actions.length === 0 ? [] : [[table, actions] as const];
}));

const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;
const jsonPath = (path: string) => literal(`$.${path}`);

export function referenceValue({ column, path }: SessionReference, alias = ''): string {
  const name = alias + column;
  return path === undefined ? name : `CASE WHEN json_valid(${name}) THEN json_extract(${name},${jsonPath(path)}) END`;
}

const predicates = (ref: SessionReference, alias: string): string[] =>
  Object.entries(ref.where ?? {}).map(([column, values]) => `${alias}${column} IN (${values.map(literal).join(',')})`);

export function referenceMatch(ref: SessionReference, session: string): string {
  const target = ref.prefix === undefined ? session : `(${literal(ref.prefix)} || ${session})`;
  return [`${referenceValue(ref)}=${target}`, ...predicates(ref, '')].join(' AND ');
}

function deletedReference(ref: SessionReference): string {
  const value = referenceValue(ref, 'NEW.');
  const session = ref.prefix === undefined ? value : `SUBSTR(${value},${ref.prefix.length + 1})`;
  const match = `EXISTS (SELECT 1 FROM session_tombstones z WHERE z.project_id=NEW.project_id AND z.session_id=${session})`;
  return [match, ...(ref.prefix === undefined ? [] : [`SUBSTR(${value},1,${ref.prefix.length})=${literal(ref.prefix)}`]), ...predicates(ref, 'NEW.')].join(' AND ');
}

const fields = ({ reference, also }: PagedSessionRedaction) =>
  [{ column: reference.column, path: reference.path, value: undefined }, ...also ?? []];

/** The fields are cleared only where the original row names the session. */
export function referenceAssignments(actions: readonly PagedSessionRedaction[], matches: (ref: SessionReference) => string): string {
  const assignments = new Map<string, string>();
  for (const action of actions) {
    const match = matches(action.reference);
    for (const { column, path, value } of fields(action)) {
      const current = assignments.get(column) ?? column;
      const changed = path === undefined ? 'NULL' :
        value === true ? `json_set(${current},${jsonPath(path)},json('true'))` : `json_remove(${current},${jsonPath(path)})`;
      assignments.set(column, `CASE WHEN ${match} THEN ${changed} ELSE ${current} END`);
    }
  }
  return [...assignments].map(([column, value]) => `${column}=${value}`).join(',');
}

/** Run writers may settle an outstanding operation after its source session was erased. */
export function runSessionRedactionTriggers(): Trigger[] {
  const actions = SESSION_REDACTIONS.get('agent_runs')!;
  const columns = [...new Set(actions.map(({ reference }) => reference.column))];
  const when = actions.map(({ reference }) => `(${deletedReference(reference)})`).join(' OR ');
  const redact = `UPDATE agent_runs SET ${referenceAssignments(actions, deletedReference)} WHERE (project_id,id)=(NEW.project_id,NEW.id)`;
  return [
    trigger('agent_runs_redact_deleted_session_insert', 'agent_runs', 'INSERT', redact, when),
    trigger('agent_runs_redact_deleted_session_update', 'agent_runs', `UPDATE OF ${columns.join(',')}`, redact, when),
  ];
}

function jsonObject(text: unknown): Row | undefined {
  if (typeof text !== 'string') return;
  try {
    const value: unknown = JSON.parse(text);
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Row;
  } catch { /* Invalid legacy JSON carries no structured reference. */ }
}

function jsonField(text: unknown, path: string): { record: Row; field: string; root: Row } | undefined {
  const root = jsonObject(text);
  if (root === undefined) return;
  const parts = path.split('.');
  const field = parts.pop()!;
  let record = root;
  for (const part of parts) {
    const parent = record[part];
    if (parent === null || typeof parent !== 'object' || Array.isArray(parent)) return;
    record = parent as Row;
  }
  return { root, record, field };
}

function namedSession(row: Row, ref: SessionReference): string | undefined {
  if (!Object.entries(ref.where ?? {}).every(([column, values]) => values.some(value => value === row[column]))) return;
  const json = ref.path === undefined ? undefined : jsonField(row[ref.column], ref.path);
  const value = ref.path === undefined ? row[ref.column] : json?.record[json.field];
  const prefix = ref.prefix ?? '';
  return typeof value === 'string' && value.startsWith(prefix) ? value.slice(prefix.length) : undefined;
}

export function referencedSessions(table: string, row: Row): string[] {
  return (SESSION_REDACTIONS.get(table) ?? []).flatMap(({ reference }) => namedSession(row, reference) ?? []);
}

export function redactSessionReferences(table: string, row: Row, deleted: (session: string) => boolean): void {
  const actions = SESSION_REDACTIONS.get(table)?.filter(({ reference }) => {
    const session = namedSession(row, reference);
    return session !== undefined && deleted(session);
  });
  for (const action of actions ?? []) for (const { column, path, value } of fields(action)) {
    if (path === undefined) row[column] = null;
    else {
      const json = jsonField(row[column], path);
      if (json !== undefined) {
        if (value === true) json.record[json.field] = true;
        else delete json.record[json.field];
        row[column] = JSON.stringify(json.root);
      }
    }
  }
}

/** The new reference lookups seek each Project and matching session before paging. */
export function sessionReferenceIndexes(): string[] {
  const needsIndex = new Set(['agent_runs', 'work_run_contribution']);
  return TABLE_DECLARATIONS.filter(({ table }) => needsIndex.has(table)).flatMap(({ table, key }: TableDeclaration) => {
    const values = new Set(SESSION_REDACTIONS.get(table)?.map(({ reference }) => referenceValue(reference)));
    return [...values].map((value, index) =>
      `CREATE INDEX IF NOT EXISTS idx_${table}_delete_session_${index} ON ${table}(project_id,${value},${key.filter(column => column !== 'project_id').join(',')}) WHERE ${value} IS NOT NULL`);
  });
}
