import type { TableDeclaration } from '../table-declaration.js';

export const DECISION_TABLES: readonly TableDeclaration[] = [
  {
    table: 'decision_hour', owner: 'db/decision', key: ['hour', 'decision_use', 'provider', 'model'],
    nature: 'primary', scope: { kind: 'deployment' },
    export: { kind: 'notCarried', loss: 'Hourly decision model counts and costs are omitted.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'decision_provider_holds', owner: 'db/decision', key: ['provider'],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'The destination finds out for itself which decision models answer.' },
    sessionDeletion: { kind: 'none' },
  },
];
