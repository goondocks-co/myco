import type { TableDeclaration } from '../table-declaration.js';

export const DECISION_TABLES: readonly TableDeclaration[] = [
  {
    table: 'decision_hour', owner: 'db/decision', key: ['hour', 'decision_use', 'provider', 'model'],
    nature: 'primary', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'decision_records', owner: 'db/decision', key: ['id'],
    nature: 'primary', scope: { kind: 'project' },
    projectRemoval: 'deleted',
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'decision_provider_holds', owner: 'db/decision', key: ['provider'],
    nature: 'local', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
];
