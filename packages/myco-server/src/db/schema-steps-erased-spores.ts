import { changing, reaching, retiring, type SchemaStep } from './schema-step.js';
import { NEXT_ERASED_SPORES } from './schema-vNEXT-erased-spores.js';
import { CURATION_DECISION_NOTES_STATEMENTS } from './spores/curation-decision-notes.js';
import { erasableSporeDocumentStatements, SPORE_DOCUMENT_TRIGGERS } from './search/documents-schema.js';

/** A spore carries when its text was erased and by whom, an erased spore holds no search document, and each curation decision is found by the notes it names. */
export const ERASED_SPORES_STEP: SchemaStep = {
  version: NEXT_ERASED_SPORES,
  statements: [
    'ALTER TABLE spores ADD COLUMN erased_at INTEGER',
    'ALTER TABLE spores ADD COLUMN erased_by TEXT',
    'CREATE INDEX IF NOT EXISTS idx_spores_erased ON spores(project_id,id) WHERE erased_at IS NOT NULL',
    ...erasableSporeDocumentStatements(),
    ...CURATION_DECISION_NOTES_STATEMENTS,
  ],
  retires: retiring('trigger', SPORE_DOCUMENT_TRIGGERS, 'An erased spore holds no search document.'),
  reaches: [
    ...changing(['spores'], 'Each spore carries when its text was erased and who erased it.'),
    ...reaching(['spore_curation_work', 'spore_curation_answers'], 'Each decision records the notes it names as it is written.'),
  ],
};
