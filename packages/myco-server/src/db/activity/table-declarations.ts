import type { TableDeclaration } from '../table-declaration.js';

export const ACTIVITY_TABLES: readonly TableDeclaration[] = [
  {
    table: 'project_activity', owner: 'db/activity/schema.ts', key: ['project_id', 'kind', 'source_id'],
    nature: 'derived', scope: { kind: 'session', route: { kind: 'column' } },
    derivation: { inputs: ['sessions', 'session_tombstones', 'project_settings'], by: { kind: 'catchup', projection: 'project_activity' } },
    recovery: { transforms: [{ step: 'forkTenant', effect: 'reconcile', modes: ['fork'] }] },
    export: { kind: 'approximate', loss: null },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'trigger', follows: ['agent_runs', 'plans', 'session_tombstones', 'sessions', 'spores'] }] },
  },
];
