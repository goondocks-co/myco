import { SESSION_PACK_FORMAT } from '../../constants.js';
import type { RelationalStore } from '../../core/adapters.js';
import { binaryOrder } from '../../read/scope.js';
import { assertion, read, readSet, refusalCode, write, type Bound } from '../index.js';
import {
  enqueuePackRecheckSql, PACK_FAILURE_TABLE, PACK_RECEIPT_RECHECK_INDEX, PACK_RECHECK_CAP_MS, PACK_RECHECK_DELAY_MS,
  PACK_RECHECK_INDEX, PACK_RECHECK_TABLE, packReceiptBehindSql,
} from './session-pack-recheck-schema.js';

const RECHECK_PAGE = 4;
const RECEIPT_PAGE = 32;
type Key = [project: string, session: string];
export interface PackRecheck {
  project_id: string;
  session_id: string;
  check_at: number;
  format_version: number;
  delay_ms: number;
}

const pageSql = (index: string, kind: string, limit: number) =>
  `SELECT project_id,session_id,check_at,format_version,delay_ms FROM ${PACK_RECHECK_TABLE} INDEXED BY ${index}
    WHERE format_version=?1 AND check_at<=?2 AND ${kind} ORDER BY check_at,project_id,session_id LIMIT ${limit + 1}`;
const page = read<[format: number, now: number], PackRecheck>({
  name: 'sessionPacks.recheckPage', sql: pageSql(PACK_RECHECK_INDEX, "reason<>'receipt'", RECHECK_PAGE),
});
const receipts = read<[format: number, now: number], PackRecheck>({
  name: 'sessionPacks.receiptRechecks', sql: pageSql(PACK_RECEIPT_RECHECK_INDEX, "reason='receipt'", RECEIPT_PAGE),
});
const byDueTime = (a: PackRecheck, b: PackRecheck) => a.check_at - b.check_at
  || binaryOrder(a.project_id, b.project_id) || binaryOrder(a.session_id, b.session_id);

/** A lookahead distinguishes another due page from rows resting until a later wake. */
export async function duePackRechecks(db: RelationalStore, now: number) {
  const formats = Array.from({ length: SESSION_PACK_FORMAT }, (_, format) => page.bind(format, now));
  const [arrivals, ...rest] = await readSet(db, receipts.bind(0, now), ...formats);
  const due = rest.flat().sort(byDueTime);
  return {
    page: [...arrivals.slice(0, RECEIPT_PAGE), ...due.slice(0, RECHECK_PAGE)].sort(byDueTime),
    more: arrivals.length > RECEIPT_PAGE || due.length > RECHECK_PAGE,
  };
}

const postpone = write<[...Key, previous: number, format: number, delay: number, now: number]>({
  name: 'sessionPacks.postponeRecheck',
  sql: `WITH backoff(delay) AS (SELECT CASE WHEN ?4=0 THEN
      MIN(${PACK_RECHECK_CAP_MS},MAX(${PACK_RECHECK_DELAY_MS},?5*2)) ELSE ${PACK_RECHECK_DELAY_MS} END)
    UPDATE ${PACK_RECHECK_TABLE} SET check_at=?6+(SELECT delay FROM backoff),delay_ms=(SELECT delay FROM backoff),
      reason=CASE WHEN format_version=0 THEN reason ELSE 'ineligible' END,error_code=NULL,format_version=0
    WHERE (project_id,session_id,check_at,format_version,delay_ms)=(?1,?2,?3,?4,?5)`,
});
export const packRecheckMoved = refusalCode('session_pack_recheck_moved');
type DueKey = [...Key, at: number, format: number, delay: number, now: number];
const due = assertion<DueKey>({
  name: 'sessionPacks.recheckStands', refusal: packRecheckMoved,
  when: `EXISTS(SELECT 1 FROM ${PACK_RECHECK_TABLE} r JOIN sessions s USING(project_id,session_id)
    WHERE (r.project_id,r.session_id,r.check_at,r.format_version,r.delay_ms)=(?1,?2,?3,?4,?5)
      AND r.check_at<=?6 AND ${packReceiptBehindSql('s')})`,
});
export const packRecheckClaimGuard = (item: PackRecheck, now: number) =>
  due.bind(item.project_id, item.session_id, item.check_at, item.format_version, item.delay_ms, now);

const claimed = write<Key>({
  name: 'sessionPacks.claimedRecheck',
  sql: `DELETE FROM ${PACK_RECHECK_TABLE} WHERE (project_id,session_id)=(?1,?2)`,
});

/** Records attribution and production defects in the session-owned record, independent of queue ownership. */
export const recordPackFailureSql = (selection: string) => `INSERT INTO ${PACK_FAILURE_TABLE}
  (project_id,session_id,format_version,generation,retry_after,error_code) ${selection}
  ON CONFLICT(project_id,session_id) DO UPDATE SET format_version=excluded.format_version,generation=excluded.generation,
    retry_after=excluded.retry_after,error_code=excluded.error_code
  WHERE ${PACK_FAILURE_TABLE}.format_version<=excluded.format_version`;

const unattributed = write<[...Key, code: string]>({
  name: 'sessionPacks.unattributedFailure',
  sql: recordPackFailureSql(`SELECT s.project_id,s.session_id,${SESSION_PACK_FORMAT},NULL,0,?3 FROM sessions s
    WHERE (s.project_id,s.session_id)=(?1,?2) AND s.created_by_token_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM session_tombstones z WHERE (z.project_id,z.session_id)=(?1,?2))`),
});

const queueFailure = write<[...Key, now: number]>({
  name: 'sessionPacks.queueFailure',
  sql: enqueuePackRecheckSql(`SELECT f.project_id,f.session_id,?3,'defect',f.error_code,f.format_version,0
    FROM ${PACK_FAILURE_TABLE} f JOIN sessions s USING(project_id,session_id)
    WHERE (f.project_id,f.session_id)=(?1,?2) AND f.error_code IS NOT NULL AND ${packReceiptBehindSql('s')}`),
});

export const postponePackRecheck = (item: PackRecheck, now: number): Bound =>
  postpone.bind(item.project_id, item.session_id, item.check_at, item.format_version, item.delay_ms, now);
export const claimedPackRecheck = claimed.bind;
export const recordUnattributedPack = (project: string, session: string, code: string, now: number) =>
  [unattributed.bind(project, session, code), queueFailure.bind(project, session, now)];
