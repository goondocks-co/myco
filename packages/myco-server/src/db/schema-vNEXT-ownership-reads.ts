import { LAST_ADMITTED_AGGREGATES } from './schema-vNEXT-admitted-aggregates.js';

/** Placeholders; the coordinator assigns the real numbers at merge. One index per step, so each builds on its own. */
export const NEXT_PROJECT_RECEIPTS = LAST_ADMITTED_AGGREGATES + 1;
export const NEXT_PROJECT_LIVE_RECEIPTS = NEXT_PROJECT_RECEIPTS + 1;
export const LAST_OWNERSHIP_READS = NEXT_PROJECT_LIVE_RECEIPTS;
