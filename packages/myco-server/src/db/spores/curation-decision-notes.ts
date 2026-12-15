import { PROJECT_ID_GRAMMAR } from '../project-id.js';
import { changed, trigger } from '../ddl.js';

/**
 * The notes each curation decision names, indexed by note: every member offered to it, kept ones included, and every note its
 * answer wrote. An assignment names its notes with an empty `run_id`, an answer (a preview's too) with the run that gave it.
 */
const TABLE = 'spore_curation_decision_notes';
const COLUMNS = 'project_id,spore_id,cluster_key,run_id';
const SOURCES = [
  { table: 'spore_curation_work', name: 'curation_decision_work', watched: ['members', 'final_members'], run: () => "''",
    lists: (row: string) => [`${row}.members`, `COALESCE(${row}.final_members,'[]')`] },
  { table: 'spore_curation_answers', name: 'curation_decision_answer', watched: ['answer'], run: (row: string) => `${row}.run_id`,
    lists: (row: string) => ['members', 'notes'].map(list => `COALESCE(${row}.answer,'{}'),'$.${list}'`) },
];
const NOTE_ID = "json_extract(n.value,'$.id')";

export const CURATION_DECISION_NOTES_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS ${TABLE}(project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}),spore_id TEXT NOT NULL,
    cluster_key TEXT NOT NULL,run_id TEXT NOT NULL,PRIMARY KEY(${COLUMNS}))`,
  ...SOURCES.flatMap(({ table, name, watched, run, lists }) => {
    const add = (row: string, from = '') => `INSERT INTO ${TABLE}(${COLUMNS}) ${lists(row).map(list =>
      `SELECT ${row}.project_id,${NOTE_ID},${row}.cluster_key,${run(row)} FROM ${from}json_each(${list}) n WHERE ${NOTE_ID} IS NOT NULL`).join(' UNION ')} ON CONFLICT DO NOTHING`;
    const named = lists('OLD').map(list => `SELECT ${NOTE_ID} FROM json_each(${list}) n`).join(' UNION ');
    return [
      trigger(`${name}_insert`, table, 'INSERT', add('NEW')).sql,
      trigger(`${name}_update`, table, `UPDATE OF ${watched.join(',')}`, add('NEW'), changed(watched)).sql,
      trigger(`${name}_delete`, table, 'DELETE',
        `DELETE FROM ${TABLE} WHERE project_id=OLD.project_id AND cluster_key=OLD.cluster_key AND run_id=${run('OLD')} AND spore_id IN (${named})`).sql,
      add('h', `${table} h,`),
    ];
  }),
];
