import type { TableDeclaration } from '../table-declaration.js';

export const SEARCH_TABLES: readonly TableDeclaration[] = [
  {
    table: 'search_blob_refs', owner: 'db/search/blob-index-schema.ts', key: ['project_id', 'plan_key'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['plans', 'processed_resources'], by: { kind: 'trigger' } },
    export: { kind: 'approximate', loss: null },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'search_blobs', owner: 'db/search', key: ['project_id', 'blob_key'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['search_blob_refs', 'plans', 'registered_content_proofs'], by: { kind: 'writer', name: 'searchBlobIndexer' } },
    export: { kind: 'approximate', loss: null },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'search_documents', owner: 'db/search', key: ['doc_id'],
    nature: 'derived', scope: { kind: 'session', route: { kind: 'column' } },
    derivation: { inputs: ['sessions', 'turn_cards', 'spores', 'plans', 'session_tombstones'], by: { kind: 'catchup', projection: 'search_documents' } },
    export: { kind: 'approximate', loss: null },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'trigger', follows: ['sessions', 'session_tombstones', 'turn_cards'] }] },
  },
  {
    table: 'search_documents_fts', owner: 'db/search/documents-schema.ts', key: [],
    nature: 'derived', scope: { kind: 'project' },
    storage: { kind: 'fts5', content: 'search_documents', shadows: ['search_documents_fts_data', 'search_documents_fts_idx', 'search_documents_fts_docsize', 'search_documents_fts_config'] },
    derivation: { inputs: ['search_documents'], by: { kind: 'trigger' } },
    export: { kind: 'approximate', loss: null },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'search_index_status', owner: 'db/search/blob-index-schema.ts', key: ['project_id'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['search_blob_refs', 'plans', 'registered_content_proofs'], by: { kind: 'writer', name: 'searchBlobIndexer' } },
    export: { kind: 'approximate', loss: null },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'search_result_windows', owner: 'db/search', key: ['search_id'],
    nature: 'local', scope: { kind: 'project' },
    export: { kind: 'destination', reason: 'Searches on the destination create their own ranking windows.' },
    sessionDeletion: { kind: 'none' },
  },
];
