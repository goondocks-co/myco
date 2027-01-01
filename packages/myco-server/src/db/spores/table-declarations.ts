import type { TableDeclaration } from '../table-declaration.js';

export const SPORES_TABLES: readonly TableDeclaration[] = [
  {
    table: 'resolution_events', owner: 'db/spores', key: ['project_id', 'id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'keep', reason: 'The resolution survives as independent knowledge history.' }] },
  },
  {
    table: 'spore_count_facts', owner: 'db/spores', key: ['project_id', 'id'],
    nature: 'derived', scope: { kind: 'session', route: { kind: 'column' } },
    derivation: { inputs: ['spores'], by: { kind: 'catchup', projection: 'spore_counts' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'keep', reason: 'Counts follow the spores that survive their session.' }] },
  },
  {
    table: 'spore_counts', owner: 'db/spores', key: ['project_id', 'status', 'observation_type', 'author_kind'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['spore_count_facts'], by: { kind: 'trigger' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'spore_curation_answers', owner: 'db/spores', key: ['project_id', 'run_id'],
    nature: 'primary', scope: { kind: 'run', retire: 'child' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'spore_curation_candidates', owner: 'db/schema-v693.ts', key: ['project_id', 'run_id', 'spore_id'],
    nature: 'local', scope: { kind: 'run', retire: 'child' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'spore_curation_changes', owner: 'db/spores', key: ['project_id'],
    nature: 'local', scope: { kind: 'project' },
    projectRemoval: { kept: 'It tells of spores, and a retired spore stays stored until it is erased.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'spore_curation_clock', owner: 'db/spores', key: ['id'],
    nature: 'local', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'spore_curation_considerations', owner: 'db/spores', key: ['project_id', 'spore_id'],
    nature: 'primary', scope: { kind: 'project' },
    projectRemoval: { kept: 'It tells of spores, and a retired spore stays stored until it is erased.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'spore_curation_coverage', owner: 'db/schema-steps-curation-answer.ts', key: ['project_id'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['spore_curation_work', 'spore_curation_receipts', 'spore_curation_answers'], by: { kind: 'writer', name: 'sporeCuration' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'spore_curation_cursor', owner: 'db/spores', key: ['project_id'],
    nature: 'local', scope: { kind: 'project' },
    projectRemoval: { kept: 'It tells of spores, and a retired spore stays stored until it is erased.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'spore_curation_owners', owner: 'db/spores', key: ['project_id', 'spore_id'],
    nature: 'primary', scope: { kind: 'project' },
    projectRemoval: { kept: 'It tells of spores, and a retired spore stays stored until it is erased.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'spore_curation_receipts', owner: 'db/spores', key: ['project_id', 'spore_id'],
    nature: 'primary', scope: { kind: 'project' },
    projectRemoval: { kept: 'It tells of spores, and a retired spore stays stored until it is erased.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'spore_curation_unit_members', owner: 'db/spores', key: ['project_id', 'unit_id', 'spore_id'],
    nature: 'primary', scope: { kind: 'project' },
    projectRemoval: { kept: 'It tells of spores, and a retired spore stays stored until it is erased.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'spore_curation_units', owner: 'db/spores', key: ['project_id', 'id'],
    nature: 'primary', scope: { kind: 'project' },
    projectRemoval: { kept: 'It tells of spores, and a retired spore stays stored until it is erased.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'spore_curation_work', owner: 'db/spores', key: ['project_id', 'cluster_key'],
    nature: 'primary', scope: { kind: 'project' },
    projectRemoval: { kept: 'It tells of spores, and a retired spore stays stored until it is erased.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'spore_daily', owner: 'db/spores', key: ['project_id', 'day', 'status', 'observation_type', 'author_kind'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['spore_count_facts'], by: { kind: 'trigger' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'spore_origin_counts', owner: 'db/spores', key: ['project_id', 'status', 'observation_type', 'curated', 'written_from'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['spore_origin_facts'], by: { kind: 'trigger' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'spore_origin_facts', owner: 'db/spores', key: ['project_id', 'id'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['spores'], by: { kind: 'catchup', projection: 'spore_origins' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'spore_resolution_edges', owner: 'db/spores', key: ['project_id', 'source_id', 'target_id', 'action'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['resolution_events', 'spores'], by: { kind: 'catchup', projection: 'spore_resolution_edges' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'spore_session_counts', owner: 'db/spores', key: ['project_id', 'session_id', 'day', 'status', 'observation_type'],
    nature: 'derived', scope: { kind: 'session', route: { kind: 'column' } },
    derivation: { inputs: ['spore_count_facts'], by: { kind: 'trigger' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'keep', reason: 'Counts follow the spores that survive their session.' }] },
  },
  {
    table: 'spores', owner: 'db/spores', key: ['project_id', 'id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    sessionDeletion: { kind: 'actions', actions: [
      { kind: 'redact', columns: { prompt_id: null }, at: { with: 'promptsLeaveSpores' } },
      { kind: 'redact', columns: { prompt_id: null }, at: { with: 'eventRefPromptsLeaveSpores' } },
      { kind: 'keep', reason: 'The spore keeps its source session as provenance.' },
    ] },
  },
];
