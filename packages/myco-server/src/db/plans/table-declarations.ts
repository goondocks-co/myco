import type { TableDeclaration } from '../table-declaration.js';

export const PLANS_TABLES: readonly TableDeclaration[] = [
  {
    table: 'plan_contributors', owner: 'db/plans', key: ['project_id', 'plan_key', 'member_id'],
    nature: 'primary', scope: { kind: 'project' },
    parents: [{ parent: 'plans', join: { project_id: 'project_id', plan_key: 'plan_key' } }],
    projectRemoval: { kept: 'It belongs to sessions, and a Project goes only once it holds none.' },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'withParent', parent: 'plans', join: { project_id: 'project_id', plan_key: 'plan_key' }, write: 'contributorsOfPlans' }] },
  },
  {
    table: 'plan_count_facts', owner: 'db/plans', key: ['project_id', 'plan_key'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['plans', 'session_tombstones'], by: { kind: 'catchup', projection: 'plan_counts' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'plan_counts', owner: 'db/plans', key: ['project_id', 'status'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['plan_count_facts'], by: { kind: 'trigger' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'plan_metadata', owner: 'db/plans', key: ['project_id', 'plan_key'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['plans'], by: { kind: 'catchup', projection: 'plan_metadata' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'plans', owner: 'db/plans', key: ['project_id', 'plan_key'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    parents: [{ parent: 'sessions', join: { project_id: 'project_id', session_id: 'session_id' } }],
    objects: [{ source: 'captureProjection', sinceSchema: 75, family: 'blob', held: 'row' }],
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'plan_key'], before: ['tagsOfPlans', 'contributorsOfPlans'], pageOrder: 'updated_at DESC,plan_key DESC' }] },
  },
];
