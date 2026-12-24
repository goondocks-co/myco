import type { RelationalStore } from '../../core/adapters.js';
import { first, read, rows } from '../index.js';

export interface SecretRow {
  name: string;
  ciphertext: string;
  iv: string;
  key_version: number;
  updated_at: number;
  updated_by: string;
}

const HELD_PREFIX = 'held:';
/** Whether a row holds a value its slot no longer has, kept only to mask what a job that was handed it reports. */
export const HELD = (name: string): string => `substr(${name},1,${HELD_PREFIX.length})='${HELD_PREFIX}'`;
/** The name a slot's row is held under, which no slot or login names. */
export const heldName = (row: string): string => `'${HELD_PREFIX}'||${row}.iv||':'||${row}.name`;
/** The slot a row's value was sealed for. */
export const sealedFor = ({ name, iv }: Pick<SecretRow, 'name' | 'iv'>): string => name.startsWith(HELD_PREFIX) ? name.slice(HELD_PREFIX.length + iv.length + 1) : name;

const one = read<[name: string], SecretRow>({ name: 'settings.secret', sql:
  'SELECT name,ciphertext,iv,key_version,updated_at,updated_by FROM deployment_secrets WHERE name=?1' });

export const readSecret = (db: RelationalStore, name: string): Promise<SecretRow | null> => first(db, one.bind(name));

const every = read<[], SecretRow>({ name: 'settings.secrets', sql: 'SELECT name,ciphertext,iv,key_version,updated_at,updated_by FROM deployment_secrets ORDER BY name' });
/** Every sealed value, those held for a running job with them: what a mask covers. */
export const listSecrets = (db: RelationalStore): Promise<readonly SecretRow[]> => rows(db, every.bind());
