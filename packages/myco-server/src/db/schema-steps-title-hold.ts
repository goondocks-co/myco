import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_TITLE_HOLD } from './schema-vNEXT-title-hold.js';

/** A title that failed is held until an instant of its own, apart from the deadline a session's activity moves. */
export const TITLE_HOLD_STEP: SchemaStep = {
  version: NEXT_TITLE_HOLD,
  statements: ['ALTER TABLE session_title_work ADD COLUMN held_until INTEGER'],
  reaches: changing(['session_title_work'], 'A nullable column: a row is held from the next attempt that fails.'),
};
