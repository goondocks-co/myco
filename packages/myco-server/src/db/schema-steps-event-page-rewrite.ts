import type { SchemaStep } from './schema-step.js';
import { NEXT_EVENT_PAGE_REWRITE } from './schema-vNEXT-event-page-rewrite.js';

export const EVENT_PAGE_REWRITE_STEP: SchemaStep = {
  version: NEXT_EVENT_PAGE_REWRITE,
  statements: [
    `CREATE TABLE IF NOT EXISTS event_page_rewrite_state (
      slot INTEGER PRIMARY KEY CHECK (slot=1), after_rowid INTEGER NOT NULL CHECK (after_rowid>=0)
    ) WITHOUT ROWID`,
    'INSERT OR IGNORE INTO event_page_rewrite_state (slot,after_rowid) VALUES (1,0)',
  ],
};
