import { emit } from '../../telemetry.js';
import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { assertion, refusalCode, write, type Bound } from '../index.js';
import { HELD, HELD_VERSION } from './secret-rows.js';

/** A job was handed the value sealed as `iv` and can still report. */
const HANDED = (iv: string) => `EXISTS (SELECT 1 FROM agent_runs r INDEXED BY idx_agent_runs_claimable WHERE r.status='${runStatus.key.running}' AND r.login_version=${iv})`;
/** Another writer changed the slot after it was read. */
export const SLOT_CHANGED = refusalCode('secret_slot_changed');
/** The slot still has the value read as `version`, or none where that is null. */
export const slotUnchanged = assertion<[name: string, version: string | null]>({ name: 'settings.secretUnchanged', refusal: SLOT_CHANGED,
  when: '(SELECT iv FROM deployment_secrets WHERE name=?1) IS ?2' });
/** Holds a value about to leave its slot, sealed again under its held name, where a job was handed it as `version`. */
export const holdSecret = write<[name: string, ciphertext: string, iv: string, keyVersion: number, version: string, now: number, by: string]>({ name: 'settings.holdHandedSecret', sql:
  `INSERT INTO deployment_secrets(name,ciphertext,iv,key_version,updated_at,updated_by) SELECT ?1,?2,?3,?4,?6,?7 WHERE ${HANDED('?5')} ON CONFLICT(name) DO NOTHING` });
const releaseHeld = write<[]>({ name: 'settings.releaseHeldSecrets', sql: `DELETE FROM deployment_secrets WHERE ${HELD('name')} AND NOT ${HANDED(HELD_VERSION('deployment_secrets.name'))}` });
/** Removes each held value once no job that was handed it can still report. */
export const releaseHeldSecrets = (): Bound => releaseHeld.bind();

export const putSecret = write<[string, string, string, number, number, string]>({
  name: 'settings.putSecret',
  sql: `
  INSERT INTO deployment_secrets(name,ciphertext,iv,key_version,updated_at,updated_by) VALUES(?,?,?,?,?,?)
  ON CONFLICT(name) DO UPDATE SET ciphertext=excluded.ciphertext,iv=excluded.iv,key_version=excluded.key_version,
    updated_at=excluded.updated_at,updated_by=excluded.updated_by`,
});
export const removeSecret = write<[string], { name: string }>({
  name: 'settings.removeSecret',
  sql: 'DELETE FROM deployment_secrets WHERE name=? RETURNING name',
});
/**
 * Sealed rows of names this release admits nowhere: the retired global GitHub key and the per-Project repository and
 * release tokens, which a previous release serving during an update can write after the schema step removed them.
 */
export const removeRetiredSecrets = write<[], { name: string }>({
  name: 'settings.removeRetiredSecrets',
  sql: "DELETE FROM deployment_secrets WHERE name='github' OR substr(name,1,11)='repository:' OR substr(name,1,19)='release-provenance:' RETURNING name",
});

/** Record a committed deletion without exposing the stored value. */
export function recordSecretDeletion(name: string, actor: string, nowMs: number, deleted: boolean): void {
  emit({ kind: 'deployment_secret_deleted', name, actor, deleted, at: nowMs });
}
