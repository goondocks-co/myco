import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_EVIDENCE_EXCHANGE } from './schema-vNEXT-evidence-exchange.js';

/** Two sessions that name one exchange through one tool are found by it, and the work keeps the name a call gave it. */
export const EVIDENCE_EXCHANGE_STEP: SchemaStep = {
  version: NEXT_EVIDENCE_EXCHANGE,
  reaches: changing(['session_evidence'], 'A nullable column and an index; a row written before has no title and names its other session itself.'),
  statements: [
    `ALTER TABLE session_evidence ADD COLUMN title TEXT`,
    `CREATE INDEX IF NOT EXISTS idx_session_evidence_exchange ON session_evidence(exchange,source,kind,project_id,session_id) WHERE other_session=''`,
  ],
};
