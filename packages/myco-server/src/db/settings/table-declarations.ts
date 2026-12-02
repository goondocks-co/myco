import type { TableDeclaration } from '../table-declaration.js';

export const SETTINGS_TABLES: readonly TableDeclaration[] = [
  {
    table: 'deployment_secrets', owner: 'db/settings', key: ['name'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{ step: 'newCredentials', effect: 'discard', modes: ['replacement', 'fork'], when: 'newCredentials' }] },
    export: { kind: 'destination', reason: 'The destination admits its own configuration through its validated writer.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'deployment_setting_resets', owner: 'db/settings', key: ['leaf'],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'The destination admits its own configuration through its validated writer.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'deployment_settings', owner: 'db/settings', key: ['leaf'],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'The destination admits its own configuration through its validated writer.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'machine_claims', owner: 'db/settings', key: ['machine_id'],
    nature: 'primary', scope: { kind: 'deployment' },
    export: { kind: 'carry', apply: { write: 'insert' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'machine_settings', owner: 'db/settings', key: ['machine_id', 'leaf'],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'The destination admits its own configuration through its validated writer.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'machine_settings_snapshots', owner: 'db/settings', key: ['machine_id', 'revision'],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'The destination admits its own configuration through its validated writer.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'project_capabilities', owner: 'db/settings', key: ['project_id', 'capability'],
    nature: 'local', scope: { kind: 'project' },
    export: { kind: 'destination', reason: 'The destination admits its own configuration through its validated writer.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'project_settings', owner: 'db/settings', key: ['project_id', 'leaf'],
    nature: 'local', scope: { kind: 'project' },
    export: { kind: 'destination', reason: 'The destination admits its own configuration through its validated writer.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'retired_deployment_settings', owner: 'db/schema-v68.ts', key: ['leaf'],
    nature: 'primary', scope: { kind: 'deployment' },
    export: { kind: 'notCarried', loss: 'Retired setting values and their attribution are omitted.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'runner_key_removals', owner: 'db/settings', key: ['slot'],
    nature: 'primary', scope: { kind: 'deployment' },
    export: { kind: 'carry', apply: { write: 'insert' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'setting_revisions', owner: 'db/schema-v710.ts', key: ['scope', 'leaf'],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'The destination admits its own configuration through its validated writer.' },
    sessionDeletion: { kind: 'none' },
  },
];
