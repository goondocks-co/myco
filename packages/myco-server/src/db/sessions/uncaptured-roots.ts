import type { EnclosingFolder } from '@goondocks/myco-shared/member-protocol';
import { HARNESS_MEMBER_ID } from '../../constants.js';
import type { RelationalStore } from '../../core/adapters.js';
import type { AdmittedProjects, Page } from '../../read/scope.js';
import { admittedStatement, bindAdmitted } from '../auth/admitted-page.js';
import { rows } from '../index.js';
import { machineInContactSql } from '../runners/machine-contact.js';
import { CONNECT_ROOTS_LEAF } from '../settings/admission.js';
import { projectRemoteNameSql } from '../storage/project-remote-name.js';

/**
 * The repositories machines in contact could not capture, as "Needs you" shows them: a member's own, whatever
 * their role, for only they can connect or dismiss one. A repository is named by its folder name, and the folders
 * around it by theirs, which no one else reads.
 */

/** One repository a machine could not capture. */
export interface UncapturedRoot {
  machineId: string;
  rootKey: string;
  member: { id: string; label: string | null };
  label: string;
  remote: string | null;
  reason: string;
  misses: number;
  held: string;
  firstSeenAt: number;
  lastSeenAt: number;
  folders: readonly EnclosingFolder[];
}

/** What sorting waiting repositories into folders reads of each. */
export type WaitingRoot = Pick<UncapturedRoot, 'machineId' | 'rootKey' | 'label' | 'remote' | 'held' | 'folders'>;

interface UncapturedRow {
  machine_id: string; root_key: string; label: string; held: string; folders: string | null;
  member_id: string; member_label: string | null; remote: string | null;
  reason: string; misses: number; first_seen_at: number; last_seen_at: number;
}

const toRoot = (row: UncapturedRow): UncapturedRoot => ({
  machineId: row.machine_id,
  rootKey: row.root_key,
  label: row.label,
  held: row.held,
  folders: row.folders === null ? [] : JSON.parse(row.folders) as EnclosingFolder[],
  member: { id: row.member_id, label: row.member_id === HARNESS_MEMBER_ID ? 'Myco' : row.member_label },
  remote: row.remote,
  reason: row.reason,
  misses: Number(row.misses),
  firstSeenAt: Number(row.first_seen_at),
  lastSeenAt: Number(row.last_seen_at),
});

/** An archived Project the reader may see. */
const SEEN_ARCHIVED = 'p.archived_at IS NOT NULL AND p.project_id IN (SELECT project_id FROM v)';
/**
 * "Archived" tells of a Project, so it is said only where the reader may see that Project; otherwise the server only
 * refused it. The connections a member chose are opened once for the whole list. They are asked for as what is so, and
 * last: under a NOT, each repository they do not name would read them all.
 */
const REASON = `CASE WHEN u.reason<>'archived' THEN u.reason
  WHEN EXISTS (SELECT 1 FROM project_remotes r JOIN projects p ON p.project_id=r.project_id WHERE r.remote=${projectRemoteNameSql('u.remote')} AND ${SEEN_ARCHIVED})
    OR (u.machine_id, u.root_key) IN (SELECT s.machine_id, j.key FROM machine_claims c CROSS JOIN machine_settings s ON s.machine_id=c.machine_id AND s.leaf='${CONNECT_ROOTS_LEAF}'
      CROSS JOIN json_each(CASE WHEN json_valid(s.value) THEN s.value END) j CROSS JOIN projects p ON p.project_id=j.value
      WHERE c.member_id={member} AND j.type='text' AND ${SEEN_ARCHIVED})
  THEN u.reason ELSE 'refused' END`;
/** The most repositories one page answers: the most recently missed, which are the ones still being worked in. */
export const UNCAPTURED_PAGE_LIMIT = 100;

/**
 * Every repository the member's own machines in contact could not capture: a former machine never connects one it is
 * told to. What is the same for all of them, which machines are in contact and the member's name, is read once and not
 * for each, so the read follows the repositories alone. One with no folder left whose remote a Project holds by now has
 * nothing to be connected to, whoever is in that Project.
 */
