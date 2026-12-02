import { SESSION_PACK_FORMAT } from '../../constants.js';
import type { RelationalStore } from '../../core/adapters.js';
import { binaryOrder } from '../../read/scope.js';
import { read, readSet, write, type Bound } from '../index.js';
import { enqueuePackRecheckSql, PACK_RECHECK_INDEX, PACK_RECHECK_TABLE } from './session-pack-recheck-schema.js';

const RECHECK_DELAY_MS = 6 * 60 * 60_000;
export const RECHECK_PAGE = 4;
type Key = [project: string, session: string];
interface PackRecheck {
  project_id: string;
  session_id: string;
  check_at: number;
  format_version: number;
}

const page = read<[format: number, now: number], PackRecheck>({
  name: 'sessionPacks.recheckPage',
  sql: `SELECT project_id,session_id,check_at,format_version FROM ${PACK_RECHECK_TABLE} INDEXED BY ${PACK_RECHECK_INDEX}
    WHERE format_version=?1 AND check_at<=?2 ORDER BY check_at,project_id,session_id LIMIT ${RECHECK_PAGE}`,
});

/** The due key is independent of receipt order. A failed recheck advances its key to the next due time. */
export async function duePackRechecks(db: RelationalStore, now: number) {
  const formats = Array.from({ length: SESSION_PACK_FORMAT }, (_, format) => page.bind(format, now));
  const pages = await readSet(db, ...formats);
  return pages.flat().sort((a, b) => a.check_at - b.check_at
    || binaryOrder(a.project_id, b.project_id) || binaryOrder(a.session_id, b.session_id)).slice(0, RECHECK_PAGE);
}

const postpone = write<[...Key, previous: number, format: number, next: number]>({
  name: 'sessionPacks.postponeRecheck',
  sql: `UPDATE ${PACK_RECHECK_TABLE} SET check_at=?5,reason='ineligible',error_code=NULL,format_version=0
    WHERE (project_id,session_id,check_at,format_version)=(?1,?2,?3,?4)`,
});
const claimed = write<Key>({
  name: 'sessionPacks.claimedRecheck',
  sql: `DELETE FROM ${PACK_RECHECK_TABLE} WHERE (project_id,session_id)=(?1,?2)`,
});
const defect = write<[...Key, now: number, code: string]>({
  name: 'sessionPacks.recheckDefect',
  sql: enqueuePackRecheckSql(`SELECT s.project_id,s.session_id,?3,'defect',?4,${SESSION_PACK_FORMAT} FROM sessions s
    WHERE (s.project_id,s.session_id)=(?1,?2) AND s.created_by_token_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM session_tombstones z WHERE (z.project_id,z.session_id)=(?1,?2))`),
});

export const recheckAfter = (now: number) => now + RECHECK_DELAY_MS;
export const postponePackRecheck = (item: PackRecheck, now: number): Bound =>
  postpone.bind(item.project_id, item.session_id, item.check_at, item.format_version, recheckAfter(now));
export const claimedPackRecheck = claimed.bind;
export const recordUnattributedPack = defect.bind;
