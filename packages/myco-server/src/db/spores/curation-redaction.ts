import { BLOB_RESERVATION_TTL_MS } from '../../constants.js';
import { runReportErasureSql } from '../runs/session-deletion-reports.js';
import { write, type Bound } from '../index.js';

/**
 * What curation's records keep once a note a decision names is erased: which notes took part, what was done with each, by whom
 * and when. Every free text of that decision goes, whoever wrote it and whichever participant it is recorded against, since any
 * of it can quote the erased note. Decisions are found by the ids they record, never by their words.
 */
type Scope = [project: string | null, note: string | null];

/** The recorded reason of a settled assignment whose words an erase cleared; a settled assignment always carries a reason. */
export const CURATION_REASON_ERASED = 'The reason was removed when a note in this group was erased.';
/** The state of an operation whose snapshots an erase cleared: it cannot be undone. */
export const CURATION_NOTE_ERASED = 'note_erased';

/** Every erased note, or the one named; then the decisions, runs and operations that name any of them. */
const DECISIONS = `WITH note(project_id,id) AS (SELECT project_id,id FROM spores INDEXED BY idx_spores_erased
    WHERE erased_at IS NOT NULL AND (?1 IS NULL OR (project_id=?1 AND id=?2))),
  operation(project_id,id,run_id,cluster_key) AS (SELECT DISTINCT u.project_id,u.id,u.source_run_id,u.cluster_key
    FROM note n CROSS JOIN spore_curation_unit_members m INDEXED BY idx_curation_unit_note ON m.project_id=n.project_id AND m.spore_id=n.id
      CROSS JOIN spore_curation_units u ON u.project_id=m.project_id AND u.id=m.unit_id),
  decision(project_id,cluster_key,run_id) AS (SELECT d.project_id,d.cluster_key,NULLIF(d.run_id,'')
    FROM note n CROSS JOIN spore_curation_decision_notes d ON d.project_id=n.project_id AND d.spore_id=n.id
    UNION SELECT project_id,cluster_key,run_id FROM operation WHERE cluster_key IS NOT NULL),
  run(project_id,id) AS (SELECT project_id,run_id FROM decision WHERE run_id IS NOT NULL
    UNION SELECT w.project_id,w.run_id FROM decision d CROSS JOIN spore_curation_work w ON w.project_id=d.project_id AND w.cluster_key=d.cluster_key
      WHERE w.run_id IS NOT NULL),
  unit(project_id,id) AS (SELECT project_id,id FROM operation
    UNION SELECT u.project_id,u.id FROM run r CROSS JOIN spore_curation_units u ON u.project_id=r.project_id AND u.id=r.id)`;

const clearWork = write<Scope>({
  name: 'curationRedaction.work',
  sql: `${DECISIONS} UPDATE spore_curation_work SET reason=CASE WHEN reason IS NULL THEN NULL ELSE '${CURATION_REASON_ERASED}' END,write_refusal=NULL
    WHERE (project_id,cluster_key) IN (SELECT project_id,cluster_key FROM decision)
      AND (write_refusal IS NOT NULL OR (reason IS NOT NULL AND reason<>'${CURATION_REASON_ERASED}'))`,
});

/** Each element of an answer's array at `path`, rewritten in place and kept in order. */
const each = (path: string, rewrite: string) =>
  `'${path}',json((SELECT json_group_array(${rewrite}) FROM json_each(spore_curation_answers.answer,'${path}') item))`;
const clearAnswers = write<Scope>({
  name: 'curationRedaction.answers',
  sql: `${DECISIONS} UPDATE spore_curation_answers SET answer=json_replace(answer,'$.answer.reason','',
      ${each('$.answer.retire', "json_replace(item.value,'$.reason','')")},
      ${each('$.answer.notes', "json_replace(item.value,'$.content','','$.agent_line','')")},
      ${each('$.notes', "json_replace(item.value,'$.content','','$.agentLine',NULL,'$.context',NULL,'$.tags',NULL,'$.filePath',NULL,'$.properties',NULL,'$.contentHash',NULL)")})
    WHERE (project_id,run_id) IN (SELECT project_id,id FROM run) AND json_extract(answer,'$.answer.reason')<>''`,
});

const closeUnits = write<Scope>({
  name: 'curationRedaction.units',
  sql: `${DECISIONS} UPDATE spore_curation_units SET unavailable='${CURATION_NOTE_ERASED}'
    WHERE (project_id,id) IN (SELECT project_id,id FROM unit) AND unavailable IS NOT '${CURATION_NOTE_ERASED}'`,
});

const SNAPSHOT_WORDS = ['content', 'agentLine', 'context', 'tags', 'filePath', 'properties', 'contentHash'].map(key => `'$.${key}'`).join(',');
const SNAPSHOTS_CLEARED = `UPDATE spore_curation_unit_members SET before_json=json_remove(before_json,${SNAPSHOT_WORDS}),after_json=json_remove(after_json,${SNAPSHOT_WORDS})
    WHERE json_type(after_json,'$.content') IS NOT NULL`;
const clearSnapshots = write<Scope>({
  name: 'curationRedaction.snapshots',
  sql: `${DECISIONS} ${SNAPSHOTS_CLEARED} AND (project_id,unit_id) IN (SELECT project_id,id FROM unit)`,
});

