import { PROJECT_ID_SEGMENT } from '@goondocks/myco-shared/member-protocol';
import type { membershipStart } from '@goondocks/myco-shared/vocabulary';
import { MEMBER_ID_SEGMENT } from '../../constants.js';
import type { RelationalStore } from '../../core/adapters.js';
import { clampLimit, type Page } from '../../read/scope.js';
import { read, rows } from '../index.js';

/** One person in one project now: how they came to be in it, when and by whom. */
export interface MembershipRow {
  memberId: string;
  memberRevokedAt: number | null;
  projectId: string;
  projectName: string | null;
  projectArchivedAt: number | null;
  via: typeof membershipStart.values[number];
  addedBy: string;
  addedAt: number;
  /** Names this membership among all the person has had there: what ending it asks for. */
  startRevision: number;
}

interface PairKey { memberId: string; projectId: string }
const PAIR = new RegExp(`^(${MEMBER_ID_SEGMENT}):(${PROJECT_ID_SEGMENT})$`);

/** A page position is the pair it ends on. Null when the text is not one. */
export function decodePair(cursor: string): PairKey | null {
  const [, memberId, projectId] = PAIR.exec(cursor) ?? [];
  return memberId === undefined || projectId === undefined ? null : { memberId, projectId };
}
const encodePair = ({ memberId, projectId }: PairKey): string => `${memberId}:${projectId}`;

const columns = `SELECT c.member_id AS memberId,m.revoked_at AS memberRevokedAt,
    c.project_id AS projectId,p.name AS projectName,p.archived_at AS projectArchivedAt,c.via,c.added_by AS addedBy,c.added_at AS addedAt,c.start_revision AS startRevision`;
const beside = 'JOIN members m ON m.id=c.member_id JOIN projects p ON p.project_id=c.project_id';
const everyone = read<[member: string, project: string, limit: number], MembershipRow>({
  name: 'membershipPage.all', sql: `${columns} FROM project_memberships c ${beside}
    WHERE (c.member_id,c.project_id)>(?1,?2) ORDER BY c.member_id,c.project_id LIMIT ?3`,
});
const ofMember = read<[member: string, project: string, limit: number], MembershipRow>({
  name: 'membershipPage.member', sql: `${columns} FROM project_memberships c ${beside}
    WHERE c.member_id=?1 AND c.project_id>?2 ORDER BY c.project_id LIMIT ?3`,
});
const ofProject = read<[project: string, member: string, limit: number], MembershipRow>({
  name: 'membershipPage.project', sql: `${columns} FROM project_memberships c INDEXED BY idx_project_members ${beside}
    WHERE c.project_id=?1 AND c.member_id>?2 ORDER BY c.member_id LIMIT ?3`,
});

/** Who is in which project now, by person and then project: everyone, one person's projects, or one project's people. */
export async function membershipPage(db: RelationalStore, of: { memberId?: string; projectId?: string }, opts: { limit?: number; after?: PairKey }): Promise<Page<MembershipRow>> {
  const limit = clampLimit(opts.limit), { memberId = '', projectId = '' } = opts.after ?? {};
  const found = await rows(db, of.projectId !== undefined ? ofProject.bind(of.projectId, memberId, limit + 1)
    : of.memberId !== undefined ? ofMember.bind(of.memberId, projectId, limit + 1) : everyone.bind(memberId, projectId, limit + 1));
  const held = found.slice(0, limit);
  return { rows: held, cursor: found.length > limit ? encodePair(held.at(-1)!) : null };
}
