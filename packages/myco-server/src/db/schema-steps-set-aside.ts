import { SET_ASIDE_INDEX } from './documents/set-aside.js';
import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_SET_ASIDE } from './schema-vNEXT-set-aside.js';

export const SET_ASIDE_STEP: SchemaStep = {
  version: NEXT_SET_ASIDE,
  statements: [
    'ALTER TABLE transcript_publication ADD COLUMN set_aside TEXT',
    `CREATE INDEX IF NOT EXISTS ${SET_ASIDE_INDEX} ON transcript_publication (updated_at,project_id,session_id,generation) WHERE set_aside IS NOT NULL`,
  ],
  reaches: changing(['transcript_publication'],
    'Each publication counts the conversation records its reads set aside, by reason; Health seeks the few that hold any.'),
  deploymentIndexes: [
    { index: SET_ASIDE_INDEX, read: "Health's Sessions arriving line seeks the publications written in the last 7 days whose reads set records aside, by the write instant" },
  ],
};
