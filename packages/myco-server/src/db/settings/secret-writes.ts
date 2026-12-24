import { emit } from '../../telemetry.js';
import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { write, type Bound } from '../index.js';
import { HELD, heldName } from './secret-rows.js';

/** A job was handed the value sealed as `iv` and can still report. */
const HANDED = (iv: string) => `EXISTS (SELECT 1 FROM agent_runs r INDEXED BY idx_agent_runs_claimable WHERE r.status='${runStatus.key.running}' AND r.login_version=${iv})`;
const hold = write<[name: string]>({ name: 'settings.holdHandedSecret', sql:
  `INSERT INTO deployment_secrets(name,ciphertext,iv,key_version,updated_at,updated_by)
    SELECT ${heldName('k')},k.ciphertext,k.iv,k.key_version,k.updated_at,k.updated_by FROM deployment_secrets k WHERE k.name=?1 AND ${HANDED('k.iv')} ON CONFLICT(name) DO NOTHING` });
const releaseHeld = write<[]>({ name: 'settings.releaseHeldSecrets', sql: `DELETE FROM deployment_secrets WHERE ${HELD('name')} AND NOT ${HANDED('deployment_secrets.iv')}` });
/** Removes each held value once no job that was handed it can still report. */
export const releaseHeldSecrets = (): Bound => releaseHeld.bind();

const put = write<[string, string, string, number, number, string]>({
  name: 'settings.putSecret',
  sql: `
  INSERT INTO deployment_secrets(name,ciphertext,iv,key_version,updated_at,updated_by) VALUES(?,?,?,?,?,?)
  ON CONFLICT(name) DO UPDATE SET ciphertext=excluded.ciphertext,iv=excluded.iv,key_version=excluded.key_version,
    updated_at=excluded.updated_at,updated_by=excluded.updated_by`,
});
const remove = write<[string], { name: string }>({
  name: 'settings.removeSecret',
  sql: 'DELETE FROM deployment_secrets WHERE name=? RETURNING name',
});
/** Stores a sealed value in its slot. One it replaces that a job was handed stays held, so what the job reports is still masked. */
export const putSecret = (...sealed: Parameters<typeof put.bind>): Bound[] => [hold.bind(sealed[0]), put.bind(...sealed)];
/** Empties a slot, holding a value a job was handed as `putSecret` does. The last write answers the name removed. */
export const removeSecret = (name: string) => [hold.bind(name), remove.bind(name)] as const;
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
