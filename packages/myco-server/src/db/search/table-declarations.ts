import type { TableDeclaration } from '../table-declaration.js';

export const SEARCH_TABLES: readonly TableDeclaration[] = [
  {
    table: 'search_blob_refs', owner: 'db/search/blob-index-schema.ts', key: ['project_id', 'plan_key'],
    nature: 'derived', scope: { kind: 'project' },
    objects: [{ column: 'blob_key', family: 'blob', held: 'none', reason: 'The search projection follows the plan that holds the content.' }],
    derivation: { inputs: ['plans', 'processed_resources'], by: { kind: 'trigger' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'search_blobs', owner: 'db/search', key: ['project_id', 'blob_key'],
    nature: 'derived', scope: { kind: 'project' },
    objects: [{ column: 'blob_key', family: 'blob', held: 'none', reason: 'Indexing work follows the live plan references.' }],
    derivation: { inputs: ['search_blob_refs', 'plans', 'registered_content_proofs'], by: { kind: 'writer', name: 'searchBlobIndexer' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'search_documents', owner: 'db/search', key: ['doc_id'],
    nature: 'derived', scope: { kind: 'session', route: { kind: 'column' } },
    objects: [{ column: 'blob_key', family: 'blob', held: 'none', reason: 'Indexed excerpts identify their source content.' }],
    derivation: { inputs: ['sessions', 'turn_cards', 'spores', 'plans', 'session_tombstones'], by: { kind: 'catchup', projection: 'search_documents' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'trigger', follows: ['plans', 'sessions', 'spores', 'turn_cards', 'session_tombstones', 'search_blob_refs'] }] },
  },
  {
    table: 'search_documents_fts', owner: 'db/search/documents-schema.ts', key: [],
    nature: 'derived', scope: { kind: 'project' },
    storage: { kind: 'fts5', content: 'search_documents', shadows: ['search_documents_fts_data', 'search_documents_fts_idx', 'search_documents_fts_docsize', 'search_documents_fts_config'] },
    derivation: { inputs: ['search_documents'], by: { kind: 'trigger' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'search_index_status', owner: 'db/search/blob-index-schema.ts', key: ['project_id'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['search_blob_refs', 'plans', 'registered_content_proofs'], by: { kind: 'writer', name: 'searchBlobIndexer' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'search_result_windows', owner: 'db/search', key: ['search_id'],
    nature: 'local', scope: { kind: 'project' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'search_questions', owner: 'db/search/questions.ts', key: ['project_id', 'id'],
    nature: 'primary', scope: { kind: 'project' },
    projectRemoval: 'deleted',
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'search_checks', owner: 'db/search/questions.ts', key: ['project_id'],
    nature: 'primary', scope: { kind: 'project' },
    projectRemoval: 'deleted',
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'search_check_days', owner: 'db/search/questions.ts', key: ['project_id', 'day'],
    nature: 'primary', scope: { kind: 'project' },
    projectRemoval: 'deleted',
    sessionDeletion: { kind: 'none' },
  },
];
