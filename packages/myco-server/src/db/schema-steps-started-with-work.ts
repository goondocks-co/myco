import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_STARTED_WITH_WORK } from './schema-vNEXT-started-with-work.js';

/** Work a session was started with keeps the time of the start that carried it, apart from the time a call took it. */
export const STARTED_WITH_WORK_STEP: SchemaStep = {
  version: NEXT_STARTED_WITH_WORK,
  reaches: changing(['session_evidence'], 'A nullable column, and its value in the rows that bear their session\'s start as the time they were said.'),
  statements: [
    `ALTER TABLE session_evidence ADD COLUMN start_at INTEGER`,
    `UPDATE session_evidence SET start_at=at WHERE kind='took_work' AND other_session='' AND start_at IS NULL
      AND at=(SELECT s.started_at FROM sessions s WHERE s.project_id=session_evidence.project_id AND s.session_id=session_evidence.session_id)`,
  ],
};
