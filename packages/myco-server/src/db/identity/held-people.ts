import { personMemberSql } from '../../auth/member-kind.js';
import type { RelationalStore } from '../../core/adapters.js';
import { standingSql } from '../auth/visibility.js';
import { commit, read, rows, write, type Bound } from '../index.js';

const HOUR_MS = 60 * 60 * 1000;
/** A person refused again within this long is already recorded. */
const HELD_RECORD_INTERVAL_MS = HOUR_MS;
/** How long after the last refusal a person still counts as held. A refusal later than that starts anew, undismissed. */
export const HELD_SHOWN_MS = 7 * 24 * HOUR_MS;
/** The most people one read names. */
const HELD_LISTED = 50;

const record = write<[member: string, project: string, now: number]>({
  name: 'heldPeople.record',
  sql: `INSERT INTO project_held_people AS h(member_id,project_id,first_refused_at,last_refused_at)
    SELECT m.id,p.project_id,?3,?3 FROM members m JOIN projects p ON p.project_id=?2
    WHERE m.id=?1 AND ${personMemberSql('m.id')} AND m.revoked_at IS NULL AND p.archived_at IS NULL AND NOT ${standingSql('m.id', 'p.project_id')}
    ON CONFLICT(member_id,project_id) DO UPDATE SET last_refused_at=excluded.last_refused_at,
      first_refused_at=IIF(excluded.last_refused_at-h.last_refused_at>=${HELD_SHOWN_MS},excluded.first_refused_at,h.first_refused_at),
      dismissed_at=IIF(excluded.last_refused_at-h.last_refused_at>=${HELD_SHOWN_MS},NULL,h.dismissed_at),
      dismissed_by=IIF(excluded.last_refused_at-h.last_refused_at>=${HELD_SHOWN_MS},NULL,h.dismissed_by)
    WHERE excluded.last_refused_at-h.last_refused_at>=${HELD_RECORD_INTERVAL_MS}`,
});
/** Records that a person's machine was refused a repository of a Project they are not in. */
export const recordHeldPerson = async (db: RelationalStore, memberId: string, projectId: string, now: number): Promise<void> => {
  await commit(db, record.bind(memberId, projectId, now));
};

export interface HeldPerson { memberId: string; memberLabel: string | null; projectId: string; projectName: string; since: number; latestAt: number }
const listed = read<[after: number, limit: number], HeldPerson>({
  name: 'heldPeople.listed',
  sql: `SELECT m.id AS memberId,m.label AS memberLabel,p.project_id AS projectId,p.name AS projectName,h.first_refused_at AS since,h.last_refused_at AS latestAt
    FROM project_held_people h JOIN members m ON m.id=h.member_id JOIN projects p ON p.project_id=h.project_id
    WHERE h.last_refused_at>?1 AND h.dismissed_at IS NULL AND m.revoked_at IS NULL AND p.archived_at IS NULL AND NOT ${standingSql('m.id', 'p.project_id')}
    ORDER BY h.first_refused_at,h.member_id,h.project_id LIMIT ?2`,
});
/** The people refused in the last `HELD_SHOWN_MS` whom nobody has added or dismissed, longest held first. */
export const heldPeople = (db: RelationalStore, now: number): Promise<HeldPerson[]> => rows(db, listed.bind(now - HELD_SHOWN_MS, HELD_LISTED));

const dismiss = write<[member: string, project: string, now: number, actor: string]>({
  name: 'heldPeople.dismiss',
  sql: 'UPDATE project_held_people SET dismissed_at=?3,dismissed_by=?4 WHERE member_id=?1 AND project_id=?2 AND dismissed_at IS NULL',
});
/** Dismisses one person's held work in one Project. The first to say so stays. */
export const dismissHeldPerson = async (db: RelationalStore, memberId: string, projectId: string, actor: string, now: number): Promise<void> => {
  await commit(db, dismiss.bind(memberId, projectId, now, actor));
};

const joined = write<[pairs: string]>({
  name: 'heldPeople.joined',
  sql: `DELETE FROM project_held_people WHERE (member_id,project_id) IN
    (SELECT json_extract(value,'$.memberId'),json_extract(value,'$.projectId') FROM json_each(?1))`,
});
/** For the commit that puts people in Projects: nobody it names is held there any more. */
export const endHeldPairs = (pairs: string): Bound => joined.bind(pairs);

const prune = write<[before: number, batch: number]>({
  name: 'heldPeople.prune',
  sql: `DELETE FROM project_held_people WHERE (member_id,project_id) IN
    (SELECT member_id,project_id FROM project_held_people WHERE last_refused_at<=?1 ORDER BY last_refused_at LIMIT ?2)`,
});
/** Forgets people not refused for `HELD_SHOWN_MS`, at most `batch` of them, longest ago first. */
export const pruneHeldPeople = async (db: RelationalStore, now: number, batch: number): Promise<void> => {
  await commit(db, prune.bind(now - HELD_SHOWN_MS, batch));
};
