import { membershipUpgradePhase, membershipUpgradeSource } from '@goondocks/myco-shared/vocabulary';
import { personMemberSql } from '../../auth/member-kind.js';
import type { RelationalStore } from '../../core/adapters.js';
import { clampLimit, type Page } from '../../read/scope.js';
import { commit, first, read, readSet, rows, write } from '../index.js';
import { inNoneMeantSql } from './held-people.js';

const phase = membershipUpgradePhase.key;
const source = membershipUpgradeSource.key;
export type PlacementSource = typeof membershipUpgradeSource.values[number];

interface PlacementRow {
  phase: typeof membershipUpgradePhase.values[number];
  generation: number;
  completedAt: number | null;
  people: number;
  projects: number;
  unresolved: number;
  unresolvedBySource: string;
  endedSignIns: number;
  endedCodes: number;
  dismissedAt: number | null;
  dismissedBy: string | null;
}
/** What the server's placing of people in projects did, and who has since said it is reviewed. */
export interface PlacementSummary extends Omit<PlacementRow, 'unresolvedBySource'> { unresolvedBySource: Partial<Record<PlacementSource, number>> }

/** An import's unfinished placement leaves the record running under its artifact, and the record reads as it stood before it. */
const STANDS = `CASE WHEN u.phase='${phase.running}' AND u.restore_digest IS NOT NULL THEN IIF(u.completed_at>0,'${phase.complete}','${phase.fresh}') ELSE u.phase END`;
const summary = read<[], PlacementRow>({
  name: 'placementReview.summary',
  sql: `SELECT ${STANDS} AS phase,u.generation,u.completed_at AS completedAt,u.people,u.projects,u.unresolved,u.unresolved_by_source AS unresolvedBySource,
      u.ended_credentials AS endedSignIns,u.ended_codes AS endedCodes,u.dismissed_at AS dismissedAt,u.dismissed_by AS dismissedBy
    FROM project_membership_upgrade u WHERE u.id=1`,
});
function told(row: PlacementRow | null | undefined): PlacementSummary {
  if (!row) throw new Error('The placement record is missing');
  return { ...row, unresolvedBySource: JSON.parse(row.unresolvedBySource) as PlacementSummary['unresolvedBySource'] };
}
/** The members in no project on a server that never had anyone to place. They see no project, and only an administrator can change that. Someone who within the week left the last one they were in, or was taken out of it, while it was in use is meant to be in none. */
const alone = read<[now: number], { id: string }>({
  name: 'placementReview.alone',
  sql: `SELECT m.id FROM members m WHERE ${personMemberSql('m.id')} AND m.role='member' AND m.revoked_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM project_memberships c WHERE c.member_id=m.id) AND NOT ${inNoneMeantSql('m.id', '?1')}
    AND EXISTS (SELECT 1 FROM project_membership_upgrade u WHERE u.id=1 AND ${STANDS}='${phase.fresh}') ORDER BY m.id`,
});
export const membersInNoProject = async (db: RelationalStore, now: number): Promise<string[]> => (await rows(db, alone.bind(now))).map(({ id }) => id);

export const placementSummary = async (db: RelationalStore): Promise<PlacementSummary> => told(await first(db, summary.bind()));

const dismiss = write<[generation: number, at: number, actor: string]>({
  name: 'placementReview.dismiss',
  sql: `UPDATE project_membership_upgrade AS u SET dismissed_at=?2,dismissed_by=?3
    WHERE u.id=1 AND u.generation=?1 AND ${STANDS}='${phase.complete}' AND u.dismissed_at IS NULL`,
});
/** Records who reviewed one finished placement. The first to say so stays; null where that placement is not the one that stands. */
export async function dismissPlacement(db: RelationalStore, generation: number, actor: string, now: number): Promise<PlacementSummary | null> {
  const [, after] = await commit(db, dismiss.bind(generation, now, actor), summary.bind());
  const held = told(after.results[0]);
  return held.phase === phase.complete && held.generation === generation ? held : null;
}

interface UnresolvedRow { sourceKey: string; projectId: string | null; projectName: string | null }
/** A record whose person could not be proven: its own key, and its project where the key names one. */
export interface UnresolvedRecord { key: string[]; projectId: string | null; projectName: string | null }
export interface UnresolvedKey { generation: number; after: string }

/** A page position names the placement it was read from, so a later placement never continues an earlier one's list. */
export function decodeUnresolved(cursor: string): UnresolvedKey | null {
  const [, generation, after] = /^(\d{1,15}):(\[.*\])$/.exec(cursor) ?? [];
  if (generation === undefined || after === undefined) return null;
  try {
    const key = JSON.parse(after) as unknown[];
    return key.length > 0 && key.every(part => typeof part === 'string') ? { generation: Number(generation), after } : null;
  } catch { return null; }
}

const unresolved = read<[source: string, after: string, limit: number], UnresolvedRow>({
  name: 'placementReview.unresolved',
  sql: `SELECT r.source_key AS sourceKey,p.project_id AS projectId,p.name AS projectName
    FROM project_membership_upgrade_review r LEFT JOIN projects p
      ON ?1 IN ('${source.sessions}','${source.spores}','${source.plans}') AND p.project_id=json_extract(r.source_key,'$[0]')
    WHERE r.generation=(SELECT generation FROM project_membership_upgrade WHERE id=1) AND r.source=?1 AND r.source_key>?2
    ORDER BY r.source_key LIMIT ?3`,
});

/** One source's unresolved records in the placement that stands, or null for a position in an earlier one. */
export async function unresolvedPage(db: RelationalStore, of: PlacementSource, opts: { limit?: number; after?: UnresolvedKey }): Promise<Page<UnresolvedRecord> | null> {
  const limit = clampLimit(opts.limit);
  const [standing, found] = await readSet(db, summary.bind(), unresolved.bind(of, opts.after?.after ?? '', limit + 1));
  const { generation } = told(standing[0]);
  if (opts.after !== undefined && opts.after.generation !== generation) return null;
  const held = found.slice(0, limit);
  return {
    rows: held.map(({ sourceKey, ...project }) => ({ key: JSON.parse(sourceKey) as string[], ...project })),
    cursor: found.length > limit ? `${generation}:${held.at(-1)!.sourceKey}` : null,
  };
}
