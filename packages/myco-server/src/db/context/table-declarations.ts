import type { TableDeclaration } from '../table-declaration.js';

export const CONTEXT_TABLES: readonly TableDeclaration[] = [
  {
    table: 'injection_served_items', owner: 'db/context', key: ['project_id', 'receipt_id', 'kind', 'item_id'],
    nature: 'primary', scope: { kind: 'project' },
    sessionReferences: [{ column: 'session_id', handled: { kind: 'redact', columns: { title: null, content_hash: null, session_id: null, unavailable: 1 }, at: 'acceptance' } }],
    parents: [
      { parent: 'spore_injections', join: { project_id: 'project_id', receipt_id: 'id' } },
      { parent: 'sessions', join: { project_id: 'project_id', session_id: 'session_id' } },
    ],
    projectRemoval: { kept: 'It belongs to sessions, and a Project goes only once it holds none.' },
    sessionDeletion: { kind: 'actions', actions: [
      { kind: 'redact', columns: { title: null, content_hash: null, session_id: null, unavailable: 1 }, at: 'acceptance' },
      { kind: 'withParent', parent: 'spore_injections', join: { project_id: 'project_id', receipt_id: 'id' }, write: 'servedItemsOfReceipts' },
    ] },
  },
  {
    table: 'prompt_context_answers', owner: 'db/context-records.ts', key: ['project_id', 'session_id', 'id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'session_id', 'id'] }] },
  },
  {
    table: 'session_injections', owner: 'db/context-records.ts', key: ['project_id', 'session_id', 'kind'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'session_id', 'kind'] }] },
  },
  {
    table: 'session_served_items', owner: 'db/context', key: ['project_id', 'session_id', 'kind', 'item_id'],
    nature: 'derived', scope: { kind: 'session', route: { kind: 'column' } },
    derivation: { inputs: ['spore_injections', 'injection_served_items'], by: { kind: 'catchup', projection: 'session_served_items' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'session_id', 'kind', 'item_id'] }] },
  },
  {
    table: 'spore_injections', owner: 'db/context', key: ['project_id', 'session_id', 'id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'session_id', 'id'], before: 'servedItemsOfReceipts' }] },
  },
];
