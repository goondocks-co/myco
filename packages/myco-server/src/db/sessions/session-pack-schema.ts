import { changed, trigger } from '../ddl.js';
import { PROJECT_ID_GRAMMAR } from '../project-id.js';

const project = `project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR})`;
export const SESSION_PACK_WORK_V1 = "stale=1 OR state IN ('producing','produced','restored')";

/** Totals follow the effective state, including a pack's stale flag. */
function totalsTriggers({ table, totals, column, count, of, state }: {
  table: string; totals: string; column: string; count: string; of: string; state: (row: 'NEW' | 'OLD') => string;
}): string[] {
  const bump = (row: 'NEW' | 'OLD', delta: '+1' | '-1') =>
    `INSERT INTO ${totals}(${column},${count}) VALUES(${state(row)},${delta})
      ON CONFLICT(${column}) DO UPDATE SET ${count}=${count}${delta}`;
  return [
    trigger(`${totals}_insert`, table, 'INSERT', bump('NEW', '+1')),
    trigger(`${totals}_update`, table, `UPDATE OF ${of}`, [bump('OLD', '-1'), bump('NEW', '+1')],
      `(${state('OLD')}) IS NOT (${state('NEW')})`),
    trigger(`${totals}_delete`, table, 'DELETE', bump('OLD', '-1')),
  ].map(({ sql }) => sql);
}

const packState = (row: 'NEW' | 'OLD') => `CASE WHEN ${row}.stale=1 THEN 'stale' ELSE ${row}.state END`;

function invalidate(row: 'NEW' | 'OLD', reason: 'write' | 'generation', when?: string): string {
  return `UPDATE session_packs SET stale=1,stale_reason='${reason}'
    WHERE project_id=${row}.project_id AND session_id=${row}.session_id AND stale=0${when === undefined ? '' : ` AND (${when})`}`;
}

function turnWriteTriggers(table: string): string[] {
  return [
    trigger(`${table}_pack_insert`, table, 'INSERT', invalidate('NEW', 'write')),
    trigger(`${table}_pack_update`, table, 'UPDATE', [invalidate('OLD', 'write'), invalidate('NEW', 'write', changed(['project_id', 'session_id']))]),
    trigger(`${table}_pack_delete`, table, 'DELETE', invalidate('OLD', 'write')),
  ].map(({ sql }) => sql);
}

export function sessionPackSchemaStatements(): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS session_temperature(
      ${project}, session_id TEXT NOT NULL,
      temperature TEXT NOT NULL CHECK (temperature IN ('hot','packed','cooling','cold','warming')),
      revision INTEGER NOT NULL CHECK (revision >= 1), pack_id TEXT, changed_at INTEGER NOT NULL,
      PRIMARY KEY(project_id,session_id)) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS session_packs(
      ${project}, pack_id TEXT NOT NULL, session_id TEXT NOT NULL,
      generation INTEGER NOT NULL, transition_revision INTEGER NOT NULL, format_version INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('producing','produced','verified','restored')),
      stale INTEGER NOT NULL DEFAULT 0 CHECK (stale IN (0,1)),
      stale_reason TEXT CHECK (stale_reason IS NULL OR stale_reason IN ('write','generation','format','mismatch','abandoned')),
      after_owner TEXT, after_kind TEXT, after_name TEXT, totals_through TEXT,
      parts INTEGER NOT NULL DEFAULT 0, verified_parts INTEGER NOT NULL DEFAULT 0,
      entry_rows INTEGER NOT NULL DEFAULT 0, total_rows INTEGER NOT NULL DEFAULT 0,
      decoded_bytes INTEGER NOT NULL DEFAULT 0, stored_bytes INTEGER NOT NULL DEFAULT 0,
      manifest_digest TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, produced_at INTEGER, verified_at INTEGER,
      CHECK ((stale = 1) = (stale_reason IS NOT NULL)),
      CHECK ((state IN ('produced','verified','restored')) = (manifest_digest IS NOT NULL)),
      PRIMARY KEY(project_id,pack_id)) WITHOUT ROWID`,
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_session_packs_session ON session_packs(project_id,session_id)',
    `CREATE INDEX IF NOT EXISTS idx_session_packs_work ON session_packs(stale DESC,updated_at,project_id,pack_id) WHERE ${SESSION_PACK_WORK_V1}`,
    `CREATE TABLE IF NOT EXISTS session_pack_parts(
      ${project}, pack_id TEXT NOT NULL, part_no INTEGER NOT NULL CHECK (part_no >= 0), session_id TEXT NOT NULL,
      blob_key TEXT NOT NULL, source_id TEXT NOT NULL,
      stored_bytes INTEGER NOT NULL, decoded_bytes INTEGER NOT NULL, decoded_digest TEXT NOT NULL,
      entry_rows INTEGER NOT NULL, total_rows INTEGER NOT NULL,
      first_key TEXT NOT NULL, last_key TEXT NOT NULL, last_owner TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('uploading','stored')),
      PRIMARY KEY(project_id,pack_id,part_no)) WITHOUT ROWID`,
    'CREATE INDEX IF NOT EXISTS idx_session_pack_parts_session ON session_pack_parts(project_id,session_id)',
    `CREATE TABLE IF NOT EXISTS session_pack_state(id INTEGER PRIMARY KEY CHECK (id = 1),
      cursor_received INTEGER NOT NULL DEFAULT -1, cursor_project TEXT NOT NULL DEFAULT '', cursor_session TEXT NOT NULL DEFAULT '',
      rest_until INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0)`,
    'INSERT OR IGNORE INTO session_pack_state(id) VALUES (1)',
    'CREATE TABLE IF NOT EXISTS session_temperature_totals(temperature TEXT PRIMARY KEY, sessions INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS session_pack_totals(state TEXT PRIMARY KEY, packs INTEGER NOT NULL)',
    ...totalsTriggers({ table: 'session_temperature', totals: 'session_temperature_totals', column: 'temperature',
      count: 'sessions', of: 'temperature', state: row => `${row}.temperature` }),
    ...totalsTriggers({ table: 'session_packs', totals: 'session_pack_totals', column: 'state',
      count: 'packs', of: 'state,stale', state: packState }),
    ...['session_turn_entries', 'session_turn_totals'].flatMap(turnWriteTriggers),
    trigger('session_documents_pack_generation', 'session_documents', 'UPDATE OF generation', invalidate('NEW', 'generation'), changed(['generation'])).sql,
  ];
}
