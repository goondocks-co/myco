import { trigger } from '../ddl.js';
import { read, write } from '../index.js';
import { holderReleaseCandidatesSql } from '../storage/release-queue.js';
import type { DeletionPhase, RecordedCandidate } from '../sessions/deletion-phases.js';
import { referenceMatch, runInstructionSessionSql, runTargetDeletedSql, SESSION_REDACTIONS } from '../sessions/deletion-references.js';

const reportsErased = "summary='',details=NULL,audit=NULL";
/** The columns an erase clears of a report, and whether row `alias` has been cleared. */
export const REPORT_TEXT = { columns: ['summary', 'details', 'audit'], erased: (alias: string) => `(${alias}.summary='' AND ${alias}.details IS NULL AND ${alias}.audit IS NULL)` };
const bodies = "'report_details','report_audit'";
const hasInline = (alias = '') => `(${alias}summary<>'' OR ${alias}details IS NOT NULL OR ${alias}audit IS NOT NULL)`;
const REPORT_TEXT_INDEX = 'idx_agent_reports_session_content';
export const reportSessionContentIndex = `CREATE INDEX IF NOT EXISTS ${REPORT_TEXT_INDEX} ON agent_reports(project_id,run_id,id) WHERE ${hasInline()}`;
const reportKeys = "SELECT json_extract(value,'$[0]') FROM json_each(?1)";
const selectedBodies = `SELECT b.project_id,b.run_id,b.body_kind,b.item_id,b.key FROM agent_reports rp
  JOIN run_bodies b ON (b.project_id,b.run_id)=(rp.project_id,rp.run_id)
  WHERE rp.id IN (${reportKeys}) AND b.body_kind IN (${bodies}) AND b.item_id=rp.id`;
const candidates = write<[keys: string, now: number, cutoff: number], RecordedCandidate>({
  name: 'deletion.reportCandidates',
  sql: `${holderReleaseCandidatesSql(`(${selectedBodies}) held JOIN blobs b USING(project_id,key)`, '?2', '?3')} RETURNING project_id,key`,
});
const removeBodies = write<[keys: string]>({
  name: 'deletion.eraseReportBodies', sql: `DELETE FROM run_bodies WHERE (project_id,run_id,body_kind,item_id) IN
    (SELECT project_id,run_id,body_kind,item_id FROM (${selectedBodies}))`,
});
const redactReports = write<[keys: string], { removed: number }>({
  name: 'deletion.eraseReportText', sql: `UPDATE agent_reports SET ${reportsErased} WHERE id IN (${reportKeys}) RETURNING 0 AS removed`,
});

/**
 * The SQL that erases the reports of the runs `runs` selects as `(project_id,run_id)`: a moved text's blob becomes a release
 * candidate before its reference goes, and the text still held in the row is cleared. `inputs` is a leading `WITH` clause.
 */
export function runReportErasureSql(inputs: string, runs: string, now: string, cutoff: string): { candidates: string; bodies: string; reports: string } {
  const moved = `body_kind IN (${bodies}) AND (project_id,run_id) IN (${runs})`;
  return {
    candidates: `${inputs} ${holderReleaseCandidatesSql(`(SELECT DISTINCT project_id,key FROM run_bodies WHERE ${moved}) held JOIN blobs b USING(project_id,key)`, now, cutoff)}`,
    bodies: `${inputs} DELETE FROM run_bodies WHERE ${moved}`,
    reports: `${inputs} UPDATE agent_reports SET ${reportsErased} WHERE (project_id,run_id) IN (${runs}) AND ${hasInline()}`,
  };
}

export function dedicatedRunReportsPhase(): DeletionPhase {
  const references = SESSION_REDACTIONS.get('agent_runs')!;
  const queries = (project: string, session: string) => references.map(({ reference }) => {
    const owned = `r.project_id=${project} AND ${referenceMatch(reference, session, 'r.')} AND ${runInstructionSessionSql('r')}=${session}`;
    const inline = `SELECT rp.id FROM agent_runs r CROSS JOIN agent_reports rp INDEXED BY ${REPORT_TEXT_INDEX}
      ON (rp.project_id,rp.run_id)=(r.project_id,r.id) WHERE ${owned} AND ${hasInline('rp.')}`;
    const moved = (kind: string) => `SELECT rp.id FROM agent_runs r CROSS JOIN run_bodies b ON (b.project_id,b.run_id)=(r.project_id,r.id)
      CROSS JOIN agent_reports rp ON rp.id=b.item_id AND (rp.project_id,rp.run_id)=(b.project_id,b.run_id)
      WHERE ${owned} AND b.body_kind='${kind}'`;
    return [inline, moved('report_details'), moved('report_audit')];
  });
  return {
    name: 'agent_reports', table: 'agent_reports', redacts: true,
    pages: queries('?1', '?2').map((sources, index) => read<[project: string, session: string, limit: number], { id: number }>({
      name: `deletion.dedicatedReportPage${index}`, sql: `${sources.map(source => `SELECT id FROM (${source} LIMIT ?3)`).join(' UNION ')} LIMIT ?3`,
    })),
    remainingTerm: (project, session) => queries(project, session).map(sources => `EXISTS (${sources.join(' UNION ALL ')} LIMIT 1)`).join(' OR '),
    statements: (keys, _session, cutoff, now) => ({
      before: [], recorded: [candidates.bind(keys, now, cutoff)], beforeRedaction: [removeBodies.bind(keys)], removed: redactReports.bind(keys),
    }),
  };
}

export function reportSessionRedactionTriggers() {
  const when = `${hasInline('NEW.')} AND EXISTS (
    SELECT 1 FROM agent_runs r WHERE (r.project_id,r.id)=(NEW.project_id,NEW.run_id) AND ${runTargetDeletedSql('r')})`;
  const redact = `UPDATE agent_reports SET ${reportsErased} WHERE id=NEW.id`;
  return [
    trigger('agent_reports_redact_deleted_session_insert', 'agent_reports', 'INSERT', redact, when),
    trigger('agent_reports_redact_deleted_session_update', 'agent_reports', 'UPDATE OF summary,details,audit', redact, when),
  ];
}
