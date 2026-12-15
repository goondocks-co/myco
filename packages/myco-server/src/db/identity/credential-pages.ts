import { credentialPurpose, type CredentialPurpose } from '@goondocks/myco-shared/vocabulary';
import type { RelationalStore } from '../../core/adapters.js';
import { HARNESS_MEMBER_ID } from '../../constants.js';
import { credentialLive, credentialPurposeSql } from '../liveness.js';
import { read, readSet } from '../index.js';

interface CredentialPageRow {
  id: string;
  member_id: string;
  machine_id: string | null;
  runtime_label: string | null;
  expires_at: number;
  revoked_at: number | null;
  revoked_by: string | null;
  bytes_written: number;
  predecessor_id: string | null;
  lineage_root: string;
  lineage_started_at: number;
  first_used_at: number | null;
  live: number;
  purpose: CredentialPurpose;
}

const PURPOSE = credentialPurposeSql('?2');
const columns = `id,member_id,machine_id,COALESCE((SELECT mc.label FROM machine_claims mc WHERE mc.machine_id=member_credentials.machine_id),runtime_label) AS runtime_label,
  expires_at,revoked_at,revoked_by,bytes_written,predecessor_id,lineage_root,lineage_started_at,first_used_at,
  (${credentialLive('', '?1')}) AS live,${PURPOSE} AS purpose`;
const order = 'ORDER BY lineage_started_at DESC,id DESC';

type Own = [now: number, harness: string, member: string, purpose: CredentialPurpose | null, limit: number];
type OwnAfter = [...Own, startedAt: number, id: string];
/** A null `purpose` keeps every credential. */
const ofPurpose = `(?4 IS NULL OR ${PURPOSE}=?4)`;
const ownFirst = read<Own, CredentialPageRow>({ name: 'credentialPage.ownFirst', sql: `SELECT ${columns} FROM member_credentials INDEXED BY idx_member_credentials_member_started WHERE member_id=?3 AND ${ofPurpose} ${order} LIMIT ?5` });
const ownAfter = read<OwnAfter, CredentialPageRow>({ name: 'credentialPage.ownAfter', sql: `SELECT ${columns} FROM member_credentials INDEXED BY idx_member_credentials_member_started WHERE member_id=?3 AND ${ofPurpose} AND (lineage_started_at,id)<(?6,?7) ${order} LIMIT ?5` });

/** `excluded` removes one member. */
const filtered = `(?3 IS NULL OR member_id<>?3) AND ${ofPurpose}`;
type All = [now: number, harness: string, excluded: string | null, purpose: CredentialPurpose | null, limit: number];
type AllAfter = [...All, startedAt: number, id: string];
const allFirst = read<All, CredentialPageRow>({ name: 'credentialPage.allFirst', sql: `SELECT ${columns} FROM member_credentials INDEXED BY idx_member_credentials_started WHERE ${filtered} ${order} LIMIT ?5` });
const allAfter = read<AllAfter, CredentialPageRow>({ name: 'credentialPage.allAfter', sql: `SELECT ${columns} FROM member_credentials INDEXED BY idx_member_credentials_started WHERE ${filtered} AND (lineage_started_at,id)<(?6,?7) ${order} LIMIT ?5` });

interface CredentialPageQuery {
  now: number;
  /** Rows to read, including the one that proves another page exists. */
  fetch: number;
  after: { createdAt: number; id: string } | null;
  purpose?: CredentialPurpose;
  memberId?: string;
  excludedMemberId?: string;
}

/** One member's credentials read their own index, so a page costs the page at any history size, plus the rows a `purpose` passes over. */
export async function credentialPage(db: RelationalStore, query: CredentialPageQuery): Promise<CredentialPageRow[]> {
  const { now, fetch, after, memberId } = query;
  const purpose = query.purpose ?? null;
  if (memberId !== undefined) {
    // Run credentials are the harness identity's alone, so a page of the other side's reads nothing.
    if (purpose !== null && (purpose === credentialPurpose.key.run) !== (memberId === HARNESS_MEMBER_ID)) return [];
    const [rows] = await readSet(db, after === null ? ownFirst.bind(now, HARNESS_MEMBER_ID, memberId, purpose, fetch) : ownAfter.bind(now, HARNESS_MEMBER_ID, memberId, purpose, fetch, after.createdAt, after.id));
    return rows;
  }
  const excluded = query.excludedMemberId ?? null;
  const [rows] = await readSet(db, after === null ? allFirst.bind(now, HARNESS_MEMBER_ID, excluded, purpose, fetch) : allAfter.bind(now, HARNESS_MEMBER_ID, excluded, purpose, fetch, after.createdAt, after.id));
  return rows;
}
