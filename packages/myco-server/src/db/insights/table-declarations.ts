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
    derivation: { inputs: ['sessions', 'session_documents', 'session_injections', 'myco_tool_calls', 'spore_injections', 'prompt_identity_conflicts', 'prompt_context_answers', 'transcripts'], by: { kind: 'catchup', projection: 'kpi' } },
    export: { kind: 'approximate', loss: 'A deleted session can be counted on a different day when the destination already holds it with a different first-received time.' },
    sessionDeletion: { kind: 'actions', actions: [
      { kind: 'trigger', follows: ['myco_tool_calls', 'prompt_context_answers', 'prompt_identity_conflicts', 'session_documents', 'session_injections', 'session_prompts', 'sessions', 'spore_injections', 'transcripts'] },
      { kind: 'keep', reason: 'The session count survives in the retained session row.' },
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
