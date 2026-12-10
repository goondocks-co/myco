import { retiring, type SchemaStep } from './schema-step.js';
import { NEXT_EVENT_REFS_SESSION_INDEX_RETIREMENT } from './schema-vNEXT-event-refs-session-index-retirement.js';

const indexes = retiring('index', ['idx_event_refs_session'], 'Prompt prerequisites seek by record identity and session deletion follows the event key.');

export const EVENT_REFS_SESSION_INDEX_RETIREMENT_STEPS: readonly SchemaStep[] = [{
  version: NEXT_EVENT_REFS_SESSION_INDEX_RETIREMENT,
  statements: indexes.map(({ name }) => `DROP INDEX IF EXISTS ${name}`),
  retires: indexes,
}];