/** The events of every decision that names the note: its own, those that made it a successor, and those of every other participant. */
const clearReasons = write<Scope>({
  name: 'curationRedaction.reasons',
  sql: `${DECISIONS} UPDATE resolution_events SET reason=NULL WHERE reason IS NOT NULL AND (project_id,id) IN (
    SELECT e.project_id,e.id FROM note n CROSS JOIN resolution_events e INDEXED BY idx_resolution_events_spore ON e.project_id=n.project_id AND e.spore_id=n.id
    UNION SELECT e.project_id,e.id FROM note n CROSS JOIN resolution_events e INDEXED BY idx_resolution_events_successor ON e.project_id=n.project_id AND e.new_spore_id=n.id
    UNION SELECT e.project_id,e.id FROM note n CROSS JOIN resolution_events own INDEXED BY idx_resolution_events_spore ON own.project_id=n.project_id AND own.spore_id=n.id
      CROSS JOIN resolution_events e INDEXED BY idx_resolution_events_successor ON e.project_id=own.project_id AND e.new_spore_id=own.new_spore_id
      WHERE own.action='consolidate' AND e.action='consolidate'
    UNION SELECT e.project_id,e.id FROM run r CROSS JOIN resolution_events e INDEXED BY idx_curation_resolution_author ON e.project_id=r.project_id AND e.author=r.id
    UNION SELECT m.project_id,ids.value FROM unit u CROSS JOIN spore_curation_unit_members m ON m.project_id=u.project_id AND m.unit_id=u.id CROSS JOIN json_each(m.event_ids) ids)`,
});

const reportSql = runReportErasureSql(DECISIONS, 'SELECT project_id,id FROM run', '?3', '?4');
const reportCandidates = write<[...Scope, now: number, cutoff: number]>({ name: 'curationRedaction.reportCandidates', sql: reportSql.candidates });
const reportBodies = write<Scope>({ name: 'curationRedaction.reportBodies', sql: reportSql.bodies });
const reportText = write<Scope>({ name: 'curationRedaction.reportText', sql: reportSql.reports });

/** Clears the curation records of every decision that names `note`, or any erased note when none is given; it belongs in the commit that erases the note or writes the records. */
export function curationRedactionWrites(now: number, note?: { project: string; id: string }): Bound[] {
  const scope: Scope = [note?.project ?? null, note?.id ?? null];
  return [clearWork.bind(...scope), clearAnswers.bind(...scope), closeUnits.bind(...scope), clearSnapshots.bind(...scope), clearReasons.bind(...scope),
    reportCandidates.bind(...scope, now, now - BLOB_RESERVATION_TTL_MS), reportBodies.bind(...scope), reportText.bind(...scope)];
}

type Row = Readonly<Record<string, unknown>>;
/** Carried decisions as `{project,key,notes}` in slot `?1`, narrowed to those naming a note erased here. */
const CARRIED_ERASED = `SELECT json_extract(d.value,'$.project'),json_extract(d.value,'$.key') FROM json_each(?1) d
  WHERE EXISTS(SELECT 1 FROM json_each(d.value,'$.notes') n CROSS JOIN spores s ON s.project_id=json_extract(d.value,'$.project') AND s.id=n.value WHERE s.erased_at IS NOT NULL)`;
const clearCarriedSnapshots = write<[decisions: string]>({
  name: 'curationRedaction.carriedSnapshots', sql: `${SNAPSHOTS_CLEARED} AND (project_id,unit_id) IN (${CARRIED_ERASED})`,
});
const clearCarriedReasons = write<[decisions: string]>({
  name: 'curationRedaction.carriedReasons', sql: `UPDATE resolution_events SET reason=NULL WHERE reason IS NOT NULL AND action='consolidate' AND (project_id,new_spore_id) IN (${CARRIED_ERASED})`,
});

/** Tables whose carried rows hold a decision's participants one row each, so a batch can hold one participant without the others. */
const CARRIED_DECISIONS: Readonly<Record<string, { key: string; holds: (row: Row) => boolean; clear: typeof clearCarriedReasons }>> = {
  spore_curation_unit_members: { key: 'unit_id', holds: () => true, clear: clearCarriedSnapshots },
  resolution_events: { key: 'new_spore_id', holds: row => row.action === 'consolidate' && typeof row.new_spore_id === 'string', clear: clearCarriedReasons },
};
const REDACTED_TABLES: ReadonlySet<string> = new Set(['spores', 'spore_curation_work', 'spore_curation_units', 'spore_curation_unit_members', 'spore_curation_answers',
  'resolution_events', 'agent_reports', 'run_bodies']);

/**
 * The redaction a batch of carried rows commits with: the decisions this store already knows name an erased note, and those the
 * carried rows name one in, read from all of the table's rows because a decision's participants can land in different batches.
 */
export function carriedCurationRedaction(table: string, rows: readonly Row[]): (chunk: readonly Row[], now: number) => Bound[] {
  if (!REDACTED_TABLES.has(table)) return () => [];
  const carried = CARRIED_DECISIONS[table];
  if (carried === undefined) return (_chunk, now) => curationRedactionWrites(now);
  const decisionOf = (row: Row) => JSON.stringify([row.project_id, row[carried.key]]);
  const decisions = new Map<string, { project: unknown; key: unknown; notes: unknown[] }>();
  for (const row of rows) {
    if (!carried.holds(row)) continue;
    const key = decisionOf(row);
    const decision = decisions.get(key) ?? { project: row.project_id, key: row[carried.key], notes: [] };
    decision.notes.push(row.spore_id);
    decisions.set(key, decision);
  }
  return (chunk, now) => {
    const named = [...new Set(chunk.filter(carried.holds).map(decisionOf))].map(key => decisions.get(key));
    return [...curationRedactionWrites(now), ...(named.length === 0 ? [] : [carried.clear.bind(JSON.stringify(named))])];
  };
}
