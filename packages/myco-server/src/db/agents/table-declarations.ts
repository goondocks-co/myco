import type { TableDeclaration } from '../table-declaration.js';

export const AGENTS_TABLES: readonly TableDeclaration[] = [
  {
    table: 'agent_models', owner: 'db/agents', key: ['agent'],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'The destination admits its own configuration through its validated writer.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'agent_tests', owner: 'db/agents', key: ['id'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{ step: 'carriedState', effect: 'clear', order: 6, modes: ['replacement', 'fork'] }] },
    export: { kind: 'destination', reason: 'A test proves a login on the Deployment that ran it.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'entry_proofs', owner: 'db/agents', key: ['runner_id', 'login_id', 'agent', 'model', 'effort'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{ step: 'carriedState', effect: 'clear', order: 7, modes: ['replacement', 'fork'] }] },
    export: { kind: 'destination', reason: 'A proof belongs to the Deployment whose runner earned it.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'login_health', owner: 'db/agents', key: ['login_id', 'runner_id'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{ step: 'carriedState', effect: 'clear', order: 8, modes: ['replacement', 'fork'] }] },
    export: { kind: 'destination', reason: 'A login’s health belongs to the Deployment that used it.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'logins', owner: 'db/agents', key: ['id'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{ step: 'newCredentials', effect: 'discard', modes: ['replacement', 'fork'], when: 'newCredentials' }] },
    export: { kind: 'destination', reason: 'Logins belong to one Deployment; the destination is given its own.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'work_entries', owner: 'db/agents', key: ['id'],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'The destination admits its own configuration through its validated writer.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'work_lists', owner: 'db/agents', key: ['runner_id'],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'The destination admits its own configuration through its validated writer.' },
    sessionDeletion: { kind: 'none' },
  },
];
