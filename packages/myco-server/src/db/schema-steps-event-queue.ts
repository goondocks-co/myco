import { reaching, retiring, type SchemaStep } from './schema-step.js';
import { NEXT_EVENT_QUEUE } from './schema-vNEXT-event-queue.js';

export const EVENT_QUEUE_STEP: SchemaStep = {
  version: NEXT_EVENT_QUEUE,
  statements: [
    `CREATE TRIGGER IF NOT EXISTS publish_queue_document BEFORE INSERT ON publish_queue BEGIN
      INSERT OR IGNORE INTO session_documents (project_id, session_id, state, generation, due_at, updated_at)
        SELECT NEW.project_id, NEW.session_id, 'live', 1, 0, received_at FROM events
        WHERE project_id=NEW.project_id AND event_id=NEW.event_id AND session_id=NEW.session_id;
      UPDATE session_documents SET due_at=0
        WHERE project_id=NEW.project_id AND session_id=NEW.session_id AND state='live' AND due_at IS NOT 0;
    END`,
    'DROP TRIGGER IF EXISTS events_document_queue',
  ],
  retires: retiring('trigger', ['events_document_queue'], 'Capture and restore enqueue only document events in their own batches.'),
  reaches: reaching(['publish_queue'], 'The document must exist before queue contributions and publication revisions are recorded.'),
};
