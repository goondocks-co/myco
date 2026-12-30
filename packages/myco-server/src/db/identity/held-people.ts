import { membershipVia } from '@goondocks/myco-shared/vocabulary';
import { personMemberSql } from '../../auth/member-kind.js';
import type { RelationalStore } from '../../core/adapters.js';
import { standingSql } from '../auth/visibility.js';
import { commit, pickedRows, read, rows, write, type Bound } from '../index.js';
import { projectRemoteName } from '../storage/project-remote-name.js';

const HOUR_MS = 60 * 60 * 1000;
/** A person refused again within this long is already recorded. */
const HELD_RECORD_INTERVAL_MS = HOUR_MS;
/**
 * How long after the last recorded refusal a person still counts as held: seven days, and the interval in which a later
 * one went unrecorded. A refusal later than that starts anew, undismissed.
 */
const HELD_SHOWN_MS = 7 * 24 * HOUR_MS + HELD_RECORD_INTERVAL_MS;
/** How long after a person left a Project or was taken out of it being outside it is what was meant, and nothing to ask an administrator about. */
const EXIT_MEANT_MS = 7 * 24 * HOUR_MS;
/** Whether the latest entry of the history `e` among `entries` is an exit younger than `EXIT_MEANT_MS`, and `also` holds of it. */
const latestMeantSql = (entries: string, now: string, also = ''): string => `COALESCE((SELECT e.via IN ('${membershipVia.key.leave}','${membershipVia.key.remove}') AND e.at>${now}-${EXIT_MEANT_MS}${also}
      FROM project_membership_history e WHERE ${entries} ORDER BY e.revision DESC LIMIT 1),0)`;
/** Whether `member`, who is outside `project`, is outside it on purpose. */
const outsideMeantSql = (member: string, project: string, now: string): string => latestMeantSql(`e.member_id=${member} AND e.project_id=${project}`, now);
/**
 * Whether `member`, who is in no Project, is in none on purpose: the last to end was a Project in use, and they left it or
 * were taken out. The removal of a Project ends its memberships as an exit does, and only an archived one is removed.
 */
export const inNoneMeantSql = (member: string, now: string): string => latestMeantSql(`e.member_id=${member}`, now,
  ' AND NOT EXISTS (SELECT 1 FROM projects ep WHERE ep.project_id=e.project_id AND ep.archived_at<=e.at)');
/** The most people one read names. */
const HELD_LISTED = 50;

/** The repository a person was refused: by the Project that holds it, or by its remote where only that is known. */
export type HeldRepository = { projectId: string } | { remote: string };

const record = write<[member: string, project: string | null, now: number, remote: string | null]>({
  name: 'heldPeople.record',
  sql: `INSERT INTO project_held_people AS h(member_id,project_id,first_refused_at,last_refused_at)
    SELECT m.id,p.project_id,?3,?3 FROM members m JOIN projects p ON p.project_id=COALESCE(?2,(SELECT project_id FROM project_remotes WHERE remote=?4))
    WHERE m.id=?1 AND ${personMemberSql('m.id')} AND m.revoked_at IS NULL AND p.archived_at IS NULL AND NOT ${standingSql('m.id', 'p.project_id')}
      AND NOT ${outsideMeantSql('m.id', 'p.project_id', '?3')}
    ON CONFLICT(member_id,project_id) DO UPDATE SET last_refused_at=excluded.last_refused_at,
      first_refused_at=IIF(excluded.last_refused_at-h.last_refused_at>=${HELD_SHOWN_MS},excluded.first_refused_at,h.first_refused_at),
      dismissed_at=IIF(excluded.last_refused_at-h.last_refused_at>=${HELD_SHOWN_MS},NULL,h.dismissed_at),
      dismissed_by=IIF(excluded.last_refused_at-h.last_refused_at>=${HELD_SHOWN_MS},NULL,h.dismissed_by)
    WHERE excluded.last_refused_at-h.last_refused_at>=${HELD_RECORD_INTERVAL_MS}`,
});
/** Records that a person's machine was refused a repository of a Project they are not in, unless they were taken out of it or left within `EXIT_MEANT_MS`. */
export const recordHeldPerson = async (db: RelationalStore, memberId: string, held: HeldRepository, now: number): Promise<void> => {
  await commit(db, 'projectId' in held ? record.bind(memberId, held.projectId, now, null) : record.bind(memberId, null, now, projectRemoteName(held.remote)));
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

const moved = (name: string, key: 'project_id' | 'member_id') => write<[id: string]>({
  name: `heldPeople.${name}`,
  sql: `UPDATE change_marks SET revision=revision+1 WHERE kind='attention' AND EXISTS (SELECT 1 FROM project_held_people WHERE ${key}=?1 AND dismissed_at IS NULL)`,
});
const projectMoved = moved('projectMoved', 'project_id'), memberMoved = moved('memberMoved', 'member_id');
/** For the commit that renames, archives or restores a Project: an open page that names it for held work reads again. */
export const heldProjectMoved = (projectId: string): Bound => projectMoved.bind(projectId);
/** For the commit that names a person or changes their role: an open page that names them for held work reads again. */
export const heldMemberMoved = (memberId: string): Bound => memberMoved.bind(memberId);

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
  sql: `DELETE FROM project_held_people WHERE ${pickedRows('project_held_people', ['member_id', 'project_id'],
    'SELECT member_id,project_id FROM project_held_people WHERE last_refused_at<=?1 ORDER BY last_refused_at LIMIT ?2')}`,
});
/** Forgets people not refused for `HELD_SHOWN_MS`, at most `batch` of them, longest ago first. */
export const pruneHeldPeople = async (db: RelationalStore, now: number, batch: number): Promise<void> => {
  await commit(db, prune.bind(now - HELD_SHOWN_MS, batch));
};