const ownWaiting = admittedStatement<UncapturedRow>('uncaptured.ownWaiting', `SELECT u.machine_id, u.root_key, u.member_id,
    (SELECT m.label FROM members m WHERE m.id={member}) AS member_label, u.label, u.remote, ${REASON} AS reason, u.misses, u.held, u.first_seen_at, u.last_seen_at, u.folders
  FROM uncaptured_roots u INDEXED BY idx_uncaptured_roots_member_recent
  WHERE u.member_id={member} AND u.machine_id IN (SELECT mc.machine_id FROM machine_claims mc WHERE mc.member_id={member} AND ${machineInContactSql('mc.machine_id', '{now}')})
    AND NOT (u.reason='folder_gone' AND EXISTS (SELECT 1 FROM project_remotes r WHERE r.remote=${projectRemoteNameSql('u.remote')}))
  ORDER BY u.last_seen_at DESC, u.machine_id DESC, u.root_key DESC`, { archived: true });

interface UncapturedKey { lastSeenAt: number; machineId: string; rootKey: string }

const PREFIX = 'u1:';

/** The refusal of a cursor this list did not issue. */
export const UNCAPTURED_CURSOR_REFUSAL = 'malformed cursor: this list pages by the `cursor` its last answer returned, exactly as returned. Nothing was read: request the first page again without a cursor.';

const encodeCursor = (key: UncapturedKey) => `${PREFIX}${key.lastSeenAt}:${encodeURIComponent(key.machineId)}:${encodeURIComponent(key.rootKey)}`;

/** The key a page continues after, or null when the text is not a cursor this list issued. */
export function decodeUncapturedCursor(text: string): UncapturedKey | null {
  if (!text.startsWith(PREFIX)) return null;
  const parts = text.slice(PREFIX.length).split(':');
  if (parts.length !== 3 || parts[0] === '' || parts[1] === '' || parts[2] === '') return null;
  const lastSeenAt = Number(parts[0]);
  if (!Number.isSafeInteger(lastSeenAt)) return null;
  try {
    return { lastSeenAt, machineId: decodeURIComponent(parts[1]!), rootKey: decodeURIComponent(parts[2]!) };
  } catch {
    return null;
  }
}

/** Whose repositories, and the Projects that member may be told of. */
interface UncapturedReader { memberId: string; admitted: AdmittedProjects; now: number }

const isAfter = (root: UncapturedRoot, key: UncapturedKey): boolean => root.lastSeenAt !== key.lastSeenAt ? root.lastSeenAt < key.lastSeenAt
  : root.machineId !== key.machineId ? root.machineId < key.machineId : root.rootKey < key.rootKey;

/**
 * One page of the repositories a member's own machines in contact at `now` hold, the most recently missed first, ties held
 * apart by machine and root so a page boundary never skips or repeats one; and `waiting`, all of them. With `only`, both
 * hold just the repositories it keeps. A page is cut
 * from the whole list because what it says of the folders is told over the whole list.
 */
export async function listUncaptured(db: RelationalStore, { memberId, admitted, now }: UncapturedReader, opts: { cursor?: string; only?: (root: UncapturedRoot) => boolean } = {}): Promise<Page<UncapturedRoot> & { waiting: UncapturedRoot[] }> {
  const key = opts.cursor === undefined ? null : decodeUncapturedCursor(opts.cursor);
  if (opts.cursor !== undefined && key === null) return { rows: [], cursor: null, waiting: [] };
  const waiting = (await rows(db, bindAdmitted(ownWaiting, admitted, { member: memberId, now }))).map(toRoot).filter(opts.only ?? (() => true));
  const left = key === null ? waiting : waiting.filter(root => isAfter(root, key));
  const page = left.slice(0, UNCAPTURED_PAGE_LIMIT);
  return { rows: page, cursor: left.length > page.length ? encodeCursor(page.at(-1)!) : null, waiting };
}
