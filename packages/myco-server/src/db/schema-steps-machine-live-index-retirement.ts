import { retiring, type SchemaStep } from './schema-step.js';
import { NEXT_MACHINE_LIVE_INDEX_RETIREMENT } from './schema-vNEXT-machine-live-index-retirement.js';

const indexes = retiring('index', ['idx_sessions_machine_live'], 'Live machine activity reads each machine and agent pair\'s capture head; no read names this index.');

export const MACHINE_LIVE_INDEX_RETIREMENT_STEPS: readonly SchemaStep[] = [{
  version: NEXT_MACHINE_LIVE_INDEX_RETIREMENT,
  statements: indexes.map(({ name }) => `DROP INDEX IF EXISTS ${name}`),
  retires: indexes,
}];
