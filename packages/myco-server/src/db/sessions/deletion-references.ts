import type { PagedSessionRedaction, SessionReference, TableDeclaration } from '../table-declaration.js';
import { trigger, type Trigger } from '../ddl.js';
import { TABLE_DECLARATIONS } from '../table-declarations.js';

export const SESSION_REDACTIONS = new Map(TABLE_DECLARATIONS.flatMap(({ table, sessionDeletion, sessionReferences }) => {
  const rowActions = sessionDeletion.kind === 'actions' ? sessionDeletion.actions : [];
  const references = sessionReferences?.map(({ handled }) => handled) ?? [];
  const actions = [...references, ...rowActions].filter(action => action.kind === 'redactReferences');
  return actions.length === 0 ? [] : [[table, actions] as const];
}));

/** The columns of `table` that a deletion sets to null in the commit that accepts it, as the table declares them. */
export const clearedAtAcceptance = (table: string): string[] => TABLE_DECLARATIONS.filter(declared => declared.table === table).flatMap(({ sessionDeletion }) =>
  sessionDeletion.kind === 'actions' ? sessionDeletion.actions.flatMap(action =>
    action.kind === 'redact' && action.at === 'acceptance' ? Object.entries(action.columns).flatMap(([column, value]) => value === null ? [column] : []) : []) : []);

export const SESSION_REMOVALS = new Map(TABLE_DECLARATIONS.flatMap(({ table, sessionDeletion }) => {
  const references = sessionDeletion.kind === 'actions' ? sessionDeletion.actions.flatMap(action =>
    action.kind === 'removeReferences' ? action.references : []) : [];
  return references.length === 0 ? [] : [[table, references] as const];
}));

export const PLAN_ASSIGNMENT_TABLES = new Set(TABLE_DECLARATIONS.filter(({ sessionDeletion }) =>
  sessionDeletion.kind === 'actions' && sessionDeletion.actions.some(action => action.kind === 'redactPlanAssignments')).map(({ table }) => table));

const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;
const jsonPath = (path: string) => literal(`$.${path}`);

export function referenceValue({ column, path }: SessionReference, alias = ''): string {
  const name = alias + column;
  return path === undefined ? name : `CASE WHEN json_valid(${name}) THEN json_extract(${name},${jsonPath(path)}) END`;
}

const predicates = (ref: SessionReference, alias: string): string[] =>
  Object.entries(ref.where ?? {}).map(([column, values]) => `${alias}${column} IN (${values.map(literal).join(',')})`);

export function referenceMatch(ref: SessionReference, session: string, alias = ''): string {
  const target = ref.prefix === undefined ? session : `(${literal(ref.prefix)} || ${session})`;
  return [`${referenceValue(ref, alias)}=${target}`, ...predicates(ref, alias)].join(' AND ');
}

function deletedReference(ref: SessionReference, row: string): string {
  const value = referenceValue(ref, `${row}.`);
  const session = ref.prefix === undefined ? value : `SUBSTR(${value},${ref.prefix.length + 1})`;
  const match = `EXISTS (SELECT 1 FROM session_tombstones z WHERE z.project_id=${row}.project_id AND z.session_id=${session})`;
  return [match, ...(ref.prefix === undefined ? [] : [`SUBSTR(${value},1,${ref.prefix.length})=${literal(ref.prefix)}`]), ...predicates(ref, `${row}.`)].join(' AND ');
}

const fields = ({ reference, also }: PagedSessionRedaction) =>
  [{ column: reference.column, path: reference.path }, ...also ?? []];

const singleSessionTasks = ['title-summary', 'extract-curate', 'turn-cards'];
const ownerReferences: readonly SessionReference[] = [
  { column: 'dispatch_spec', path: 'sessionDeletionOwner' },
  { column: 'run_context', path: 'session_id' },
  { column: 'dispatch_spec', path: 'params.session_id' },
  { column: 'dispatch_spec', path: 'pulledKey' },
  { column: 'subject', prefix: 'session:' }, { column: 'subject', prefix: 'cards:' },
  { column: 'session_ref' },
];

export function runInstructionSessionSql(row: string): string {
  const identity = ownerReferences.map(reference => {
    const value = referenceValue(reference, `${row}.`);
    const prefix = reference.prefix;
    return prefix === undefined ? value : `CASE WHEN substr(${value},1,${prefix.length})=${literal(prefix)} THEN substr(${value},${prefix.length + 1}) END`;
  });
  return `CASE WHEN ${row}.task IN (${singleSessionTasks.map(literal).join(',')}) THEN COALESCE(${identity.join(',')}) END`;
}

export const runPayload = (row: string, matches: string): string =>
  `instruction=CASE WHEN ${matches} THEN NULL ELSE ${row}.instruction END`;

/** The fields are cleared only where the original row names the session. */
export function referenceAssignments(actions: readonly PagedSessionRedaction[], matches: (ref: SessionReference) => string, initial: Record<string, string> = {}): string {
  const assignments = new Map(Object.entries(initial));
  for (const action of actions) {
    const match = matches(action.reference);
    for (const { column, path } of fields(action)) {
      const current = assignments.get(column) ?? column;
      const changed = path === undefined ? 'NULL' : `json_remove(${current},${jsonPath(path)})`;
      assignments.set(column, `CASE WHEN ${match} THEN ${changed} ELSE ${current} END`);
    }
  }
  return [...assignments].map(([column, value]) => `${column}=${value}`).join(',');
}

