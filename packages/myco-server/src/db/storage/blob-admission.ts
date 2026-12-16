import type { RelationalStore } from '../../core/adapters.js';
import { blobObjectKeySql } from '../../core/blob-objects.js';
import { commit, write } from '../index.js';
import { armOrphanAudit } from './blob-orphan-audit.js';
import { objectJournalSql } from './object-journal.js';
const journal = write<[token: string, now: number]>({ name: 'storage.expireCredentialUploads', sql:
  objectJournalSql(`SELECT ${blobObjectKeySql('r.project_id','r.key','r.reservation_id')},'upload',?2
    FROM blob_reservations r WHERE token_id=?1 AND expires_at<=?2`) });
const expire = write<[token: string, now: number]>({ name: 'storage.consumeCredentialUploads', sql:
  'DELETE FROM blob_reservations WHERE token_id=? AND expires_at<=?' });
const reserve = write<[id: string, project: string, key: string, token: string, size: number, expires: number]>({
  name: 'storage.admitBlobUpload', sql: `INSERT INTO blob_reservations(reservation_id,project_id,key,token_id,size,expires_at)
    VALUES(?,?,?,?,?,?)` });
const resize = write<[size: number, expires: number, id: string], { reservation_id: string }>({ name: 'storage.reconcileBlobUpload', sql:
  'UPDATE blob_reservations SET size=?,expires_at=? WHERE reservation_id=? RETURNING reservation_id' });
/** Takes the authority an upload stores its bytes under, and consumes the credential's expired ones. */
export async function admitBlobUpload(db: RelationalStore, id: string, project: string, key: string, token: string,
  size: number, expires: number, now: number): Promise<void> {
  await commit(db,journal.bind(token,now),expire.bind(token,now),
    reserve.bind(id,project,key,token,size,expires),armOrphanAudit(now,id));
}
/** Moves the authority to the size the store recorded and holds it for a fresh term. False when another consumer took it first. */
export async function reconcileBlobUpload(db: RelationalStore, size: number, expires: number, id: string): Promise<boolean> {
  const [changed] = await commit(db,resize.bind(size,expires,id));
  return changed.results.length===1;
}
