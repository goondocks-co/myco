import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_WAITING_FOLDERS } from './schema-vNEXT-waiting-folders.js';

/** The folders around a waiting repository, nearest first, as JSON: each a key and a name. Null where its machine named none. */
export const WAITING_FOLDERS_STEP: SchemaStep = {
  version: NEXT_WAITING_FOLDERS,
  statements: ['ALTER TABLE uncaptured_roots ADD COLUMN folders TEXT'],
  reaches: changing(['uncaptured_roots'], 'A waiting repository keeps the folders its machine named around it, so those in one folder are asked about as one.'),
};
