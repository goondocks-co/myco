import { changing, retiring, type SchemaStep } from './schema-step.js';
import { NEXT_ERASED_SPORES } from './schema-vNEXT-erased-spores.js';
import { erasableSporeDocumentStatements, SPORE_DOCUMENT_TRIGGERS } from './search/documents-schema.js';

/** A spore carries when its text was erased and by whom, and an erased spore holds no search document. */
export const ERASED_SPORES_STEP: SchemaStep = {
  version: NEXT_ERASED_SPORES,
  statements: [
    'ALTER TABLE spores ADD COLUMN erased_at INTEGER',
    'ALTER TABLE spores ADD COLUMN erased_by TEXT',
    ...erasableSporeDocumentStatements(),
  ],
  retires: retiring('trigger', SPORE_DOCUMENT_TRIGGERS, 'An erased spore holds no search document.'),
  reaches: changing(['spores'], 'Each spore carries when its text was erased and who erased it.'),
};
