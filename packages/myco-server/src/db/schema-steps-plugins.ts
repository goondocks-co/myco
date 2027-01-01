import type { SchemaStep } from './schema-step.js';
import { NEXT_PLUGINS } from './schema-vNEXT-plugins.js';

/** The plugins an administrator added to the server, each by its manifest. One taken out keeps its row, for its words. */
export const PLUGINS_STEP: SchemaStep = {
  version: NEXT_PLUGINS,
  statements: [
    `CREATE TABLE IF NOT EXISTS plugins (
      id TEXT NOT NULL PRIMARY KEY, manifest TEXT NOT NULL CHECK(json_valid(manifest)), revision INTEGER NOT NULL,
      added_by TEXT NOT NULL, added_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, removed_at INTEGER) WITHOUT ROWID`,
  ],
};
