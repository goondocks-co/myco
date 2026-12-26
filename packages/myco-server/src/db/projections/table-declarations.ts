import type { TableDeclaration } from '../table-declaration.js';

export const PROJECTIONS_TABLES: readonly TableDeclaration[] = [
  {
    table: 'projection_catchup', owner: 'db/projections/catchup.ts', key: ['projection', 'phase'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [
      { step: 'objectLifecycle', effect: 'reset', modes: ['replacement', 'fork'] },
      { step: 'embeddingReset', effect: 'reset', modes: ['replacement', 'fork'], stores: ['native'], when: 'rebuildEmbeddings' },
      { step: 'embeddingReset', effect: 'reset', modes: ['replacement', 'fork'], stores: ['hosted'] },
    ] },
    sessionDeletion: { kind: 'none' },
  },
];
