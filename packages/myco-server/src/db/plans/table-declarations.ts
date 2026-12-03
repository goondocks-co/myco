import type { TableDeclaration } from '../table-declaration.js';

export const PLANS_TABLES: readonly TableDeclaration[] = [
  {
    table: 'plan_count_facts', owner: 'db/plans', key: ['project_id', 'plan_key'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['plans', 'session_tombstones'], by: { kind: 'catchup', projection: 'plan_counts' } },
    export: { kind: 'approximate', loss: null },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'plan_counts', owner: 'db/plans', key: ['project_id', 'status'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['plan_count_facts'], by: { kind: 'trigger' } },
    export: { kind: 'approximate', loss: null },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'plan_metadata', owner: 'db/plans', key: ['project_id', 'plan_key'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['plans'], by: { kind: 'catchup', projection: 'plan_metadata' } },
    export: { kind: 'approximate', loss: null },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'plans', owner: 'db/plans', key: ['project_id', 'plan_key'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    parents: [{ parent: 'sessions', join: { project_id: 'project_id', session_id: 'session_id' }, capture: 4 }],
    objects: [{ source: 'captureProjection', sinceSchema: 75, family: 'blob', held: 'row' }],
    export: { kind: 'carry', apply: { write: 'insert' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'plan_key'], before: 'tagsOfPlans', pageOrder: 'updated_at DESC,plan_key DESC' }] },
  },
];
