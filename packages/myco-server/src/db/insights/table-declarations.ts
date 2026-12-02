import type { TableDeclaration } from '../table-declaration.js';

export const INSIGHTS_TABLES: readonly TableDeclaration[] = [
  {
    table: 'kpi_daily', owner: 'db/insights', key: ['day', 'harness'],
    nature: 'derived', scope: { kind: 'deployment' },
    derivation: { inputs: ['kpi_fact'], by: { kind: 'trigger' } },
    export: { kind: 'approximate', loss: null },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'kpi_fact', owner: 'db/insights', key: ['project_id', 'session_id', 'grain', 'key'],
    nature: 'derived', scope: { kind: 'session', route: { kind: 'column' } },
    derivation: { inputs: ['sessions', 'session_documents', 'spore_injections', 'prompt_identity_conflicts', 'prompt_context_answers', 'transcripts'], by: { kind: 'catchup', projection: 'kpi' } },
    export: { kind: 'approximate', loss: null },
    sessionDeletion: { kind: 'actions', actions: [
      { kind: 'trigger', follows: ['sessions', 'session_tombstones'] },
      { kind: 'keep', reason: 'Historical activity facts can survive deletion.' },
    ] },
  },
  {
    table: 'kpi_lineage', owner: 'db/insights', key: ['lineage_root'],
    nature: 'derived', scope: { kind: 'deployment' },
    derivation: { inputs: ['member_credentials', 'session_injections', 'sessions', 'spore_injections'], by: { kind: 'catchup', projection: 'kpi' } },
    export: { kind: 'approximate', loss: null },
    sessionDeletion: { kind: 'none' },
  },
];