export const DELETED_RUN_SKIP = 'session_tombstoned';
export const DELETED_RUN_CONTEXT_SQL = literal(JSON.stringify({ reason: DELETED_RUN_SKIP }));

export function runSubjectTombstonedSql(row: string): string {
  return ownerReferences.filter(ref => ref.column === 'subject').map(ref => `(${deletedReference(ref, row)})`).join(' OR ');
}

/** Admission checks the target in its Project. The marker retains the reason after deletion clears the target. */
export function runTargetDeletedSql(row: string): string {
  const erased = referenceValue({ column: 'dispatch_spec', path: 'sessionDeleted' }, `${row}.`);
  return `(EXISTS(SELECT 1 FROM session_tombstones z WHERE z.project_id=${row}.project_id
    AND z.session_id=${runInstructionSessionSql(row)}) OR ${erased} IS 1)`;
}

/** Run writers may settle an outstanding operation after its source session was erased. */
export function runSessionRedactionTriggers(): Trigger[] {
  const actions = SESSION_REDACTIONS.get('agent_runs')!.filter(({ reference }) => reference.path !== 'sessionDeletionOwner');
  const columns = ['instruction', ...new Set(actions.map(({ reference }) => reference.column))];
  const marker = `${referenceValue({ column: 'dispatch_spec', path: 'sessionDeleted' }, 'NEW.')} IS 1`;
  const ownedContextFields = ['assignment', 'materialRead', 'learningRetry'];
  const contextFields = ownedContextFields.map(jsonPath).join(',');
  const heldContext = ownedContextFields.map(path => `json_type(NEW.run_context,${jsonPath(path)}) IS NOT NULL`).join(' OR ');
  const latePayload = `(NEW.instruction IS NOT NULL OR (json_valid(NEW.run_context) AND (${heldContext})))`;
  const oldOwner = `(SELECT z.session_id FROM session_tombstones z WHERE z.project_id=OLD.project_id AND z.session_id=${runInstructionSessionSql('OLD')})`;
  return ['INSERT', `UPDATE OF ${columns.join(',')}`].map((event, index) => {
    const session = index === 0 ? runInstructionSessionSql('NEW') : `COALESCE(${oldOwner},${runInstructionSessionSql('NEW')})`;
    const erased = `EXISTS (SELECT 1 FROM session_tombstones z WHERE z.project_id=NEW.project_id AND z.session_id=${session})`;
    // An open deletion keeps the owner until its report phase and run-reference phase have reached the run.
    const jobOwner = `(SELECT j.session_id FROM session_deletion_jobs j WHERE j.project_id=NEW.project_id
      AND j.session_id=${session} AND j.state='running')`;
    const marked = `json_set(CASE WHEN json_valid(dispatch_spec) THEN dispatch_spec ELSE '{}' END,'$.sessionDeleted',json('true'))`;
    const when = [...actions.map(({ reference }) => `(${deletedReference(reference, 'NEW')})`),
      `(${latePayload} AND ${marker})`, ...(index === 0 ? [] : [`(${oldOwner} IS NOT NULL AND NOT (${marker}))`])].join(' OR ');
    const redact = `UPDATE agent_runs SET ${referenceAssignments(actions, ref => deletedReference(ref, 'NEW'), {
      run_context: `CASE WHEN (${erased} OR ${marker}) AND json_valid(run_context) THEN json_remove(run_context,${contextFields}) ELSE run_context END`,
      dispatch_spec: `CASE WHEN ${erased} AND ${jobOwner} IS NOT NULL THEN json_set(${marked},'$.sessionDeletionOwner',${session})
        WHEN ${erased} THEN ${marked} ELSE dispatch_spec END`,
    })},${runPayload('NEW', `(${erased}) OR (${marker})`)}
    WHERE (project_id,id)=(NEW.project_id,NEW.id)`;
    return trigger(`agent_runs_redact_deleted_session_${index === 0 ? 'insert' : 'update'}`, 'agent_runs', event, redact, when);
  });
}

/** The new reference lookups seek each Project and matching session before paging. */
export function sessionReferenceIndexes(): string[] {
  const needsIndex = new Set(['agent_runs', 'work_run_contribution']);
  return TABLE_DECLARATIONS.filter(({ table }) => needsIndex.has(table)).flatMap(({ table, key }: TableDeclaration) => {
    const values = new Set(SESSION_REDACTIONS.get(table)?.filter(({ reference }) => !(table === 'agent_runs' && reference.column === 'run_context' && reference.path === 'session_id'))
      .map(({ reference }) => referenceValue(reference)));
    return [...values].map((value, index) =>
      `CREATE INDEX IF NOT EXISTS idx_${table}_delete_session_${index} ON ${table}(project_id,${value},${key.filter(column => column !== 'project_id').join(',')}) WHERE ${value} IS NOT NULL`);
  });
}
