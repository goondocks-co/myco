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
/** The version a held row's value had in its slot. */
export const HELD_VERSION = (name: string): string => `substr(${name},${HELD_PREFIX.length + 1},instr(substr(${name},${HELD_PREFIX.length + 1}),':')-1)`;
/** The name the value a slot had as `version` is held under, which no slot or login names. */
export const heldName = (slot: string, version: string): string => `${HELD_PREFIX}${version}:${slot}`;
/** The slot a row's value was given for: its own name, or for a held row the slot it was in. */
export const slotOf = (name: string): string => name.startsWith(HELD_PREFIX) ? name.slice(name.indexOf(':', HELD_PREFIX.length) + 1) : name;

const one = read<[name: string], SecretRow>({ name: 'settings.secret', sql:
  'SELECT name,ciphertext,iv,key_version,updated_at,updated_by FROM deployment_secrets WHERE name=?1' });

export const readSecret = (db: RelationalStore, name: string): Promise<SecretRow | null> => first(db, one.bind(name));

const every = read<[], SecretRow>({ name: 'settings.secrets', sql: 'SELECT name,ciphertext,iv,key_version,updated_at,updated_by FROM deployment_secrets ORDER BY name' });
/** Every sealed value, those held for a running job with them: what a mask covers. */
export const listSecrets = (db: RelationalStore): Promise<readonly SecretRow[]> => rows(db, every.bind());
