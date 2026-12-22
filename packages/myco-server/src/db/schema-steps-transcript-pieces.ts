import { retiring, type SchemaStep } from './schema-step.js';
import { NEXT_TRANSCRIPT_PIECES } from './schema-vNEXT-transcript-pieces.js';

const triggers = retiring('trigger', ['transcript_segments_raw_archive_queue', 'transcripts_raw_archive_first'],
  'A transcript piece is its transcript_segments row alone; nothing archives it, so no second record is queued for it.');

/** New transcript pieces are recorded once. Records already queued or archived stay readable. */
export const TRANSCRIPT_PIECES_STEP: SchemaStep = {
  version: NEXT_TRANSCRIPT_PIECES,
  statements: triggers.map(({ name }) => `DROP TRIGGER IF EXISTS ${name}`),
  retires: triggers,
};
