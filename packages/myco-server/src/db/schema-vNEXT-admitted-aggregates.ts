import { LAST_ADMITTED_PAGES } from './schema-vNEXT-admitted-pages.js';

/** Placeholders; the coordinator assigns the real numbers at merge. One step per table, so each applies on its own. */
export const NEXT_ADMITTED_RUN_HOURS = LAST_ADMITTED_PAGES + 1;
export const NEXT_ADMITTED_WAIT_HOURS = NEXT_ADMITTED_RUN_HOURS + 1;
export const NEXT_SERVER_AGENTS = NEXT_ADMITTED_WAIT_HOURS + 1;
export const LAST_ADMITTED_AGGREGATES = NEXT_SERVER_AGENTS;
