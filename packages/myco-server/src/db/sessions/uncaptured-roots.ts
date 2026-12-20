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
export type WaitingRoot = Pick<UncapturedRoot, 'machineId' | 'rootKey' | 'label' | 'held' | 'folders'>;

interface WaitingRow { machine_id: string; root_key: string; label: string; held: string; folders: string | null }
interface UncapturedRow extends WaitingRow {
  member_id: string; member_label: string | null; remote: string | null;
  reason: string; misses: number; first_seen_at: number; last_seen_at: number;
}

const toWaiting = (row: WaitingRow): WaitingRoot => ({
  machineId: row.machine_id,
  rootKey: row.root_key,
  label: row.label,
  held: row.held,
  folders: row.folders === null ? [] : JSON.parse(row.folders) as EnclosingFolder[],
});

const toRoot = (row: UncapturedRow): UncapturedRoot => ({
  ...toWaiting(row),
  member: { id: row.member_id, label: row.member_id === HARNESS_MEMBER_ID ? 'Myco' : row.member_label },
  remote: row.remote,
  reason: row.reason,
  misses: Number(row.misses),
  firstSeenAt: Number(row.first_seen_at),
  lastSeenAt: Number(row.last_seen_at),
});

/** Whether a Project the repository would join is archived and one the reader may see. */
const seenArchived = (project: string) => `EXISTS (SELECT 1 FROM projects p WHERE p.project_id=${project} AND p.archived_at IS NOT NULL AND p.project_id IN (SELECT project_id FROM v))`;
/** "Archived" tells of a Project, so it is said only where the reader may see that Project; otherwise the server only refused it. */
const REASON = `CASE WHEN u.reason='archived' AND NOT (
    ${seenArchived(`(SELECT r.project_id FROM project_remotes r WHERE r.remote=${projectRemoteNameSql('u.remote')})`)}
    OR ${seenArchived(`(SELECT j.value FROM machine_settings s, json_each(CASE WHEN json_valid(s.value) THEN s.value END) j
      WHERE s.machine_id=u.machine_id AND s.leaf='${CONNECT_ROOTS_LEAF}' AND j.key=u.root_key AND j.type='text')`)})
  THEN 'refused' ELSE u.reason END`;
const COLUMNS = `u.machine_id, u.root_key, u.member_id, m.label AS member_label, u.label, u.remote, ${REASON} AS reason, u.misses, u.held, u.first_seen_at, u.last_seen_at, u.folders`;
const FROM = 'uncaptured_roots u CROSS JOIN members m ON m.id = u.member_id';
/** The most repositories one page answers: the most recently missed, which are the ones still being worked in. */
export const UNCAPTURED_PAGE_LIMIT = 100;

const after = (at: string, machine: string, root: string) => `(u.last_seen_at < ${at} OR (u.last_seen_at = ${at} AND (u.machine_id < ${machine} OR (u.machine_id = ${machine} AND u.root_key < ${root}))))`;
const ORDER = 'ORDER BY u.last_seen_at DESC, u.machine_id DESC, u.root_key DESC';

/** Only machines in contact list theirs: a former machine never connects a repository it is told to. */
const OWN = `u.member_id={member} AND ${machineInContactSql('u.machine_id', '{now}')}`;
const own = (name: string, window: string) => admittedStatement<UncapturedRow>(`uncaptured.${name}`, `SELECT ${COLUMNS} FROM ${FROM}
  WHERE ${OWN} ${window} ${ORDER} LIMIT {limit}`, { archived: true });
const ownFirst = own('ownFirst', '');
const ownAfter = own('ownAfter', `AND u.last_seen_at<={at} AND ${after('{at}', '{machine}', '{root}')}`);

const ownWaiting = admittedStatement<WaitingRow>('uncaptured.ownWaiting', `SELECT u.machine_id, u.root_key, u.label, u.held, u.folders FROM uncaptured_roots u
  WHERE ${OWN} ${ORDER}`, { archived: true });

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

/** Every repository a member's own machines in contact at `now` hold, as sorting them into folders needs it. */
export const waitingRoots = async (db: RelationalStore, { memberId, admitted, now }: UncapturedReader): Promise<WaitingRoot[]> =>
  (await rows(db, bindAdmitted(ownWaiting, admitted, { member: memberId, now }))).map(toWaiting);

/** One page of the repositories a member's own machines in contact at `now` hold, the most recently missed first, ties held apart by machine and root so a page boundary never skips or repeats one. */
export async function listUncaptured(db: RelationalStore, { memberId, admitted, now }: UncapturedReader, opts: { cursor?: string } = {}): Promise<Page<UncapturedRoot>> {
  const key = opts.cursor === undefined ? null : decodeUncapturedCursor(opts.cursor);
  if (opts.cursor !== undefined && key === null) return { rows: [], cursor: null };
  const limit = UNCAPTURED_PAGE_LIMIT + 1;
  const statement = bindAdmitted(key === null ? ownFirst : ownAfter, admitted, { member: memberId, now, limit,
    ...(key === null ? {} : { at: key.lastSeenAt, machine: key.machineId, root: key.rootKey }) });
  const found = (await rows(db, statement)).map(toRoot);
  const more = found.length > UNCAPTURED_PAGE_LIMIT;
  const page = more ? found.slice(0, UNCAPTURED_PAGE_LIMIT) : found;
  const last = page.at(-1);
  return { rows: page, cursor: more && last !== undefined ? encodeCursor(last) : null };
}
