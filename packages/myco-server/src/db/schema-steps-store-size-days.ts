import type { SchemaStep } from './schema-step.js';
import { NEXT_STORE_SIZE_DAYS } from './schema-vNEXT-store-size-days.js';

export const STORE_SIZE_DAYS_STEP: SchemaStep = {
  version: NEXT_STORE_SIZE_DAYS,
  statements: [
    `CREATE TABLE IF NOT EXISTS store_size_days (
      day TEXT PRIMARY KEY CHECK(day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
      measured_at INTEGER NOT NULL, size_bytes INTEGER NOT NULL CHECK(size_bytes>=0), space TEXT) WITHOUT ROWID`,
    'CREATE INDEX IF NOT EXISTS idx_store_size_days_space ON store_size_days(day) WHERE space IS NOT NULL',
  ],
};
